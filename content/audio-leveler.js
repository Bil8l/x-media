(() => {
  'use strict';

  const LEVELER_KEY = Symbol.for('xvol.audioLeveler');
  if (window[LEVELER_KEY]) return;

  // =========================================================================
  // Constants — Single Shared Master Bus + AudioWorklet + Makeup-Compensated
  // Native C++ 6ms Lookahead DynamicsCompressorNode Fallback (Zero WaveShaper)
  // =========================================================================
  const MAX_BOOST_GAIN_DB = 24.0;
  const DEFAULT_BOOST_ENABLED = true;
  const DEFAULT_BOOST_FLOOR = -18.0;
  const MIN_BOOST_FLOOR = -46.0;
  const MAX_BOOST_FLOOR = -6.0;
  const DEFAULT_LIMITER_ENABLED = true;
  const MIN_WINDOW_GAP_DB = 4.0;
  const DEADBAND_DB = 0.4;
  const SAFETY_OFF_CEIL_DB = -0.2;
  const CREST_ALLOWANCE_DB = 14.0;  // Lets high-crest speech boost freely when limiter is active

  const FALLBACK_TICK_MS = 33;      // ~30 Hz K-weighted boost + meter loop (playing only)
  const FALLBACK_FFT_SIZE = 1024;
  const AUTO_SUSPEND_MS = 20000;    // Suspend after 20s idle (paused sources already disconnected)

  const MASTER_RAMP_S = 0.015;      // Click-free volume slider tracking
  const FALLBACK_DOWN_S = 0.140;
  const FALLBACK_UP_S = 0.650;
  const FALLBACK_TRIM_RAMP_S = 0.020;

  // K-weighting sidechain for fallback mode (shared 1x for entire page)
  const K_HIGHPASS_HZ = 60;
  const K_HIGHPASS_Q = 0.5;
  const K_HIGHSHELF_HZ = 1500;
  const K_HIGHSHELF_DB = 4.0;

  const VALID_LIMITER_MODES = ['soft', 'balanced', 'broadcast'];
  const DEFAULT_LIMITER_MODE = 'balanced';
  const DEFAULT_LIMITER_CEILING = -3.0;
  const MIN_LIMITER_CEILING = -42.0;
  const MAX_LIMITER_CEILING = -0.5;

  // Fallback native C++ DynamicsCompressorNode presets (exact Blink makeup cancelled via trimGain)
  const FALLBACK_COMP_PRESETS = {
    soft:      { offsetDb: -3.0, knee: 22, ratio: 4.5, attack: 0.010, release: 0.24 },
    balanced:  { offsetDb: -1.5, knee: 12, ratio: 10,  attack: 0.004, release: 0.18 },
    broadcast: { offsetDb: -0.8, knee: 6,  ratio: 18,  attack: 0.002, release: 0.13 },
  };

  // =========================================================================
  // Helpers
  // =========================================================================
  const isVideo = (el) => el instanceof HTMLVideoElement;
  const clamp = (val, min, max) => (val < min ? min : val > max ? max : val);
  const round1 = (n) => Math.round(n * 10) / 10;
  const round2 = (n) => Math.round(n * 100) / 100;
  const dbToLinear = (db) => Math.pow(10, db / 20);

  const clampVol = (v, fallback = 0.7) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, 0, 1) : fallback;
  };

  const normalizeLimiterMode = (mode, fallback = DEFAULT_LIMITER_MODE) => {
    if (mode === null || mode === undefined || mode === '') return fallback;
    const s = String(mode);
    return VALID_LIMITER_MODES.includes(s) ? s : fallback;
  };

  const normalizeLimiterCeiling = (val, fallback = DEFAULT_LIMITER_CEILING) => {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return clamp(Math.round(n * 2) / 2, MIN_LIMITER_CEILING, MAX_LIMITER_CEILING);
  };

  const normalizeBoostFloor = (val, fallback = DEFAULT_BOOST_FLOOR) => {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return clamp(Math.round(n * 2) / 2, MIN_BOOST_FLOOR, MAX_BOOST_FLOOR);
  };

  const migrateLegacyBoostFloor = (lowBoost) => {
    const n = Number(lowBoost);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_BOOST_FLOOR;
    const mapped = -22 + (clamp(n, 0, 24) / 24) * 8;
    return clamp(Math.round(mapped * 2) / 2, MIN_BOOST_FLOOR, MAX_BOOST_FLOOR);
  };

  const computeEffBoostTargetDb = (limiterEnabled, ceilingDb, boostFloor) => (
    limiterEnabled ? Math.min(boostFloor, ceilingDb - MIN_WINDOW_GAP_DB) : boostFloor
  );

  const getVideoSrc = (v) => (v && (v.currentSrc || v.src)) || '';

  const isSameOriginBlob = (rawUrl) => {
    if (!rawUrl || !rawUrl.startsWith('blob:')) return false;
    try {
      const parsed = new URL(rawUrl.slice(5));
      return parsed.origin !== 'null' && parsed.origin === location.origin;
    } catch (_) {
      return false;
    }
  };

  const isCorsSafeVideo = (video) => {
    if (!isVideo(video)) return false;
    if (config.isGif && config.isGif(video)) return false;
    const rawUrl = getVideoSrc(video);
    if (!rawUrl || rawUrl.includes('tweet_video')) return false;
    if (isSameOriginBlob(rawUrl)) return true;
    if (rawUrl.startsWith('data:')) return true;

    const co = (
      video.crossOrigin ||
      (typeof video.getAttribute === 'function' ? video.getAttribute('crossorigin') : '') ||
      ''
    ).toLowerCase();
    if (co === 'anonymous' || co === 'use-credentials') return true;

    try {
      const parsed = new URL(rawUrl, location.href);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin === location.origin;
      }
    } catch (_) {}
    return false;
  };

  const setParamImmediate = (param, value, now) => {
    if (!param) return;
    try {
      if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(now);
      else if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now);
      if (typeof param.setValueAtTime === 'function') param.setValueAtTime(value, now);
    } catch (_) {}
    try { param.value = value; } catch (_) {}
  };

  const rampParam = (param, target, now, timeConst) => {
    if (!param) return;
    try {
      if (typeof param.setTargetAtTime === 'function') {
        if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(now);
        param.setTargetAtTime(target, now, timeConst);
        return;
      }
    } catch (_) {}
    try { param.value = target; } catch (_) {}
  };

  const readAnalyserStats = (analyser, buf) => {
    if (!analyser || !buf) return null;
    analyser.getFloatTimeDomainData(buf);
    let sumSq = 0;
    let peak = 0;
    const len = buf.length;
    for (let i = 0; i < len; i++) {
      const s = buf[i];
      sumSq += s * s;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
    }
    const meanSq = sumSq / (len || 1);
    if (!Number.isFinite(meanSq) || !Number.isFinite(peak)) return null;
    const rms = Math.sqrt(meanSq);
    return {
      rmsDb: rms > 1e-7 ? 20 * Math.log10(rms) : -140,
      peakDb: peak > 1e-7 ? 20 * Math.log10(peak) : -140,
    };
  };

  // =========================================================================
  // Shared Engine State (1 busInput, 1 worklet OR 1 makeup-compensated comp, 1 masterGain)
  // =========================================================================
  const config = {
    enabled: true,
    leveling: true,
    volume: 0.7,
    muted: false,
    boostEnabled: DEFAULT_BOOST_ENABLED,
    boostFloor: DEFAULT_BOOST_FLOOR,
    limiterEnabled: DEFAULT_LIMITER_ENABLED,
    limiterMode: DEFAULT_LIMITER_MODE,
    limiterCeiling: DEFAULT_LIMITER_CEILING,
    workletUrl: '',
    setRawVolume: null,
    getRawVolume: null,
    isGif: null,
    hasActivation: null,
  };

  let disabled = false;
  let gestureSeen = false;
  let ctxHasEverRun = false;

  // Single shared audio graph
  let audioCtx = null;
  let busInput = null;
  let masterGain = null;
  let workletNode = null;

  // Single shared fallback graph (makeup-compensated native C++ lookahead compressor)
  let fallbackAgcGain = null;
  let fallbackComp = null;
  let fallbackTrimGain = null;
  let fallbackKHighpass = null;
  let fallbackKHighShelf = null;
  let fallbackInAnalyser = null;
  let fallbackOutAnalyser = null;
  let fallbackInBuf = null;
  let fallbackOutBuf = null;
  let fallbackBusConnected = false;
  let fallbackCompRouted = false;

  let engine = 'fallback';            // 'worklet' | 'fallback'
  let workletState = 'idle';          // 'idle' | 'loading' | 'ready' | 'failed'
  let fallbackTimer = null;
  let suspendTimer = null;
  let fallbackGainDb = 0;
  let fallbackLastTickMs = 0;
  let fallbackSilentSince = null;

  // Telemetry state (pushed to popup ONLY while meteringActive === true)
  let meteringActive = false;
  let meterCallback = null;
  let lastIdleSig = '';
  const lastTelemetry = {
    inputRmsDb: -140,
    outputRmsDb: -140,
    outputPeakDb: -140,
    agcGainDb: 0,
    limiterGrDb: 0,
  };

  const records = new WeakMap();        // HTMLVideoElement -> { source, ... } (1 node per video)
  const failedVideos = new WeakSet();   // Elements where createMediaElementSource threw
  const managedVideos = new Set();      // Connected managed videos
  const playingVideos = new Set();      // Currently connected sources routed to busInput
  const pendingVideos = new Set();      // Eligible videos awaiting AudioContext running

  const hasActivation = () => {
    if (gestureSeen) return true;
    if (typeof config.hasActivation === 'function') {
      try { return Boolean(config.hasActivation()); } catch (_) { return false; }
    }
    return Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive);
  };

  const setRawVolumeSafe = (video, value) => {
    if (typeof config.setRawVolume === 'function') {
      try { config.setRawVolume(video, value); } catch (_) {}
    }
  };

  const emitMeterFrame = (frame) => {
    if (!meteringActive || typeof meterCallback !== 'function') return;
    try { meterCallback(frame); } catch (_) {}
  };

  const isGifVideo = (v) => {
    if (config.isGif && config.isGif(v)) return true;
    return getVideoSrc(v).includes('tweet_video');
  };

  const buildIdleStatus = () => {
    if (!config.enabled) return 'bypass';

    let hasPlaying = false;
    let hasPlayingUnmutedSafe = false;
    let hasPlayingCorsBlock = false;
    let hasPlayingMuted = false;

    const vids = document.getElementsByTagName ? document.getElementsByTagName('video') : [];
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (!v || !v.isConnected || v.paused || v.ended || isGifVideo(v)) continue;
      hasPlaying = true;
      const src = getVideoSrc(v);
      if (src && !isCorsSafeVideo(v)) {
        hasPlayingCorsBlock = true;
        continue;
      }
      const rec = records.get(v);
      if (v.muted || (rec && rec.effectiveMuted) || config.muted) {
        hasPlayingMuted = true;
      } else {
        hasPlayingUnmutedSafe = true;
      }
    }

    if (hasPlayingCorsBlock && !hasPlayingUnmutedSafe) return 'cors';
    if ((!audioCtx || audioCtx.state !== 'running') && !ctxHasEverRun && (hasPlaying || !hasActivation())) {
      return 'locked';
    }
    if ((hasPlayingMuted && !hasPlayingUnmutedSafe) || (config.muted && !hasPlaying)) return 'muted';
    if (!config.leveling) return 'bypass';
    return 'idle';
  };

  const maybeEmitIdleFrame = (force = false) => {
    if (!meteringActive || typeof meterCallback !== 'function') return;
    const status = buildIdleStatus();
    const targetDb = round1(computeEffBoostTargetDb(config.limiterEnabled, config.limiterCeiling, config.boostFloor));
    const sig = `${status}|${engine}|${config.enabled ? 1 : 0}|${config.leveling ? 1 : 0}|${config.boostEnabled ? 1 : 0}|${config.boostFloor}|${config.limiterEnabled ? 1 : 0}|${config.limiterMode}|${config.limiterCeiling}`;
    if (!force && sig === lastIdleSig) return;
    lastIdleSig = sig;
    emitMeterFrame({
      status,
      active: false,
      inputRmsDb: -140,
      outputRmsDb: -140,
      outputPeakDb: -140,
      agcGainDb: 0,
      limiterGrDb: 0,
      ceilingDb: config.limiterCeiling,
      limiterEnabled: config.limiterEnabled,
      limiterMode: config.limiterMode,
      boostEnabled: config.boostEnabled,
      boostFloor: config.boostFloor,
      targetDb,
      leveling: config.leveling,
      enabled: config.enabled,
      engine,
    });
  };

  const postWorkletConfig = () => {
    if (!workletNode || !workletNode.port) return;
    try {
      workletNode.port.postMessage({
        type: 'config',
        enabled: config.enabled,
        leveling: config.leveling,
        boostEnabled: config.boostEnabled,
        boostFloor: config.boostFloor,
        limiterEnabled: config.limiterEnabled,
        limiterMode: config.limiterMode,
        limiterCeiling: config.limiterCeiling,
        metering: meteringActive,
      });
    } catch (_) {}
  };

  const resetProcessorEnvelope = () => {
    lastTelemetry.inputRmsDb = -140;
    lastTelemetry.outputRmsDb = -140;
    lastTelemetry.outputPeakDb = -140;
    lastTelemetry.agcGainDb = 0;
    lastTelemetry.limiterGrDb = 0;

    if (workletNode && workletNode.port) {
      try { workletNode.port.postMessage({ type: 'reset' }); } catch (_) {}
    }

    fallbackGainDb = 0;
    fallbackLastTickMs = 0;
    fallbackSilentSince = null;
    if (audioCtx && fallbackAgcGain && engine === 'fallback') {
      rampParam(fallbackAgcGain.gain, 1.0, audioCtx.currentTime || 0, 0.02);
    }
  };

  // =========================================================================
  // Auto-Suspend & Timer Management
  // =========================================================================
  const clearSuspendTimer = () => {
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
  };

  const stopFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const scheduleAutoSuspend = () => {
    if (suspendTimer !== null || playingVideos.size > 0) return;
    if (!audioCtx || audioCtx.state !== 'running') return;
    if (typeof audioCtx.suspend !== 'function') return;

    suspendTimer = setTimeout(() => {
      suspendTimer = null;
      if (playingVideos.size === 0 && audioCtx && audioCtx.state === 'running') {
        try {
          const p = audioCtx.suspend();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) {}
      }
    }, AUTO_SUSPEND_MS);
  };

  const resumeContextIfNeeded = () => {
    if (!audioCtx) return;
    if (audioCtx.state === 'running') {
      ctxHasEverRun = true;
      return;
    }
    if (typeof audioCtx.resume !== 'function') return;
    try {
      const p = audioCtx.resume();
      if (audioCtx.state === 'running') {
        ctxHasEverRun = true;
        flushPendingVideos();
        reconcileBus();
      }
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (audioCtx && audioCtx.state === 'running') {
            ctxHasEverRun = true;
            flushPendingVideos();
            reconcileBus();
          }
        }).catch(() => {});
      }
    } catch (_) {}
  };

  // =========================================================================
  // Shared Fallback Graph (Physical Bypass + Exact Blink Makeup Cancellation)
  // =========================================================================
  const safeDisconnect = (node) => {
    if (!node) return;
    try { node.disconnect(); } catch (_) {}
  };

  const updateFallbackCompParams = () => {
    if (engine !== 'fallback' || !audioCtx || !fallbackAgcGain || !fallbackBusConnected) return;
    const now = audioCtx.currentTime || 0;
    const useComp = Boolean(
      config.enabled &&
      config.leveling &&
      config.limiterEnabled &&
      fallbackComp &&
      fallbackTrimGain
    );
    const outTarget = fallbackOutAnalyser || masterGain;

    if (useComp) {
      const preset = FALLBACK_COMP_PRESETS[config.limiterMode] || FALLBACK_COMP_PRESETS.balanced;
      const thresh = clamp(config.limiterCeiling + preset.offsetDb, -48.0, -0.5);
      const ratio = preset.ratio;

      setParamImmediate(fallbackComp.threshold, thresh, now);
      setParamImmediate(fallbackComp.knee, preset.knee, now);
      setParamImmediate(fallbackComp.ratio, ratio, now);
      setParamImmediate(fallbackComp.attack, preset.attack, now);
      setParamImmediate(fallbackComp.release, preset.release, now);

      // Exact Blink DynamicsCompressorKernel.cc makeup-gain cancellation:
      // blinkMakeupDb = -0.6 * threshold * (1 - 1 / ratio)  (threshold < 0 => >= 0 dB)
      const blinkMakeupDb = -0.6 * thresh * (1 - 1 / ratio);
      const trimLin = dbToLinear(-blinkMakeupDb);

      if (!fallbackCompRouted) {
        safeDisconnect(fallbackAgcGain);
        safeDisconnect(fallbackComp);
        safeDisconnect(fallbackTrimGain);
        setParamImmediate(fallbackTrimGain.gain, trimLin, now);
        try {
          fallbackAgcGain.connect(fallbackComp);
          fallbackComp.connect(fallbackTrimGain);
          fallbackTrimGain.connect(outTarget);
          fallbackCompRouted = true;
        } catch (_) {
          fallbackAgcGain.connect(outTarget);
          fallbackCompRouted = false;
        }
      } else {
        rampParam(fallbackTrimGain.gain, trimLin, now, FALLBACK_TRIM_RAMP_S);
      }
    } else {
      // Physically bypass DynamicsCompressorNode when limiter is off or bypassed
      if (fallbackCompRouted || !fallbackComp) {
        safeDisconnect(fallbackAgcGain);
        safeDisconnect(fallbackComp);
        safeDisconnect(fallbackTrimGain);
        if (fallbackTrimGain) setParamImmediate(fallbackTrimGain.gain, 1.0, now);
        try { fallbackAgcGain.connect(outTarget); } catch (_) {}
        fallbackCompRouted = false;
      }
    }

    if (!config.enabled || !config.leveling || !config.boostEnabled) {
      fallbackGainDb = 0;
      rampParam(fallbackAgcGain.gain, 1.0, now, 0.03);
    }
  };

  const connectFallbackBus = () => {
    if (!busInput || !masterGain || !fallbackAgcGain || fallbackBusConnected) return;
    try { busInput.connect(fallbackAgcGain); } catch (_) {}

    // Parallel K-weighted input metering sidechain (shared 1x for entire page)
    if (fallbackInAnalyser) {
      if (fallbackKHighpass && fallbackKHighShelf) {
        try {
          busInput.connect(fallbackKHighpass);
          fallbackKHighpass.connect(fallbackKHighShelf);
          fallbackKHighShelf.connect(fallbackInAnalyser);
        } catch (_) {
          try { busInput.connect(fallbackInAnalyser); } catch (__) {}
        }
      } else {
        try { busInput.connect(fallbackInAnalyser); } catch (_) {}
      }
    }

    if (fallbackOutAnalyser) {
      try { fallbackOutAnalyser.connect(masterGain); } catch (_) {}
    }

    fallbackBusConnected = true;
    fallbackCompRouted = false;
    const outTarget = fallbackOutAnalyser || masterGain;
    try { fallbackAgcGain.connect(outTarget); } catch (_) {}
    updateFallbackCompParams();
  };

  const disconnectFallbackBus = () => {
    safeDisconnect(fallbackAgcGain);
    safeDisconnect(fallbackComp);
    safeDisconnect(fallbackTrimGain);
    safeDisconnect(fallbackKHighpass);
    safeDisconnect(fallbackKHighShelf);
    safeDisconnect(fallbackInAnalyser);
    safeDisconnect(fallbackOutAnalyser);
    if (busInput) {
      if (fallbackAgcGain) { try { busInput.disconnect(fallbackAgcGain); } catch (_) {} }
      if (fallbackKHighpass) { try { busInput.disconnect(fallbackKHighpass); } catch (_) {} }
      if (fallbackInAnalyser) { try { busInput.disconnect(fallbackInAnalyser); } catch (_) {} }
    }
    fallbackBusConnected = false;
    fallbackCompRouted = false;
  };

  const startFallbackTimerIfNeeded = () => {
    if (engine !== 'fallback' || fallbackTimer !== null) return;
    if (playingVideos.size === 0) return;
    if (!audioCtx || audioCtx.state !== 'running') return;
    if (!meteringActive && (!config.enabled || !config.leveling)) return;
    fallbackTimer = setInterval(fallbackTick, FALLBACK_TICK_MS);
  };

  // =========================================================================
  // AudioWorklet Telemetry & CSP-Resilient Loader
  // =========================================================================
  const onWorkletTelemetry = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    lastTelemetry.inputRmsDb = Number.isFinite(msg.inputRmsDb) ? msg.inputRmsDb : -140;
    lastTelemetry.outputRmsDb = Number.isFinite(msg.outputRmsDb) ? msg.outputRmsDb : -140;
    lastTelemetry.outputPeakDb = Number.isFinite(msg.outputPeakDb) ? msg.outputPeakDb : -140;
    lastTelemetry.agcGainDb = Number.isFinite(msg.agcGainDb) ? msg.agcGainDb : 0;
    lastTelemetry.limiterGrDb = Number.isFinite(msg.limiterGrDb) ? msg.limiterGrDb : 0;

    if (!meteringActive) return;
    if (playingVideos.size === 0) {
      maybeEmitIdleFrame();
      return;
    }

    lastIdleSig = '';
    const activeProcessing = config.enabled && config.leveling && (config.boostEnabled || config.limiterEnabled);
    emitMeterFrame({
      status: activeProcessing ? 'active' : 'bypass',
      active: true,
      inputRmsDb: lastTelemetry.inputRmsDb,
      outputRmsDb: lastTelemetry.outputRmsDb,
      outputPeakDb: lastTelemetry.outputPeakDb,
      agcGainDb: lastTelemetry.agcGainDb,
      limiterGrDb: lastTelemetry.limiterGrDb,
      ceilingDb: config.limiterCeiling,
      limiterEnabled: config.limiterEnabled,
      limiterMode: config.limiterMode,
      boostEnabled: config.boostEnabled,
      boostFloor: config.boostFloor,
      targetDb: Number.isFinite(msg.targetDb)
        ? msg.targetDb
        : round1(computeEffBoostTargetDb(config.limiterEnabled, config.limiterCeiling, config.boostFloor)),
      leveling: config.leveling,
      enabled: config.enabled,
      engine: 'worklet',
    });
  };

  const installWorkletNode = (ctx) => {
    if (!ctx || workletNode || typeof window.AudioWorkletNode !== 'function') {
      workletState = 'failed';
      return false;
    }
    try {
      const node = new window.AudioWorkletNode(ctx, 'xvol-mastering-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          sampleRate: ctx.sampleRate || 48000,
          enabled: config.enabled,
          leveling: config.leveling,
          boostEnabled: config.boostEnabled,
          boostFloor: config.boostFloor,
          limiterEnabled: config.limiterEnabled,
          limiterMode: config.limiterMode,
          limiterCeiling: config.limiterCeiling,
          metering: meteringActive,
        },
      });
      if (node.port) {
        node.port.onmessage = (e) => onWorkletTelemetry(e && e.data);
      }

      // Seamless hot-swap: connect worklet path before disconnecting ALL fallback nodes
      busInput.connect(node);
      node.connect(masterGain);
      disconnectFallbackBus();
      stopFallbackTimer();

      workletNode = node;
      engine = 'worklet';
      workletState = 'ready';
      postWorkletConfig();
      return true;
    } catch (_) {
      workletState = 'failed';
      engine = 'fallback';
      return false;
    }
  };

  const loadWorkletModule = async (ctx) => {
    if (!ctx || !ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      workletState = 'failed';
      return;
    }
    const url = config.workletUrl;
    if (!url || typeof url !== 'string') return;

    workletState = 'loading';
    // Try 1: direct web_accessible_resources URL
    try {
      await ctx.audioWorklet.addModule(url);
      if (audioCtx === ctx) installWorkletNode(ctx);
      return;
    } catch (_) {}

    // Try 2: fetch -> Blob URL (CSP fallback if extension origin is restricted)
    let blobUrl = null;
    try {
      if (typeof fetch !== 'function' || typeof Blob !== 'function' || typeof URL.createObjectURL !== 'function') {
        throw new Error('Blob fallback unavailable');
      }
      const res = await fetch(url);
      if (!res || !res.ok) throw new Error('Worklet fetch failed');
      const code = await res.text();
      const blob = new Blob([code], { type: 'application/javascript' });
      blobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(blobUrl);
      if (audioCtx === ctx) installWorkletNode(ctx);
      return;
    } catch (_) {
      workletState = 'failed';
      engine = 'fallback';
      updateFallbackCompParams();
      startFallbackTimerIfNeeded();
    } finally {
      if (blobUrl && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
      }
    }
  };

  const ensureContextAndBus = (allowCreate) => {
    if (disabled) return null;
    if (audioCtx) {
      if (workletState === 'idle' && config.workletUrl) loadWorkletModule(audioCtx);
      return audioCtx;
    }
    if (!allowCreate) return null;

    const AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtxCtor !== 'function') {
      disabled = true;
      return null;
    }

    try {
      const ctx = new AudioCtxCtor({ latencyHint: 'playback' });
      const now = ctx.currentTime || 0;

      busInput = ctx.createGain();
      masterGain = ctx.createGain();
      fallbackAgcGain = ctx.createGain();
      fallbackComp = typeof ctx.createDynamicsCompressor === 'function'
        ? ctx.createDynamicsCompressor()
        : null;
      fallbackTrimGain = ctx.createGain();

      if (typeof ctx.createBiquadFilter === 'function') {
        fallbackKHighpass = ctx.createBiquadFilter();
        fallbackKHighpass.type = 'highpass';
        setParamImmediate(fallbackKHighpass.frequency, K_HIGHPASS_HZ, now);
        setParamImmediate(fallbackKHighpass.Q, K_HIGHPASS_Q, now);

        fallbackKHighShelf = ctx.createBiquadFilter();
        fallbackKHighShelf.type = 'highshelf';
        setParamImmediate(fallbackKHighShelf.frequency, K_HIGHSHELF_HZ, now);
        setParamImmediate(fallbackKHighShelf.gain, K_HIGHSHELF_DB, now);
      }

      if (typeof ctx.createAnalyser === 'function') {
        fallbackInAnalyser = ctx.createAnalyser();
        fallbackInAnalyser.fftSize = FALLBACK_FFT_SIZE;
        fallbackInAnalyser.smoothingTimeConstant = 0;

        fallbackOutAnalyser = ctx.createAnalyser();
        fallbackOutAnalyser.fftSize = FALLBACK_FFT_SIZE;
        fallbackOutAnalyser.smoothingTimeConstant = 0;
      }

      setParamImmediate(busInput.gain, 1.0, now);
      setParamImmediate(fallbackAgcGain.gain, 1.0, now);
      setParamImmediate(fallbackTrimGain.gain, 1.0, now);
      setParamImmediate(masterGain.gain, config.muted ? 0 : config.volume, now);

      audioCtx = ctx;
      engine = 'fallback';
      if (ctx.state === 'running') ctxHasEverRun = true;

      connectFallbackBus();
      masterGain.connect(ctx.destination);

      const onStateChange = () => {
        if (ctx.state === 'running') {
          ctxHasEverRun = true;
          flushPendingVideos();
          reconcileBus();
        } else {
          stopFallbackTimer();
          if (meteringActive) maybeEmitIdleFrame();
        }
      };
      if (typeof ctx.addEventListener === 'function') {
        ctx.addEventListener('statechange', onStateChange);
      } else {
        ctx.onstatechange = onStateChange;
      }

      if (config.workletUrl) loadWorkletModule(ctx);
      return ctx;
    } catch (_) {
      disabled = true;
      return null;
    }
  };

  // =========================================================================
  // Studio-Grade Fallback Tick (K-Weighted AGC + Real Post-Limiter Telemetry)
  // =========================================================================
  const fallbackTick = () => {
    if (engine !== 'fallback' || !audioCtx || audioCtx.state !== 'running' || !fallbackAgcGain) {
      stopFallbackTimer();
      return;
    }
    if (playingVideos.size === 0) {
      stopFallbackTimer();
      if (meteringActive) maybeEmitIdleFrame();
      scheduleAutoSuspend();
      return;
    }
    if (!meteringActive && (!config.enabled || !config.leveling)) {
      stopFallbackTimer();
      return;
    }

    const inFft = (fallbackInAnalyser && fallbackInAnalyser.fftSize) || FALLBACK_FFT_SIZE;
    if (!fallbackInBuf || fallbackInBuf.length !== inFft) fallbackInBuf = new Float32Array(inFft);
    const outFft = (fallbackOutAnalyser && fallbackOutAnalyser.fftSize) || FALLBACK_FFT_SIZE;
    if (!fallbackOutBuf || fallbackOutBuf.length !== outFft) fallbackOutBuf = new Float32Array(outFft);

    let inStats = null;
    try { inStats = readAnalyserStats(fallbackInAnalyser, fallbackInBuf); } catch (_) {}
    if (!inStats) return;

    const inputRmsDb = inStats.rmsDb;
    const inputPeakDb = inStats.peakDb;

    const nowMs = performance.now();
    const ctxNow = audioCtx.currentTime || 0;
    const dtMs = fallbackLastTickMs > 0 ? clamp(nowMs - fallbackLastTickMs, 10, 120) : FALLBACK_TICK_MS;
    fallbackLastTickMs = nowMs;

    const active = config.enabled && config.leveling;
    const boostOn = active && config.boostEnabled;
    const limOn = active && config.limiterEnabled;
    const effBoostTargetDb = computeEffBoostTargetDb(config.limiterEnabled, config.limiterCeiling, config.boostFloor);
    const gateFloorDb = Math.min(-48.0, effBoostTargetDb - 10.0);
    const gateFullDb = gateFloorDb + 8.0;

    if (!boostOn) {
      fallbackGainDb = 0;
      rampParam(fallbackAgcGain.gain, 1.0, ctxNow, 0.03);
    } else if (inputRmsDb < gateFloorDb) {
      if (fallbackSilentSince === null) {
        fallbackSilentSince = nowMs;
      } else if (nowMs - fallbackSilentSince > 4000 && fallbackGainDb > 0.1) {
        fallbackGainDb += (0 - fallbackGainDb) * (1 - Math.exp(-dtMs / 4000));
        if (fallbackGainDb < 0.05) fallbackGainDb = 0;
        rampParam(fallbackAgcGain.gain, dbToLinear(fallbackGainDb), ctxNow, 0.08);
      }
    } else {
      fallbackSilentSince = null;
      let desiredDb = 0;
      if (inputRmsDb < effBoostTargetDb) {
        desiredDb = clamp(effBoostTargetDb - inputRmsDb, 0, MAX_BOOST_GAIN_DB);
        if (inputRmsDb < gateFullDb) {
          desiredDb *= (inputRmsDb - gateFloorDb) / (gateFullDb - gateFloorDb);
        }
        const peakHeadroomDb = config.limiterEnabled
          ? (config.limiterCeiling + CREST_ALLOWANCE_DB) - inputPeakDb
          : (SAFETY_OFF_CEIL_DB + 3.0) - inputPeakDb;
        desiredDb = Math.min(desiredDb, Math.max(0, peakHeadroomDb));
      }

      if (desiredDb === 0 && fallbackGainDb < 0.08) {
        fallbackGainDb = 0;
        rampParam(fallbackAgcGain.gain, 1.0, ctxNow, 0.025);
      } else {
        const deltaDb = desiredDb - fallbackGainDb;
        if (desiredDb === 0 || Math.abs(deltaDb) >= DEADBAND_DB) {
          const tauS = deltaDb < 0 ? FALLBACK_DOWN_S : FALLBACK_UP_S;
          const alpha = 1 - Math.exp(-(dtMs / 1000) / tauS);
          fallbackGainDb = clamp(fallbackGainDb + deltaDb * alpha, 0, MAX_BOOST_GAIN_DB);
          if (desiredDb === 0 && fallbackGainDb < 0.05) fallbackGainDb = 0;
          rampParam(fallbackAgcGain.gain, dbToLinear(fallbackGainDb), ctxNow, 0.025);
        }
      }
    }

    // Measure ACTUAL post-limiter / post-trim output levels from fallbackOutAnalyser
    let outStats = null;
    if (fallbackOutAnalyser) {
      try { outStats = readAnalyserStats(fallbackOutAnalyser, fallbackOutBuf); } catch (_) {}
    }
    const outRmsDb = outStats ? outStats.rmsDb : inputRmsDb + fallbackGainDb;
    const outPeakDb = outStats ? outStats.peakDb : inputPeakDb + fallbackGainDb;
    const compRed = fallbackComp ? Number(fallbackComp.reduction) || 0 : 0;
    const limiterGrDb = !limOn ? 0 : Math.min(0, compRed);

    lastTelemetry.inputRmsDb = round1(inputRmsDb);
    lastTelemetry.outputRmsDb = round1(outRmsDb);
    lastTelemetry.outputPeakDb = round1(outPeakDb);
    lastTelemetry.agcGainDb = round1(boostOn ? Math.max(0, fallbackGainDb) : 0);
    lastTelemetry.limiterGrDb = round1(limiterGrDb);

    if (meteringActive) {
      lastIdleSig = '';
      emitMeterFrame({
        status: (boostOn || limOn) ? 'active' : 'bypass',
        active: true,
        inputRmsDb: lastTelemetry.inputRmsDb,
        outputRmsDb: lastTelemetry.outputRmsDb,
        outputPeakDb: lastTelemetry.outputPeakDb,
        agcGainDb: lastTelemetry.agcGainDb,
        limiterGrDb: lastTelemetry.limiterGrDb,
        ceilingDb: config.limiterCeiling,
        limiterEnabled: config.limiterEnabled,
        limiterMode: config.limiterMode,
        boostEnabled: config.boostEnabled,
        boostFloor: config.boostFloor,
        targetDb: round1(effBoostTargetDb),
        leveling: config.leveling,
        enabled: config.enabled,
        engine: 'fallback',
      });
    }
  };

  // =========================================================================
  // Dynamic Per-Video Source Routing (Connect ONLY while playing!)
  // =========================================================================
  const connectSource = (video, rec) => {
    if (!busInput || !rec || !rec.source || rec.connected) return;
    try {
      rec.source.connect(busInput);
      rec.connected = true;
      playingVideos.add(video);
      clearSuspendTimer();
    } catch (_) {}
  };

  const disconnectSource = (video, rec) => {
    if (!rec || !rec.source) return;
    if (rec.connected) {
      try { rec.source.disconnect(); } catch (_) {}
      rec.connected = false;
    }
    playingVideos.delete(video);
  };

  const shouldRouteToBus = (video, rec) => (
    Boolean(
      rec &&
      !rec.taintedRisk &&
      video.isConnected &&
      !video.paused &&
      !video.ended &&
      !rec.effectiveMuted &&
      !video.muted
    )
  );

  const reconcileBus = () => {
    for (const v of Array.from(managedVideos)) {
      const rec = records.get(v);
      if (!rec) {
        managedVideos.delete(v);
        playingVideos.delete(v);
        continue;
      }
      if (!v.isConnected) {
        disconnectSource(v, rec);
        managedVideos.delete(v);
        continue;
      }
      if (shouldRouteToBus(v, rec)) {
        connectSource(v, rec);
      } else {
        disconnectSource(v, rec);
      }
    }

    if (playingVideos.size > 0) {
      clearSuspendTimer();
      startFallbackTimerIfNeeded();
    } else {
      stopFallbackTimer();
      if (meteringActive) maybeEmitIdleFrame();
      scheduleAutoSuspend();
    }
  };

  const updateMasterGain = (targetVol, globalMuted, immediate) => {
    if (!masterGain || !audioCtx) return;
    const now = audioCtx.currentTime || 0;
    const desired = config.enabled ? (globalMuted ? 0 : targetVol) : 1.0;
    if (immediate) setParamImmediate(masterGain.gain, desired, now);
    else rampParam(masterGain.gain, desired, now, MASTER_RAMP_S);
  };

  const applyRecordState = (video, rec, opts) => {
    const enabled = opts && opts.enabled !== undefined ? Boolean(opts.enabled) : config.enabled;
    const leveling = opts && opts.leveling !== undefined ? Boolean(opts.leveling) : config.leveling;
    const targetVol = opts && opts.volume !== undefined ? clampVol(opts.volume, config.volume) : config.volume;

    if (opts && opts.perVideoMuted !== undefined) {
      rec.perVideoMuted = Boolean(opts.perVideoMuted);
    }
    const muted = opts && opts.muted !== undefined ? Boolean(opts.muted) : config.muted;
    rec.targetVol = targetVol;
    rec.effectiveMuted = muted || rec.perVideoMuted;

    // Case 1: Extension disabled -> pass through natively, release raw volume
    if (!enabled) {
      const wasUnity = rec.wantsUnityRawVolume;
      rec.bypass = true;
      rec.wantsUnityRawVolume = false;
      updateMasterGain(targetVol, muted, true);
      if (wasUnity) setRawVolumeSafe(video, targetVol);
      reconcileBus();
      return { managed: true, wantsUnityRawVolume: false };
    }

    // Case 2: Leveling OFF or tainted non-CORS source -> transparent bypass,
    // keep raw volume at 1.0 so masterGain applies targetVol with zero jump
    if (!leveling || rec.taintedRisk) {
      const wasUnity = rec.wantsUnityRawVolume;
      rec.bypass = true;
      rec.wantsUnityRawVolume = true;
      updateMasterGain(targetVol, muted, !wasUnity);
      if (!wasUnity) setRawVolumeSafe(video, 1.0);
      reconcileBus();
      return { managed: true, wantsUnityRawVolume: true };
    }

    // Case 3: Active leveling + mastering limiter
    const wasUnity = rec.wantsUnityRawVolume;
    rec.bypass = false;
    rec.wantsUnityRawVolume = true;
    updateMasterGain(targetVol, muted, !wasUnity);
    if (!wasUnity) setRawVolumeSafe(video, 1.0);

    if (shouldRouteToBus(video, rec)) {
      clearSuspendTimer();
      resumeContextIfNeeded();
      connectSource(video, rec);
      startFallbackTimerIfNeeded();
    } else {
      disconnectSource(video, rec);
      if (playingVideos.size === 0) {
        stopFallbackTimer();
        scheduleAutoSuspend();
      }
    }

    return { managed: true, wantsUnityRawVolume: true };
  };

  // =========================================================================
  // Minimal Per-Video Attachment (ONLY 1 MediaElementAudioSourceNode!)
  // =========================================================================
  const attachVideo = (video, opts) => {
    if (disabled || !isVideo(video) || failedVideos.has(video)) return null;
    const existing = records.get(video);
    if (existing) return existing;

    if (!isCorsSafeVideo(video)) return null;
    if (!hasActivation() && !ctxHasEverRun) {
      pendingVideos.add(video);
      return null;
    }

    const ctx = ensureContextAndBus(true);
    if (!ctx) return null;

    // Always wake an auto-suspended context (do NOT gate on !video.paused,
    // because playPatched calls syncVideo just before video.paused flips false)
    if (ctx.state === 'suspended') {
      clearSuspendTimer();
      resumeContextIfNeeded();
    }

    // Defer ONLY if the context has NEVER run yet (autoplay policy guard)
    if (!ctxHasEverRun && ctx.state !== 'running') {
      pendingVideos.add(video);
      return null;
    }

    let source = null;
    try {
      source = ctx.createMediaElementSource(video);
    } catch (_) {
      failedVideos.add(video);
      return null;
    }

    const targetVol = opts && opts.volume !== undefined ? clampVol(opts.volume, config.volume) : config.volume;
    const muted = opts && opts.muted !== undefined ? Boolean(opts.muted) : config.muted;
    const perVideoMuted = Boolean(opts && opts.perVideoMuted);

    const rec = {
      source,
      src: getVideoSrc(video),
      connected: false,
      targetVol,
      perVideoMuted,
      effectiveMuted: muted || perVideoMuted,
      bypass: !(config.enabled && config.leveling),
      wantsUnityRawVolume: Boolean(config.enabled),
      taintedRisk: false,
    };

    records.set(video, rec);
    managedVideos.add(video);
    pendingVideos.delete(video);

    if (config.enabled) {
      updateMasterGain(targetVol, muted, true);
      setRawVolumeSafe(video, 1.0);
    }

    if (shouldRouteToBus(video, rec)) {
      connectSource(video, rec);
      startFallbackTimerIfNeeded();
    }

    return rec;
  };

  const flushPendingVideos = () => {
    if (disabled || !config.enabled || !config.leveling) return;
    if (!audioCtx || (!ctxHasEverRun && audioCtx.state !== 'running')) return;

    for (const v of Array.from(pendingVideos)) {
      if (!v.isConnected || records.has(v)) {
        pendingVideos.delete(v);
        continue;
      }
      if (!isCorsSafeVideo(v)) continue;
      const rec = attachVideo(v);
      if (rec) applyRecordState(v, rec);
    }

    const vids = document.getElementsByTagName ? document.getElementsByTagName('video') : [];
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (!v || !v.isConnected || v.paused || v.ended || failedVideos.has(v)) continue;
      if (records.has(v)) {
        applyRecordState(v, records.get(v));
        continue;
      }
      if (!isCorsSafeVideo(v)) continue;
      const rec = attachVideo(v);
      if (rec) applyRecordState(v, rec);
    }
  };

  // =========================================================================
  // Public API on window[Symbol.for('xvol.audioLeveler')]
  // =========================================================================
  const api = {
    configure(opts) {
      if (!opts || typeof opts !== 'object') return;
      const prevEnabled = config.enabled;
      const prevLeveling = config.leveling;
      const prevMuted = config.muted;
      const prevVol = config.volume;

      if (opts.enabled !== undefined) config.enabled = Boolean(opts.enabled);
      if (opts.leveling !== undefined) config.leveling = Boolean(opts.leveling);
      if (opts.volume !== undefined) config.volume = clampVol(opts.volume, config.volume);
      if (opts.muted !== undefined) config.muted = Boolean(opts.muted);
      if (opts.boostEnabled !== undefined) {
        config.boostEnabled = Boolean(opts.boostEnabled);
      }
      if (opts.boostFloor !== undefined) {
        config.boostFloor = normalizeBoostFloor(opts.boostFloor, config.boostFloor);
      } else if (opts.lowBoost !== undefined && opts.boostEnabled === undefined) {
        config.boostEnabled = Number(opts.lowBoost) > 0;
        config.boostFloor = migrateLegacyBoostFloor(opts.lowBoost);
      }
      if (opts.limiterEnabled !== undefined) {
        config.limiterEnabled = Boolean(opts.limiterEnabled);
      } else if (opts.limiterMode === 'off') {
        config.limiterEnabled = false;
      }
      if (opts.limiterMode !== undefined && opts.limiterMode !== 'off') {
        config.limiterMode = normalizeLimiterMode(opts.limiterMode, config.limiterMode);
      }
      if (opts.limiterCeiling !== undefined) {
        config.limiterCeiling = normalizeLimiterCeiling(opts.limiterCeiling, config.limiterCeiling);
      }
      if (typeof opts.workletUrl === 'string' && opts.workletUrl) {
        config.workletUrl = opts.workletUrl;
        if (audioCtx && workletState === 'idle') loadWorkletModule(audioCtx);
      }
      if (typeof opts.setRawVolume === 'function') config.setRawVolume = opts.setRawVolume;
      if (typeof opts.getRawVolume === 'function') config.getRawVolume = opts.getRawVolume;
      if (typeof opts.isGif === 'function') config.isGif = opts.isGif;
      if (typeof opts.hasActivation === 'function') config.hasActivation = opts.hasActivation;

      postWorkletConfig();
      if (engine === 'fallback') updateFallbackCompParams();

      const routingChanged = (
        prevEnabled !== config.enabled ||
        prevLeveling !== config.leveling ||
        prevMuted !== config.muted
      );
      if (routingChanged || Math.abs(prevVol - config.volume) > 0.001) {
        updateMasterGain(config.volume, config.muted, !config.enabled);
      }

      if (routingChanged) {
        for (const v of Array.from(managedVideos)) {
          if (!v.isConnected) {
            const rec = records.get(v);
            if (rec) disconnectSource(v, rec);
            managedVideos.delete(v);
            continue;
          }
          const rec = records.get(v);
          if (rec) applyRecordState(v, rec);
        }

        if (config.enabled && config.leveling) {
          flushPendingVideos();
        } else if (engine === 'fallback' && !meteringActive) {
          stopFallbackTimer();
        }
      }

      if (meteringActive && playingVideos.size === 0) {
        maybeEmitIdleFrame();
      }
    },

    syncVideo(video, opts) {
      if (disabled || !isVideo(video)) {
        return { managed: false, wantsUnityRawVolume: false };
      }

      const enabled = opts && opts.enabled !== undefined ? Boolean(opts.enabled) : config.enabled;
      const leveling = opts && opts.leveling !== undefined ? Boolean(opts.leveling) : config.leveling;
      let dynChanged = false;
      if (opts && opts.boostEnabled !== undefined) {
        config.boostEnabled = Boolean(opts.boostEnabled);
        dynChanged = true;
      }
      if (opts && opts.boostFloor !== undefined) {
        config.boostFloor = normalizeBoostFloor(opts.boostFloor, config.boostFloor);
        dynChanged = true;
      } else if (opts && opts.lowBoost !== undefined && opts.boostEnabled === undefined) {
        config.boostEnabled = Number(opts.lowBoost) > 0;
        config.boostFloor = migrateLegacyBoostFloor(opts.lowBoost);
        dynChanged = true;
      }
      if (opts && opts.limiterEnabled !== undefined) {
        config.limiterEnabled = Boolean(opts.limiterEnabled);
        dynChanged = true;
      } else if (opts && opts.limiterMode === 'off') {
        config.limiterEnabled = false;
        dynChanged = true;
      }
      if (opts && opts.limiterMode !== undefined && opts.limiterMode !== 'off') {
        config.limiterMode = normalizeLimiterMode(opts.limiterMode, config.limiterMode);
        dynChanged = true;
      }
      if (opts && opts.limiterCeiling !== undefined) {
        config.limiterCeiling = normalizeLimiterCeiling(opts.limiterCeiling, config.limiterCeiling);
        dynChanged = true;
      }
      if (dynChanged) {
        postWorkletConfig();
        if (engine === 'fallback') updateFallbackCompParams();
      }

      const existing = records.get(video);
      if (existing) {
        if (!video.isConnected) {
          disconnectSource(video, existing);
          managedVideos.delete(video);
        } else {
          managedVideos.add(video);
        }
        const curSrc = getVideoSrc(video);
        if (curSrc && existing.src && curSrc !== existing.src) {
          api.onSourceChange(video);
        } else if (curSrc && !existing.src) {
          existing.src = curSrc;
          existing.taintedRisk = !isCorsSafeVideo(video);
        }
        return applyRecordState(video, existing, opts);
      }

      if (!enabled || !leveling) {
        pendingVideos.delete(video);
        return { managed: false, wantsUnityRawVolume: false };
      }

      if (failedVideos.has(video) || !isCorsSafeVideo(video)) {
        return { managed: false, wantsUnityRawVolume: false };
      }

      const rec = attachVideo(video, opts);
      if (!rec) return { managed: false, wantsUnityRawVolume: false };
      return applyRecordState(video, rec, opts);
    },

    tryAutoStart() {
      if (disabled || !config.enabled || !config.leveling) return false;
      const ctx = ensureContextAndBus(true);
      if (!ctx) return false;

      if (ctx.state === 'running') {
        ctxHasEverRun = true;
        flushPendingVideos();
        reconcileBus();
        return true;
      }

      // Attempt MEI-allowed resume WITHOUT attaching videos (never silences autoplay!)
      resumeContextIfNeeded();
      return ctx.state === 'running';
    },

    setMetering(active, onFrame) {
      const next = Boolean(active);
      meteringActive = next;
      meterCallback = next && typeof onFrame === 'function' ? onFrame : null;
      lastIdleSig = '';

      postWorkletConfig();

      if (next) {
        if (config.enabled && config.leveling && (ctxHasEverRun || hasActivation())) {
          flushPendingVideos();
        }
        reconcileBus();
        if (playingVideos.size === 0) {
          maybeEmitIdleFrame(true);
        } else if (engine === 'fallback') {
          startFallbackTimerIfNeeded();
        }
      } else if (engine === 'fallback' && (!config.enabled || !config.leveling)) {
        stopFallbackTimer();
      }
    },

    onSourceChange(video) {
      if (!isVideo(video)) return;
      const rec = records.get(video);
      const newSrc = getVideoSrc(video);

      if (rec) {
        if (!newSrc) {
          resetProcessorEnvelope();
          disconnectSource(video, rec);
          if (playingVideos.size === 0) {
            stopFallbackTimer();
            scheduleAutoSuspend();
            if (meteringActive) maybeEmitIdleFrame();
          }
          return;
        }
        rec.src = newSrc;
        rec.taintedRisk = !isCorsSafeVideo(video);
        rec.perVideoMuted = false;
        resetProcessorEnvelope();
        applyRecordState(video, rec);
        return;
      }

      if (config.enabled && config.leveling && isCorsSafeVideo(video) && !failedVideos.has(video)) {
        if (audioCtx && (ctxHasEverRun || audioCtx.state === 'running')) {
          const attached = attachVideo(video);
          if (attached) applyRecordState(video, attached);
        } else if (!video.paused && !video.ended) {
          pendingVideos.add(video);
        }
      }
    },

    onPlayStateChange(video) {
      if (disabled || !isVideo(video)) return;
      const rec = records.get(video);

      if (!video.isConnected || video.paused || video.ended) {
        if (rec) disconnectSource(video, rec);
        if (!video.isConnected) managedVideos.delete(video);
        pendingVideos.delete(video);
        if (playingVideos.size === 0) {
          stopFallbackTimer();
          if (meteringActive) maybeEmitIdleFrame();
          scheduleAutoSuspend();
        }
        return;
      }

      clearSuspendTimer();
      if (audioCtx && audioCtx.state === 'suspended') {
        resumeContextIfNeeded();
      }

      if (rec) {
        managedVideos.add(video);
        const curSrc = getVideoSrc(video);
        if (curSrc && rec.src && curSrc !== rec.src) {
          api.onSourceChange(video);
          return;
        }
        if (shouldRouteToBus(video, rec)) {
          connectSource(video, rec);
          startFallbackTimerIfNeeded();
        } else {
          disconnectSource(video, rec);
        }
        return;
      }

      if (config.enabled && config.leveling && !failedVideos.has(video) && isCorsSafeVideo(video)) {
        const attached = attachVideo(video);
        if (attached) applyRecordState(video, attached);
      }
    },

    onUserGesture() {
      if (disabled) return;
      const alreadyActive = gestureSeen && ctxHasEverRun && audioCtx && audioCtx.state === 'running' && pendingVideos.size === 0;
      if (alreadyActive) return;
      gestureSeen = true;
      if (!config.enabled || !config.leveling) return;

      const ctx = ensureContextAndBus(true);
      if (!ctx) return;

      if (ctx.state === 'running') {
        ctxHasEverRun = true;
        flushPendingVideos();
        reconcileBus();
        return;
      }

      resumeContextIfNeeded();
    },

    isManaged(video) {
      return isVideo(video) && records.has(video);
    },

    getDiagnostics(video) {
      if (!isVideo(video)) return null;
      const rec = records.get(video);
      if (!rec) return null;
      return {
        managed: true,
        bypass: rec.bypass,
        gainDb: round2(lastTelemetry.agcGainDb),
        rmsDb: round2(lastTelemetry.inputRmsDb),
        outputRmsDb: round2(lastTelemetry.outputRmsDb),
        outputPeakDb: round2(lastTelemetry.outputPeakDb),
        limiterGrDb: round2(lastTelemetry.limiterGrDb),
        limiterEnabled: config.limiterEnabled,
        limiterMode: config.limiterMode,
        limiterCeiling: config.limiterCeiling,
        boostEnabled: config.boostEnabled,
        boostFloor: config.boostFloor,
        targetDb: round1(computeEffBoostTargetDb(config.limiterEnabled, config.limiterCeiling, config.boostFloor)),
        engine,
        ctxState: audioCtx ? audioCtx.state : 'none',
      };
    },
  };

  Object.defineProperty(window, LEVELER_KEY, {
    value: api,
    configurable: false,
    enumerable: false,
    writable: false,
  });
})();

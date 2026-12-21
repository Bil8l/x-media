(() => {
  'use strict';

  const STORAGE_KEY = 'xConsistentVolumeSettings';
  const METER_PORT_NAME = 'xvol-meter';
  const METER_MIN_DB = -48;
  const PEAK_HOLD_MS = 900;
  const PEAK_DECAY_PER_SEC = 0.34;
  const MIN_BOOST_FLOOR = -46;
  const MAX_BOOST_FLOOR = -6;
  const MIN_LIMITER_CEILING = -42;
  const MAX_LIMITER_CEILING = -0.5;
  const MAX_DRAG_LIMITER_CEILING = -1;
  const MIN_WINDOW_GAP_DB = 4;
  const BOOST_OFF_RATIO = 0.02;
  const LIMITER_OFF_RATIO = 0.985;
  const VALID_QUALITIES = ['auto', 'best', '1080', '720', '480', '360'];
  const VALID_LIMITER_MODES = ['soft', 'balanced', 'broadcast'];
  const DEFAULTS = {
    enabled: true,
    volume: 0.7,
    muted: false,
    syncFromPlayer: true,
    alwaysUnmuteNew: true,
    captionsOnMute: true,
    audioLeveling: true,
    boostEnabled: true,
    boostFloor: -18,
    limiterEnabled: true,
    limiterMode: 'balanced',
    limiterCeiling: -3,
    hideDuplicateControls: true,
    hideSidebar: false,
    pauseOnBlur: true,
    resumeOnReturn: false,
    quality: 'auto',
    feedScale: 100,
  };

  let settings = { ...DEFAULTS };
  let storageLoaded = false;
  let pendingPatch = null;
  let hasDirtyUnsaved = false;
  let dragSaveTimer = null;
  let hasInitializedLayout = false;
  let activeTabId = null;
  let isDraggingAny = false;
  let lastLocalSaveAt = 0;
  let previewRaf = 0;
  let queuedPreview = null;

  // Live audio-level meter state
  let meterPort = null;
  let meterConnected = false;
  let meterUnavailable = false;
  let meterRaf = 0;
  let meterLastTs = 0;
  let meterLastFrame = null;
  let targetRms = 0;
  let targetGr = 0;
  let targetLiftStart = 0;
  let targetLiftWidth = 0;
  let dispRms = 0;
  let dispGr = 0;
  let dispLiftStart = 0;
  let dispLiftWidth = 0;
  let dispPeak = 0;
  let peakHoldUntil = 0;
  let lastVisRms = '';
  let lastVisGr = '';
  let lastVisPeak = '';
  let lastPeakVis = false;
  let lastVisLiftStart = '';
  let lastVisLiftWidth = '';
  let lastLiftVis = false;
  let activeMeterDrag = null;
  let lastMuteIconKey = '';
  const lastThumbTarget = new WeakMap();

  const DRAG_SAVE_INTERVAL_MS = 80;

  const $ = (id) => document.getElementById(id);
  const enabledToggle = $('enabledToggle');
  const controlsBody = $('controlsBody');
  const volPill = $('volPill');
  const volFill = $('volFill');
  const volThumb = $('volThumb');
  const muteBtn = $('muteBtn');
  const muteIcon = $('muteIcon');
  const volumePct = $('volumePct');
  const volSeg = $('volSeg');
  const volSegThumb = $('volSegThumb');
  const qualitySeg = $('qualitySeg');
  const qualitySegThumb = $('qualitySegThumb');
  const scalePill = $('scalePill');
  const scaleFill = $('scaleFill');
  const scaleThumb = $('scaleThumb');
  const scaleResetBtn = $('scaleResetBtn');
  const scaleReadout = $('scaleReadout');
  const syncToggle = $('syncToggle');
  const unmuteNewToggle = $('unmuteNewToggle');
  const audioLevelingToggle = $('audioLevelingToggle');
  const meterCard = $('meterCard');
  const meterDot = $('meterDot');
  const meterLevelVal = $('meterLevelVal');
  const meterAgcVal = $('meterAgcVal');
  const meterGrVal = $('meterGrVal');
  const meterStage = $('meterStage');
  const meterBar = $('meterBar');
  const meterBoostZone = $('meterBoostZone');
  const meterLimiterZone = $('meterLimiterZone');
  const meterRmsFill = $('meterRmsFill');
  const meterBoostLift = $('meterBoostLift');
  const meterGrFill = $('meterGrFill');
  const meterPeakTick = $('meterPeakTick');
  const meterBoostHandle = $('meterBoostHandle');
  const meterLimiterHandle = $('meterLimiterHandle');
  const meterBoostTip = $('meterBoostTip');
  const meterLimiterTip = $('meterLimiterTip');
  const levelerResetBtn = $('levelerResetBtn');
  const boostChip = $('boostChip');
  const boostReadout = $('boostReadout');
  const limiterChip = $('limiterChip');
  const limiterReadout = $('limiterReadout');
  const limiterSeg = $('limiterSeg');
  const limiterSegThumb = $('limiterSegThumb');
  const hideControlsToggle = $('hideControlsToggle');
  const hideSidebarToggle = $('hideSidebarToggle');
  const pauseOnBlurToggle = $('pauseOnBlurToggle');
  const resumeOnReturnRow = $('resumeOnReturnRow');
  const resumeOnReturnToggle = $('resumeOnReturnToggle');
  const captionsOnMuteToggle = $('captionsOnMuteToggle');

  const volBtns = Array.from(volSeg.querySelectorAll('.seg-btn'));
  const qualityBtns = Array.from(qualitySeg.querySelectorAll('.seg-btn'));
  const limiterBtns = Array.from(limiterSeg.querySelectorAll('.seg-btn'));

  const clampVol = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 100) / 100)) : DEFAULTS.volume;
  };

  const normalizeScale = (val, legacyWidth) => {
    let n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n) && legacyWidth !== null && legacyWidth !== undefined && legacyWidth !== '' && Number.isFinite(Number(legacyWidth))) {
      n = Math.round((Number(legacyWidth) / 600) * 100);
    }
    if (!Number.isFinite(n)) return DEFAULTS.feedScale;
    return Math.min(200, Math.max(100, Math.round(n)));
  };

  const normalizeLimiterMode = (val) => {
    const s = String(val || '').toLowerCase();
    return VALID_LIMITER_MODES.includes(s) ? s : DEFAULTS.limiterMode;
  };

  const normalizeLimiterCeiling = (val) => {
    const n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n)) return DEFAULTS.limiterCeiling;
    return Math.round(Math.min(MAX_LIMITER_CEILING, Math.max(MIN_LIMITER_CEILING, n)) * 2) / 2;
  };

  const normalizeBoostFloor = (val) => {
    const n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n)) return DEFAULTS.boostFloor;
    return Math.round(Math.min(MAX_BOOST_FLOOR, Math.max(MIN_BOOST_FLOOR, n)) * 2) / 2;
  };

  const migrateLegacyBoostFloor = (lowBoost) => {
    const n = Number(lowBoost);
    if (!Number.isFinite(n) || n <= 0) return DEFAULTS.boostFloor;
    const mapped = -22 + (Math.min(24, Math.max(0, n)) / 24) * 8;
    return Math.round(Math.min(MAX_BOOST_FLOOR, Math.max(MIN_BOOST_FLOOR, mapped)) * 2) / 2;
  };

  const normalize = (raw) => {
    const o = raw && typeof raw === 'object' ? raw : {};
    const rawQ = String(o.quality);
    const q = rawQ === 'highest' ? 'best' : rawQ;
    const boostEnabled = o.boostEnabled !== undefined
      ? Boolean(o.boostEnabled)
      : (o.lowBoost !== undefined && Number(o.lowBoost) <= 0 ? false : DEFAULTS.boostEnabled);
    const boostFloor = o.boostFloor !== undefined
      ? normalizeBoostFloor(o.boostFloor)
      : (o.lowBoost !== undefined ? migrateLegacyBoostFloor(o.lowBoost) : DEFAULTS.boostFloor);
    const limiterEnabled = o.limiterEnabled !== undefined
      ? Boolean(o.limiterEnabled)
      : (String(o.limiterMode || '').toLowerCase() === 'off' ? false : DEFAULTS.limiterEnabled);
    return {
      enabled: o.enabled !== undefined ? Boolean(o.enabled) : DEFAULTS.enabled,
      volume: o.volume !== null && o.volume !== undefined && o.volume !== '' ? clampVol(o.volume) : DEFAULTS.volume,
      muted: o.muted !== undefined ? Boolean(o.muted) : DEFAULTS.muted,
      syncFromPlayer: o.syncFromPlayer !== undefined ? Boolean(o.syncFromPlayer) : DEFAULTS.syncFromPlayer,
      alwaysUnmuteNew: o.alwaysUnmuteNew !== undefined ? Boolean(o.alwaysUnmuteNew) : DEFAULTS.alwaysUnmuteNew,
      captionsOnMute: o.captionsOnMute !== undefined ? Boolean(o.captionsOnMute) : DEFAULTS.captionsOnMute,
      audioLeveling: o.audioLeveling !== undefined ? Boolean(o.audioLeveling) : DEFAULTS.audioLeveling,
      boostEnabled,
      boostFloor,
      limiterEnabled,
      limiterMode: normalizeLimiterMode(o.limiterMode),
      limiterCeiling: normalizeLimiterCeiling(o.limiterCeiling),
      hideDuplicateControls: o.hideDuplicateControls !== undefined ? Boolean(o.hideDuplicateControls) : DEFAULTS.hideDuplicateControls,
      hideSidebar: o.hideSidebar !== undefined ? Boolean(o.hideSidebar) : DEFAULTS.hideSidebar,
      pauseOnBlur: o.pauseOnBlur !== undefined ? Boolean(o.pauseOnBlur) : DEFAULTS.pauseOnBlur,
      resumeOnReturn: o.resumeOnReturn !== undefined ? Boolean(o.resumeOnReturn) : DEFAULTS.resumeOnReturn,
      quality: VALID_QUALITIES.includes(q) ? q : DEFAULTS.quality,
      feedScale: normalizeScale(o.feedScale, o.feedWidth),
    };
  };

  const dbToRatio = (db) => {
    const n = Number(db);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, (n - METER_MIN_DB) / -METER_MIN_DB));
  };

  const ratioToDb = (ratio) => METER_MIN_DB + Math.min(1, Math.max(0, ratio)) * -METER_MIN_DB;

  const fmtDb = (db) => `${Number(db).toFixed(1)} dB`;

  const fmtSignedDb = (db) => {
    const n = Number(db);
    if (!Number.isFinite(n) || Math.abs(n) < 0.05) return '0.0 dB';
    return `${n > 0 ? '+' : ''}${n.toFixed(1)} dB`;
  };

  const tipShiftForRatio = (ratio) => {
    if (ratio < 0.16) return '-14%';
    if (ratio > 0.84) return '-86%';
    return '-50%';
  };

  function updateMeterTelemetryText() {
    meterLevelVal.removeAttribute('title');
    if (!settings.enabled) {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = 'Off';
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = 'Boost 0.0 dB';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = 'GR 0.0 dB';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    if (meterUnavailable) {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = '';
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = settings.audioLeveling
        ? (settings.boostEnabled ? 'Boost 0.0 dB' : 'Boost Off')
        : 'Bypass';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = settings.audioLeveling && settings.limiterEnabled ? 'GR 0.0 dB' : 'Limit Off';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    const f = meterLastFrame;
    if (!f || f.status === 'idle') {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = meterConnected ? 'Idle' : 'Connecting';
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = settings.audioLeveling
        ? (settings.boostEnabled ? 'Boost 0.0 dB' : 'Boost Off')
        : 'Bypass';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = settings.audioLeveling && settings.limiterEnabled ? 'GR 0.0 dB' : 'Limit Off';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    if (f.status === 'locked') {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = 'Click X';
      meterLevelVal.setAttribute('title', 'Click anywhere on X.com to activate audio processing');
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = 'Boost Ready';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = 'GR 0.0 dB';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    if (f.status === 'cors') {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = 'Direct MP4';
      meterLevelVal.setAttribute('title', 'This video is a cross-origin MP4 without CORS headers');
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = 'CORS';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = 'GR 0.0 dB';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    if (f.status === 'muted') {
      meterDot.classList.remove('is-active', 'is-boosting', 'is-limiting');
      meterLevelVal.textContent = 'Muted';
      meterLevelVal.classList.remove('is-live');
      meterAgcVal.textContent = 'Boost 0.0 dB';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = 'GR 0.0 dB';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    const outDb = Number.isFinite(Number(f.outputRmsDb)) ? Number(f.outputRmsDb) : -140;
    const isSignal = outDb > METER_MIN_DB + 0.5;
    const boostGainDb = settings.audioLeveling && settings.boostEnabled && f.status === 'active'
      ? Math.max(0, Number(f.agcGainDb) || 0)
      : 0;
    const grDb = settings.audioLeveling && settings.limiterEnabled && f.status === 'active'
      ? Math.min(0, Number(f.limiterGrDb) || 0)
      : 0;
    const isBoosting = boostGainDb >= 0.3;
    const isLimiting = grDb <= -0.2;

    meterDot.classList.toggle('is-active', isSignal && !isLimiting && !isBoosting);
    meterDot.classList.toggle('is-boosting', isBoosting && !isLimiting);
    meterDot.classList.toggle('is-limiting', isLimiting);
    meterLevelVal.textContent = isSignal ? `${Math.round(Math.min(0, outDb))} dB` : '< -48 dB';
    meterLevelVal.classList.toggle('is-live', isSignal);

    if (!settings.audioLeveling) {
      meterAgcVal.textContent = 'Bypass';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
      meterGrVal.textContent = 'GR 0.0 dB';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
      return;
    }

    if (!settings.boostEnabled) {
      meterAgcVal.textContent = 'Boost Off';
      meterAgcVal.classList.add('is-dim');
      meterAgcVal.classList.remove('is-boosting');
    } else {
      meterAgcVal.textContent = `Boost ${fmtSignedDb(boostGainDb)}`;
      meterAgcVal.classList.toggle('is-dim', !isSignal && !isBoosting);
      meterAgcVal.classList.toggle('is-boosting', isBoosting);
    }

    if (!settings.limiterEnabled) {
      meterGrVal.textContent = 'Limit Off';
      meterGrVal.classList.add('is-dim');
      meterGrVal.classList.remove('is-limiting');
    } else {
      meterGrVal.textContent = `GR ${grDb < -0.05 ? grDb.toFixed(1) : '0.0'} dB`;
      meterGrVal.classList.toggle('is-dim', !isSignal && !isLimiting);
      meterGrVal.classList.toggle('is-limiting', isLimiting);
    }
  }

  function applyMeterVisuals() {
    const r = dispRms.toFixed(3);
    if (r !== lastVisRms) {
      lastVisRms = r;
      meterRmsFill.style.setProperty('--rms', r);
    }
    const g = dispGr.toFixed(3);
    if (g !== lastVisGr) {
      lastVisGr = g;
      meterGrFill.style.setProperty('--gr', g);
    }
    const ls = dispLiftStart.toFixed(3);
    if (ls !== lastVisLiftStart) {
      lastVisLiftStart = ls;
      meterBoostLift.style.setProperty('--lift-start', ls);
    }
    const lw = dispLiftWidth.toFixed(3);
    if (lw !== lastVisLiftWidth) {
      lastVisLiftWidth = lw;
      meterBoostLift.style.setProperty('--lift-width', lw);
    }
    const liftVis = dispLiftWidth > 0.008;
    if (liftVis !== lastLiftVis) {
      lastLiftVis = liftVis;
      meterBoostLift.classList.toggle('is-visible', liftVis);
    }
    const p = dispPeak.toFixed(3);
    if (p !== lastVisPeak) {
      lastVisPeak = p;
      meterPeakTick.style.setProperty('--peak', p);
    }
    const vis = dispPeak > 0.008;
    if (vis !== lastPeakVis) {
      lastPeakVis = vis;
      meterPeakTick.classList.toggle('is-visible', vis);
    }
  }

  function tickMeter(ts) {
    meterRaf = 0;
    const dt = meterLastTs ? Math.min(0.1, Math.max(0.008, (ts - meterLastTs) / 1000)) : 0.016;
    meterLastTs = ts;

    const rmsTau = targetRms > dispRms ? 0.032 : 0.18;
    const grTau = targetGr > dispGr ? 0.025 : 0.16;
    const liftTau = targetLiftWidth > dispLiftWidth ? 0.05 : 0.16;
    dispRms += (targetRms - dispRms) * (1 - Math.exp(-dt / rmsTau));
    dispGr += (targetGr - dispGr) * (1 - Math.exp(-dt / grTau));
    dispLiftStart += (targetLiftStart - dispLiftStart) * (1 - Math.exp(-dt / 0.08));
    dispLiftWidth += (targetLiftWidth - dispLiftWidth) * (1 - Math.exp(-dt / liftTau));

    if (targetRms < 0.002 && dispRms < 0.002) dispRms = 0;
    if (targetGr < 0.002 && dispGr < 0.002) dispGr = 0;
    if (targetLiftWidth < 0.002 && dispLiftWidth < 0.002) dispLiftWidth = 0;

    if (ts >= peakHoldUntil && dispPeak > dispRms) {
      dispPeak = Math.max(dispRms, dispPeak - PEAK_DECAY_PER_SEC * dt);
    }
    if (dispPeak < 0.004 && targetRms < 0.002) dispPeak = 0;

    applyMeterVisuals();

    const settled = (
      targetRms <= 0 && targetGr <= 0 && targetLiftWidth <= 0 &&
      dispRms === 0 && dispGr === 0 && dispLiftWidth === 0 && dispPeak === 0
    );
    if (!settled) {
      meterRaf = requestAnimationFrame(tickMeter);
    } else {
      meterLastTs = 0;
    }
  }

  function ensureMeterLoop() {
    if (!meterRaf && typeof requestAnimationFrame === 'function') {
      meterRaf = requestAnimationFrame(tickMeter);
    }
  }

  function handleMeterFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    meterLastFrame = frame;
    const live = settings.enabled && (frame.status === 'active' || frame.status === 'bypass');
    const inDb = live && Number.isFinite(Number(frame.inputRmsDb)) ? Number(frame.inputRmsDb) : -140;
    const rmsDb = live && Number.isFinite(Number(frame.outputRmsDb)) ? Number(frame.outputRmsDb) : -140;
    const peakDb = live && Number.isFinite(Number(frame.outputPeakDb)) ? Number(frame.outputPeakDb) : rmsDb;
    targetRms = live ? dbToRatio(rmsDb) : 0;

    const peakRatio = live ? dbToRatio(peakDb) : 0;
    if (peakRatio >= dispPeak && peakRatio > 0.008) {
      dispPeak = peakRatio;
      peakHoldUntil = (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) + PEAK_HOLD_MS;
    }

    const boostActive = live && settings.audioLeveling && settings.boostEnabled && frame.status === 'active';
    const boostGainDb = boostActive ? Math.max(0, Number(frame.agcGainDb) || 0) : 0;
    if (boostActive && boostGainDb >= 0.3 && targetRms > 0.01) {
      const startRatio = dbToRatio(inDb);
      targetLiftStart = Math.min(startRatio, targetRms);
      targetLiftWidth = Math.max(0, targetRms - targetLiftStart);
    } else {
      targetLiftWidth = 0;
    }

    const grActive = live && settings.audioLeveling && settings.limiterEnabled && frame.status === 'active';
    const grDb = grActive ? Math.max(0, -(Number(frame.limiterGrDb) || 0)) : 0;
    targetGr = Math.min(1, grDb / -METER_MIN_DB);

    meterBar.setAttribute('aria-valuenow', String(Math.round(Math.max(METER_MIN_DB, Math.min(0, rmsDb)))));
    updateMeterTelemetryText();
    ensureMeterLoop();
  }

  function disconnectMeterPort() {
    if (meterPort) {
      try { meterPort.disconnect(); } catch (_) {}
      meterPort = null;
    }
    meterConnected = false;
  }

  function connectMeterPort(tab) {
    if (!tab || tab.id === undefined || !chrome?.tabs?.connect) {
      meterUnavailable = true;
      updateMeterTelemetryText();
      return;
    }
    if (tab.url) {
      let isX = false;
      try {
        const host = new URL(tab.url).hostname.toLowerCase();
        isX = host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
      } catch (_) {}
      if (!isX) {
        meterUnavailable = true;
        updateMeterTelemetryText();
        return;
      }
    }
    try {
      const port = chrome.tabs.connect(tab.id, { name: METER_PORT_NAME, frameId: 0 });
      meterPort = port;
      meterConnected = true;
      meterUnavailable = false;
      port.onMessage.addListener(handleMeterFrame);
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (meterPort !== port) return;
        meterPort = null;
        meterConnected = false;
        if (!meterLastFrame) {
          meterUnavailable = true;
        }
        targetRms = 0;
        targetGr = 0;
        targetLiftWidth = 0;
        updateMeterTelemetryText();
        ensureMeterLoop();
      });
      updateMeterTelemetryText();
    } catch (_) {
      meterUnavailable = true;
      meterConnected = false;
      updateMeterTelemetryText();
    }
  }

  function updateMuteIcon(muted, pct) {
    const key = (muted || pct === 0) ? 'mute' : (pct < 50 ? 'low' : 'high');
    if (key === lastMuteIconKey) return;
    const shouldAnimate = lastMuteIconKey !== '' && !document.body.classList.contains('is-booting');
    lastMuteIconKey = key;
    const svgMarkup = key === 'mute'
      ? '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="m22 9-6 6m0-6 6 6"/>'
      : (key === 'low'
        ? '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="M15.5 8.8a4.6 4.6 0 0 1 0 6.4"/>'
        : '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="M15.5 8.8a4.6 4.6 0 0 1 0 6.4"/><path d="M18.8 5.6a9 9 0 0 1 0 12.8"/>');
    if (shouldAnimate) {
      muteBtn.classList.add('is-swapping');
      setTimeout(() => {
        muteIcon.innerHTML = svgMarkup;
        muteBtn.classList.remove('is-swapping');
      }, 65);
    } else {
      muteIcon.innerHTML = svgMarkup;
    }
  }

  function positionThumb(thumb, activeBtn, immediate) {
    if (!immediate && lastThumbTarget.get(thumb) === activeBtn) return;
    lastThumbTarget.set(thumb, activeBtn || null);
    if (!activeBtn) {
      thumb.classList.remove('is-visible');
      return;
    }
    const inset = Number.isFinite(thumb.offsetLeft) ? thumb.offsetLeft : 2;
    const x = activeBtn.offsetLeft - inset;
    const w = activeBtn.offsetWidth;
    if (immediate) thumb.classList.add('no-anim');
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    thumb.classList.add('is-visible');
    if (immediate) {
      void thumb.offsetWidth;
      thumb.classList.remove('no-anim');
    }
  }

  function render(immediate = false) {
    const pct = Math.round(settings.volume * 100);
    const scale = normalizeScale(settings.feedScale);

    enabledToggle.checked = settings.enabled;
    syncToggle.checked = settings.syncFromPlayer;
    unmuteNewToggle.checked = settings.alwaysUnmuteNew;
    audioLevelingToggle.checked = settings.audioLeveling;
    hideControlsToggle.checked = settings.hideDuplicateControls;
    hideSidebarToggle.checked = settings.hideSidebar;
    pauseOnBlurToggle.checked = settings.pauseOnBlur;
    resumeOnReturnToggle.checked = settings.resumeOnReturn;
    captionsOnMuteToggle.checked = settings.captionsOnMute;
    resumeOnReturnToggle.disabled = !settings.pauseOnBlur;
    resumeOnReturnRow.classList.toggle('is-disabled', !settings.pauseOnBlur);
    controlsBody.classList.toggle('is-disabled', !settings.enabled);

    const volRatio = settings.muted ? 0 : settings.volume;
    volFill.style.setProperty('--val', String(volRatio));
    volThumb.style.setProperty('--val', String(volRatio));
    volPill.classList.toggle('is-muted', settings.muted);
    muteBtn.classList.toggle('is-muted', settings.muted);
    volumePct.classList.toggle('is-muted', settings.muted);
    volPill.setAttribute('aria-valuenow', String(pct));
    volumePct.textContent = settings.muted ? 'Muted' : `${pct}%`;
    updateMuteIcon(settings.muted, pct);

    let activeVolBtn = null;
    for (const btn of volBtns) {
      const match = !settings.muted && Number(btn.dataset.vol) === pct;
      btn.classList.toggle('is-active', match);
      if (match) activeVolBtn = btn;
    }
    positionThumb(volSegThumb, activeVolBtn, immediate);

    let activeQBtn = null;
    for (const btn of qualityBtns) {
      const match = btn.dataset.quality === settings.quality;
      btn.classList.toggle('is-active', match);
      if (match) activeQBtn = btn;
    }
    positionThumb(qualitySegThumb, activeQBtn, immediate);

    const scaleRatio = (scale - 100) / 100;
    scaleFill.style.setProperty('--val', String(scaleRatio));
    scaleThumb.style.setProperty('--val', String(scaleRatio));
    scalePill.setAttribute('aria-valuenow', String(scale));
    scaleReadout.textContent = scale <= 100 ? 'Default' : `${scale}%`;
    scaleResetBtn.classList.toggle('is-visible', scale > 100);

    // Audio leveler interactive meter markers (Purple Boost Floor + Yellow Limiter Ceiling)
    const boostOn = Boolean(settings.boostEnabled);
    const boostFloor = normalizeBoostFloor(settings.boostFloor);
    const limOn = Boolean(settings.limiterEnabled);
    const ceil = normalizeLimiterCeiling(settings.limiterCeiling);
    const effBoostFloor = limOn ? Math.min(boostFloor, ceil - MIN_WINDOW_GAP_DB) : boostFloor;
    const boostPos = boostOn ? dbToRatio(effBoostFloor) : 0;
    const ceilPos = limOn ? dbToRatio(ceil) : 1;
    const boostActive = settings.audioLeveling && boostOn;
    const limiterActive = settings.audioLeveling && limOn;

    meterCard.classList.toggle('is-off', !settings.audioLeveling);
    meterCard.classList.toggle('is-boost-off', !boostOn);
    meterCard.classList.toggle('is-limiter-off', !limOn);

    meterBoostZone.style.setProperty('--boost', boostPos.toFixed(4));
    meterLimiterZone.style.setProperty('--ceil', ceilPos.toFixed(4));
    meterGrFill.style.setProperty('--ceil', ceilPos.toFixed(4));

    meterBoostHandle.style.setProperty('--pos', boostPos.toFixed(4));
    meterBoostHandle.classList.toggle('is-parked', !boostOn);
    meterBoostHandle.setAttribute('aria-valuenow', String(boostOn ? effBoostFloor : METER_MIN_DB));
    meterBoostHandle.setAttribute('aria-valuetext', boostOn ? fmtDb(effBoostFloor) : 'Off');
    meterBoostTip.textContent = boostOn ? fmtDb(effBoostFloor) : 'Boost Off';
    meterBoostTip.style.setProperty('--tip-shift', tipShiftForRatio(boostPos));

    meterLimiterHandle.style.setProperty('--pos', ceilPos.toFixed(4));
    meterLimiterHandle.classList.toggle('is-parked', !limOn);
    meterLimiterHandle.setAttribute('aria-valuenow', String(limOn ? ceil : 0));
    meterLimiterHandle.setAttribute('aria-valuetext', limOn ? fmtDb(ceil) : 'Off');
    meterLimiterTip.textContent = limOn ? fmtDb(ceil) : 'Limit Off';
    meterLimiterTip.style.setProperty('--tip-shift', tipShiftForRatio(ceilPos));

    const isNonDefault = (
      boostOn !== DEFAULTS.boostEnabled ||
      Math.abs(boostFloor - DEFAULTS.boostFloor) > 0.01 ||
      limOn !== DEFAULTS.limiterEnabled ||
      Math.abs(ceil - DEFAULTS.limiterCeiling) > 0.01 ||
      settings.limiterMode !== DEFAULTS.limiterMode
    );
    levelerResetBtn.classList.toggle('is-visible', settings.audioLeveling && isNonDefault);

    boostChip.classList.toggle('is-disabled', !settings.audioLeveling);
    boostChip.classList.toggle('is-off', !boostOn);
    boostChip.classList.toggle('is-active-drag', activeMeterDrag === 'boost');
    boostReadout.textContent = boostOn ? fmtDb(effBoostFloor) : 'Off';

    limiterChip.classList.toggle('is-disabled', !settings.audioLeveling);
    limiterChip.classList.toggle('is-off', !limOn);
    limiterChip.classList.toggle('is-active-drag', activeMeterDrag === 'limiter');
    limiterReadout.textContent = limOn ? fmtDb(ceil) : 'Off';

    limiterSeg.classList.toggle('is-disabled', !settings.audioLeveling);
    limiterSeg.classList.toggle('is-muted-seg', settings.audioLeveling && !limOn);
    let activeLimBtn = null;
    for (const btn of limiterBtns) {
      const match = limOn && btn.dataset.limiter === settings.limiterMode;
      btn.classList.toggle('is-active', match);
      if (match) activeLimBtn = btn;
    }
    positionThumb(limiterSegThumb, activeLimBtn, immediate);

    if (!settings.enabled || !boostActive) {
      targetLiftWidth = 0;
      ensureMeterLoop();
    }
    if (!settings.enabled || !limiterActive) {
      targetGr = 0;
      ensureMeterLoop();
    }
    if (!settings.enabled) {
      targetRms = 0;
      ensureMeterLoop();
    }
    updateMeterTelemetryText();
  }

  function sendLivePreview(patch) {
    if (activeTabId === null || !chrome?.tabs?.sendMessage) return;
    queuedPreview = { ...(queuedPreview || {}), ...patch };
    if (previewRaf) return;
    previewRaf = requestAnimationFrame(() => {
      previewRaf = 0;
      const payload = queuedPreview;
      queuedPreview = null;
      if (!payload || activeTabId === null) return;
      try {
        chrome.tabs.sendMessage(activeTabId, { type: 'PREVIEW', patch: payload }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    });
  }

  function persistCurrent() {
    if (dragSaveTimer !== null) {
      clearTimeout(dragSaveTimer);
      dragSaveTimer = null;
    }
    if (!storageLoaded) return;
    hasDirtyUnsaved = false;
    lastLocalSaveAt = Date.now();
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: settings }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }

  function scheduleDragSave() {
    if (dragSaveTimer !== null) return;
    dragSaveTimer = setTimeout(() => {
      dragSaveTimer = null;
      if (hasDirtyUnsaved) persistCurrent();
    }, DRAG_SAVE_INTERVAL_MS);
  }

  function applyDragPatch(patch) {
    if (!storageLoaded) {
      pendingPatch = { ...(pendingPatch || {}), ...patch };
    }
    settings = normalize({ ...settings, ...patch });
    hasDirtyUnsaved = true;
    render(false);
    sendLivePreview(patch);
    scheduleDragSave();
  }

  function flushPendingSave() {
    if (!hasDirtyUnsaved && !pendingPatch) return;
    if (!storageLoaded) {
      const patch = pendingPatch;
      if (!patch) return;
      try {
        chrome.storage.local.get([STORAGE_KEY], (res) => {
          if (chrome.runtime.lastError) return;
          const merged = normalize({ ...normalize(res && res[STORAGE_KEY]), ...patch });
          pendingPatch = null;
          hasDirtyUnsaved = false;
          settings = merged;
          storageLoaded = true;
          lastLocalSaveAt = Date.now();
          chrome.storage.local.set({ [STORAGE_KEY]: merged }, () => {
            void chrome.runtime.lastError;
          });
        });
      } catch (_) {}
      return;
    }
    persistCurrent();
  }

  function save(patch) {
    if (!storageLoaded) {
      pendingPatch = { ...(pendingPatch || {}), ...patch };
    }
    settings = normalize({ ...settings, ...patch });
    hasDirtyUnsaved = true;
    render(false);
    persistCurrent();
  }

  function bindPillSlider(pillEl, ignoreSelector, onDragRatio, onCommit) {
    let rect = null;
    let dragging = false;

    const applyX = (clientX) => {
      if (!rect || rect.width <= 0) return;
      const clamped = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      onDragRatio(clamped);
    };

    pillEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (ignoreSelector && e.target.closest(ignoreSelector)) return;
      e.preventDefault();
      dragging = true;
      isDraggingAny = true;
      rect = pillEl.getBoundingClientRect();
      pillEl.classList.add('is-dragging');
      try { pillEl.setPointerCapture(e.pointerId); } catch (_) {}
      applyX(e.clientX);
    });

    pillEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
        end();
        return;
      }
      applyX(e.clientX);
    });

    const end = () => {
      if (!dragging) return;
      dragging = false;
      isDraggingAny = false;
      rect = null;
      pillEl.classList.remove('is-dragging');
      if (hasDirtyUnsaved || pendingPatch) onCommit();
    };
    pillEl.addEventListener('pointerup', end);
    pillEl.addEventListener('pointercancel', end);
    pillEl.addEventListener('lostpointercapture', end);
    window.addEventListener('blur', end);
  }

  // Smooth 60fps Volume pill (live preview + throttled drag save, immediate save on release/hide)
  bindPillSlider(
    volPill,
    '#muteBtn',
    (ratio) => {
      const vol = clampVol(ratio);
      if (Math.abs(settings.volume - vol) > 0.005 || (vol > 0 && settings.muted)) {
        const nextMuted = vol === 0 ? settings.muted : false;
        applyDragPatch({ volume: vol, muted: nextMuted });
      }
    },
    () => persistCurrent()
  );

  // Smooth 60fps percentage Feed Size pill (100% Default -> 200%, throttled drag save + immediate save on release/hide)
  bindPillSlider(
    scalePill,
    null,
    (ratio) => {
      const scale = normalizeScale(100 + ratio * 100);
      if (settings.feedScale !== scale) {
        applyDragPatch({ feedScale: scale });
      }
    },
    () => persistCurrent()
  );

  // Direct interactive Volume Meter controls: Purple Boost line (left) + Yellow Limiter line (right)
  (() => {
    let dragRect = null;
    let dragPointerId = null;
    let activatedFromOff = false;
    let movedPastEdge = false;

    const roundHalf = (n) => Math.round(n * 2) / 2;

    const applyDragAtX = (clientX, isInitial) => {
      if (!dragRect || dragRect.width <= 0 || !activeMeterDrag) return;
      const ratio = Math.min(1, Math.max(0, (clientX - dragRect.left) / dragRect.width));
      const rawDb = ratioToDb(ratio);

      if (activeMeterDrag === 'limiter') {
        if (isInitial && activatedFromOff && ratio >= LIMITER_OFF_RATIO) {
          applyDragPatch({ limiterEnabled: true, limiterCeiling: MAX_DRAG_LIMITER_CEILING });
          return;
        }
        if (!isInitial && ratio >= LIMITER_OFF_RATIO && (!activatedFromOff || movedPastEdge)) {
          if (settings.limiterEnabled) {
            applyDragPatch({ limiterEnabled: false });
          }
          return;
        }
        if (ratio < LIMITER_OFF_RATIO) movedPastEdge = true;

        const minCeil = settings.boostEnabled
          ? Math.max(MIN_LIMITER_CEILING, MIN_BOOST_FLOOR + MIN_WINDOW_GAP_DB)
          : MIN_LIMITER_CEILING;
        const ceil = Math.min(MAX_DRAG_LIMITER_CEILING, Math.max(minCeil, roundHalf(rawDb)));
        const patch = { limiterEnabled: true, limiterCeiling: ceil };
        if (settings.boostEnabled && settings.boostFloor > ceil - MIN_WINDOW_GAP_DB) {
          patch.boostFloor = normalizeBoostFloor(ceil - MIN_WINDOW_GAP_DB);
        }
        const changed = (
          !settings.limiterEnabled ||
          Math.abs(settings.limiterCeiling - ceil) > 0.01 ||
          (patch.boostFloor !== undefined && Math.abs(settings.boostFloor - patch.boostFloor) > 0.01)
        );
        if (changed) applyDragPatch(patch);
        return;
      }

      if (activeMeterDrag === 'boost') {
        if (isInitial && activatedFromOff && ratio <= BOOST_OFF_RATIO) {
          applyDragPatch({ boostEnabled: true, boostFloor: MIN_BOOST_FLOOR });
          return;
        }
        if (!isInitial && ratio <= BOOST_OFF_RATIO && (!activatedFromOff || movedPastEdge)) {
          if (settings.boostEnabled) {
            applyDragPatch({ boostEnabled: false });
          }
          return;
        }
        if (ratio > BOOST_OFF_RATIO) movedPastEdge = true;

        const maxBoost = settings.limiterEnabled
          ? Math.min(MAX_BOOST_FLOOR, settings.limiterCeiling - MIN_WINDOW_GAP_DB)
          : MAX_BOOST_FLOOR;
        const floor = Math.min(maxBoost, Math.max(MIN_BOOST_FLOOR, roundHalf(rawDb)));
        const changed = !settings.boostEnabled || Math.abs(settings.boostFloor - floor) > 0.01;
        if (changed) applyDragPatch({ boostEnabled: true, boostFloor: floor });
      }
    };

    const endDrag = () => {
      if (!activeMeterDrag) return;
      activeMeterDrag = null;
      dragPointerId = null;
      dragRect = null;
      activatedFromOff = false;
      movedPastEdge = false;
      isDraggingAny = false;
      meterStage.classList.remove('is-dragging');
      meterBoostHandle.classList.remove('is-dragging');
      meterLimiterHandle.classList.remove('is-dragging');
      boostChip.classList.remove('is-active-drag');
      limiterChip.classList.remove('is-active-drag');
      if (hasDirtyUnsaved || pendingPatch) persistCurrent();
    };

    meterStage.addEventListener('pointerdown', (e) => {
      if (!settings.enabled || !settings.audioLeveling) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (activeMeterDrag) return;
      e.preventDefault();

      dragRect = meterBar.getBoundingClientRect();
      if (!dragRect || dragRect.width <= 0) return;

      const ratio = Math.min(1, Math.max(0, (e.clientX - dragRect.left) / dragRect.width));
      let target = null;
      if (e.target.closest('#meterBoostHandle')) {
        target = 'boost';
      } else if (e.target.closest('#meterLimiterHandle')) {
        target = 'limiter';
      } else {
        const effBoost = settings.limiterEnabled
          ? Math.min(settings.boostFloor, settings.limiterCeiling - MIN_WINDOW_GAP_DB)
          : settings.boostFloor;
        const boostRatio = settings.boostEnabled ? dbToRatio(effBoost) : 0;
        const limRatio = settings.limiterEnabled ? dbToRatio(settings.limiterCeiling) : 1;
        const distBoost = Math.abs(ratio - boostRatio);
        const distLim = Math.abs(ratio - limRatio);
        target = distBoost < distLim ? 'boost' : (distLim < distBoost ? 'limiter' : (ratio < 0.5 ? 'boost' : 'limiter'));
      }

      activeMeterDrag = target;
      dragPointerId = e.pointerId;
      isDraggingAny = true;
      activatedFromOff = target === 'boost' ? !settings.boostEnabled : !settings.limiterEnabled;
      movedPastEdge = false;

      meterStage.classList.add('is-dragging');
      meterStage.classList.remove('is-hover-left', 'is-hover-right');
      meterBoostHandle.classList.toggle('is-dragging', target === 'boost');
      meterLimiterHandle.classList.toggle('is-dragging', target === 'limiter');
      boostChip.classList.toggle('is-active-drag', target === 'boost');
      limiterChip.classList.toggle('is-active-drag', target === 'limiter');

      try { meterStage.setPointerCapture(e.pointerId); } catch (_) {}
      applyDragAtX(e.clientX, true);
    });

    meterStage.addEventListener('pointermove', (e) => {
      if (activeMeterDrag) {
        if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          endDrag();
          return;
        }
        applyDragAtX(e.clientX, false);
        return;
      }

      if (!settings.enabled || !settings.audioLeveling || e.pointerType !== 'mouse') return;
      const r = meterBar.getBoundingClientRect();
      if (!r || r.width <= 0) return;
      const ratio = (e.clientX - r.left) / r.width;
      meterStage.classList.toggle('is-hover-left', !settings.boostEnabled && ratio >= -0.04 && ratio <= 0.18);
      meterStage.classList.toggle('is-hover-right', !settings.limiterEnabled && ratio >= 0.82 && ratio <= 1.04);
    });

    meterStage.addEventListener('pointerleave', () => {
      meterStage.classList.remove('is-hover-left', 'is-hover-right');
    });

    meterStage.addEventListener('pointerup', endDrag);
    meterStage.addEventListener('pointercancel', endDrag);
    meterStage.addEventListener('lostpointercapture', endDrag);
    window.addEventListener('blur', endDrag);
  })();

  volPill.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.05;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      save({ volume: clampVol(settings.volume + step), muted: false });
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      save({ volume: clampVol(settings.volume - step) });
    }
  });

  meterBoostHandle.addEventListener('keydown', (e) => {
    if (!settings.audioLeveling) return;
    const step = e.shiftKey ? 3 : 1;
    const maxBoost = settings.limiterEnabled
      ? Math.min(MAX_BOOST_FLOOR, settings.limiterCeiling - MIN_WINDOW_GAP_DB)
      : MAX_BOOST_FLOOR;
    if (e.key === 'Home') {
      e.preventDefault();
      save({ boostEnabled: false });
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!settings.boostEnabled) {
        save({ boostEnabled: true, boostFloor: Math.min(maxBoost, Math.max(MIN_BOOST_FLOOR, settings.boostFloor)) });
      } else {
        save({ boostEnabled: true, boostFloor: Math.min(maxBoost, normalizeBoostFloor(settings.boostFloor + step)) });
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (!settings.boostEnabled) return;
      const next = settings.boostFloor - step;
      if (next < MIN_BOOST_FLOOR) {
        save({ boostEnabled: false });
      } else {
        save({ boostEnabled: true, boostFloor: normalizeBoostFloor(next) });
      }
    }
  });

  meterLimiterHandle.addEventListener('keydown', (e) => {
    if (!settings.audioLeveling) return;
    const step = e.shiftKey ? 2 : 0.5;
    if (e.key === 'End') {
      e.preventDefault();
      save({ limiterEnabled: false });
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = settings.limiterEnabled ? settings.limiterCeiling - step : Math.min(MAX_DRAG_LIMITER_CEILING, settings.limiterCeiling);
      const minCeil = settings.boostEnabled
        ? Math.max(MIN_LIMITER_CEILING, MIN_BOOST_FLOOR + MIN_WINDOW_GAP_DB)
        : MIN_LIMITER_CEILING;
      const ceil = Math.max(minCeil, normalizeLimiterCeiling(base));
      const patch = { limiterEnabled: true, limiterCeiling: ceil };
      if (settings.boostEnabled && settings.boostFloor > ceil - MIN_WINDOW_GAP_DB) {
        patch.boostFloor = normalizeBoostFloor(ceil - MIN_WINDOW_GAP_DB);
      }
      save(patch);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!settings.limiterEnabled) return;
      const next = settings.limiterCeiling + step;
      if (next > MAX_LIMITER_CEILING) {
        save({ limiterEnabled: false });
      } else {
        save({ limiterEnabled: true, limiterCeiling: normalizeLimiterCeiling(next) });
      }
    }
  });

  scalePill.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      save({ feedScale: normalizeScale(settings.feedScale + step) });
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      save({ feedScale: normalizeScale(settings.feedScale - step) });
    }
  });

  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (settings.muted) {
      const patch = { muted: false };
      if (settings.volume <= 0.001) patch.volume = DEFAULTS.volume;
      save(patch);
    } else if (settings.volume <= 0.001) {
      save({ muted: false, volume: DEFAULTS.volume });
    } else {
      save({ muted: true });
    }
  });

  boostChip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!settings.audioLeveling) return;
    if (settings.boostEnabled) {
      save({ boostEnabled: false });
    } else {
      const maxBoost = settings.limiterEnabled
        ? Math.min(MAX_BOOST_FLOOR, settings.limiterCeiling - MIN_WINDOW_GAP_DB)
        : MAX_BOOST_FLOOR;
      save({ boostEnabled: true, boostFloor: Math.min(maxBoost, settings.boostFloor) });
    }
  });

  limiterChip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!settings.audioLeveling) return;
    if (settings.limiterEnabled) {
      save({ limiterEnabled: false });
    } else {
      const ceil = normalizeLimiterCeiling(settings.limiterCeiling);
      const patch = { limiterEnabled: true, limiterCeiling: ceil };
      if (settings.boostEnabled && settings.boostFloor > ceil - MIN_WINDOW_GAP_DB) {
        patch.boostFloor = normalizeBoostFloor(ceil - MIN_WINDOW_GAP_DB);
      }
      save(patch);
    }
  });

  levelerResetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    save({
      boostEnabled: DEFAULTS.boostEnabled,
      boostFloor: DEFAULTS.boostFloor,
      limiterEnabled: DEFAULTS.limiterEnabled,
      limiterCeiling: DEFAULTS.limiterCeiling,
      limiterMode: DEFAULTS.limiterMode,
    });
  });

  scaleResetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    save({ feedScale: 100 });
  });

  for (const btn of volBtns) {
    btn.addEventListener('click', () => {
      save({ volume: clampVol(Number(btn.dataset.vol) / 100), muted: false });
    });
  }

  for (const btn of qualityBtns) {
    btn.addEventListener('click', () => {
      save({ quality: btn.dataset.quality });
    });
  }

  for (const btn of limiterBtns) {
    btn.addEventListener('click', () => {
      const patch = { limiterMode: btn.dataset.limiter, limiterEnabled: true };
      const ceil = normalizeLimiterCeiling(settings.limiterCeiling);
      if (settings.boostEnabled && settings.boostFloor > ceil - MIN_WINDOW_GAP_DB) {
        patch.boostFloor = normalizeBoostFloor(ceil - MIN_WINDOW_GAP_DB);
      }
      save(patch);
    });
  }

  enabledToggle.addEventListener('change', () => save({ enabled: enabledToggle.checked }));
  syncToggle.addEventListener('change', () => save({ syncFromPlayer: syncToggle.checked }));
  unmuteNewToggle.addEventListener('change', () => save({ alwaysUnmuteNew: unmuteNewToggle.checked }));
  audioLevelingToggle.addEventListener('change', () => save({ audioLeveling: audioLevelingToggle.checked }));
  hideControlsToggle.addEventListener('change', () => save({ hideDuplicateControls: hideControlsToggle.checked }));
  hideSidebarToggle.addEventListener('change', () => save({ hideSidebar: hideSidebarToggle.checked }));
  pauseOnBlurToggle.addEventListener('change', () => save({ pauseOnBlur: pauseOnBlurToggle.checked }));
  resumeOnReturnToggle.addEventListener('change', () => save({ resumeOnReturn: resumeOnReturnToggle.checked }));
  captionsOnMuteToggle.addEventListener('change', () => save({ captionsOnMute: captionsOnMuteToggle.checked }));

  if (chrome?.tabs?.query) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!chrome.runtime.lastError && tabs && tabs[0] && tabs[0].id !== undefined) {
        activeTabId = tabs[0].id;
        connectMeterPort(tabs[0]);
      } else {
        meterUnavailable = true;
        updateMeterTelemetryText();
      }
    });
  }

  window.addEventListener('pagehide', () => {
    flushPendingSave();
    disconnectMeterPort();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSave();
  });

  chrome.storage.local.get([STORAGE_KEY], (result) => {
    if (chrome.runtime.lastError || storageLoaded) return;
    const loaded = normalize(result && result[STORAGE_KEY]);
    storageLoaded = true;
    if (pendingPatch) {
      const patch = pendingPatch;
      pendingPatch = null;
      settings = normalize({ ...loaded, ...patch });
      render(!hasInitializedLayout);
      hasInitializedLayout = true;
      persistCurrent();
    } else {
      settings = loaded;
      render(!hasInitializedLayout);
      hasInitializedLayout = true;
    }
    requestAnimationFrame(() => document.body.classList.remove('is-booting'));
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STORAGE_KEY] || isDraggingAny) return;
    if (Date.now() - lastLocalSaveAt < 350) return;
    const next = normalize(changes[STORAGE_KEY].newValue);
    settings = pendingPatch ? normalize({ ...next, ...pendingPatch }) : next;
    render(false);
  });
})();

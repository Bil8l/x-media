(() => {
  'use strict';

  const BaseProcessor = typeof AudioWorkletProcessor === 'function'
    ? AudioWorkletProcessor
    : class AudioWorkletProcessorStub {
        constructor() {
          this.port = { onmessage: null, postMessage() {} };
        }
      };

  // =========================================================================
  // Mastering Constants (Zero allocations inside process())
  // =========================================================================
  const MAX_BOOST_GAIN_DB = 24.0;
  const DEFAULT_BOOST_ENABLED = true;
  const DEFAULT_BOOST_FLOOR_DB = -18.0;
  const MIN_BOOST_FLOOR_DB = -46.0;
  const MAX_BOOST_FLOOR_DB = -6.0;
  const DEFAULT_LIMITER_ENABLED = true;
  const DEFAULT_CEILING_DB = -3.0;
  const MIN_CEILING_DB = -42.0;
  const MAX_CEILING_DB = -0.5;
  const MIN_WINDOW_GAP_DB = 4.0;
  const DEADBAND_DB = 0.4;
  const SAFETY_OFF_CEIL_DB = -0.2;
  const SAFETY_OFF_CEIL_LIN = Math.pow(10, SAFETY_OFF_CEIL_DB / 20);

  const COMP_PRESETS = {
    soft:      { threshOffset: -9, knee: 16, ratio: 2.0, attackS: 0.018, releaseS: 0.240, limSlowRelS: 0.260 },
    balanced:  { threshOffset: -7, knee: 12, ratio: 2.8, attackS: 0.012, releaseS: 0.180, limSlowRelS: 0.200 },
    broadcast: { threshOffset: -6, knee: 8,  ratio: 4.0, attackS: 0.007, releaseS: 0.140, limSlowRelS: 0.140 },
  };

  const VALID_MODES = ['soft', 'balanced', 'broadcast'];
  const clamp = (v, min, max) => (v < min ? min : v > max ? max : v);
  const round1 = (v) => Math.round(v * 10) / 10;
  const dbToLin = (db) => Math.pow(10, db / 20);

  const normalizeMode = (m, fallback = 'balanced') => (
    m !== undefined && m !== null && VALID_MODES.includes(String(m)) ? String(m) : fallback
  );
  const normalizeCeiling = (c, fallback = DEFAULT_CEILING_DB) => {
    if (c === undefined || c === null || c === '') return fallback;
    const n = Number(c);
    return Number.isFinite(n) ? clamp(Math.round(n * 2) / 2, MIN_CEILING_DB, MAX_CEILING_DB) : fallback;
  };
  const normalizeBoostFloor = (b, fallback = DEFAULT_BOOST_FLOOR_DB) => {
    if (b === undefined || b === null || b === '') return fallback;
    const n = Number(b);
    return Number.isFinite(n) ? clamp(Math.round(n * 2) / 2, MIN_BOOST_FLOOR_DB, MAX_BOOST_FLOOR_DB) : fallback;
  };
  const migrateLegacyBoostFloor = (lowBoost) => {
    const n = Number(lowBoost);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_BOOST_FLOOR_DB;
    const mapped = -22 + (clamp(n, 0, 24) / 24) * 8;
    return clamp(Math.round(mapped * 2) / 2, MIN_BOOST_FLOOR_DB, MAX_BOOST_FLOOR_DB);
  };

  class XVolMasteringProcessor extends BaseProcessor {
    constructor(options) {
      super();
      const opts = (options && options.processorOptions) || {};
      const fs = (Number(opts.sampleRate) > 0 ? Number(opts.sampleRate) : 0)
        || (typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000);
      this.fs = fs;

      // Exact ITU-R BS.1770-4 stereo K-weighting coefficients for any sampleRate
      // Stage 1: High-shelf (+4.0 dB @ 1681.97 Hz, Q = 0.707175)
      {
        const db = 3.999843853973347;
        const f0 = 1681.974450955533;
        const Q = 0.7071752369554196;
        const K = Math.tan((Math.PI * f0) / fs);
        const Vh = Math.pow(10, db / 20);
        const Vb = Math.pow(Vh, 0.4996667741545416);
        const a0 = 1 + K / Q + K * K;
        this.s1b0 = (Vh + (Vb * K) / Q + K * K) / a0;
        this.s1b1 = (2 * (K * K - Vh)) / a0;
        this.s1b2 = (Vh - (Vb * K) / Q + K * K) / a0;
        this.s1a1 = (2 * (K * K - 1)) / a0;
        this.s1a2 = (1 - K / Q + K * K) / a0;
      }
      // Stage 2: RLB High-pass (38.135 Hz, Q = 0.500327)
      {
        const f0 = 38.13547087602444;
        const Q = 0.5003270373238773;
        const K = Math.tan((Math.PI * f0) / fs);
        const a0 = 1 + K / Q + K * K;
        this.s2b0 = 1 / a0;
        this.s2b1 = -2 / a0;
        this.s2b2 = 1 / a0;
        this.s2a1 = (2 * (K * K - 1)) / a0;
        this.s2a2 = (1 - K / Q + K * K) / a0;
      }

      // Biquad DF2T filter states (zero allocations)
      this.s1z1L = 0; this.s1z2L = 0; this.s1z1R = 0; this.s1z2R = 0;
      this.s2z1L = 0; this.s2z2L = 0; this.s2z1R = 0; this.s2z2R = 0;

      // Metering & detector time constants
      this.rmsAlpha = 1 - Math.exp(-1 / (0.300 * fs));
      this.outRmsAlpha = 1 - Math.exp(-1 / (0.100 * fs));
      this.peakRelCoeff = Math.exp(-1 / (0.350 * fs));

      // Control block rate: update dB targets every 16 samples (~0.33ms @ 48kHz)
      // while ramping linear gain sample-by-sample (zero zipper noise, ultra-low CPU)
      this.ctrlInterval = 16;
      this.ctrlCount = 0;
      this.ctrlDtS = this.ctrlInterval / fs;

      // AGC state & ballistics
      this.inputEnergy = 0;
      this.inputRmsDb = -140;
      this.peakEnv = 0;
      this.inputPeakDb = -140;
      this.outEnergy = 0;
      this.outPeakHold = 0;

      this.agcGainDb = 0;
      this.agcLin = 1.0;
      this.agcTargetLin = 1.0;
      this.agcSmoothCoeff = 1 - Math.exp(-1 / (0.008 * fs));
      this.agcAttackAlpha = 1 - Math.exp(-this.ctrlDtS / 0.140);
      this.agcReleaseAlpha = 1 - Math.exp(-this.ctrlDtS / 0.750);
      this.agcLockAttackAlpha = 1 - Math.exp(-this.ctrlDtS / 0.050);
      this.agcLockReleaseAlpha = 1 - Math.exp(-this.ctrlDtS / 0.260);
      this.agcRelaxAlpha = 1 - Math.exp(-this.ctrlDtS / 4.0);
      this.lockInSamples = Math.round(0.700 * fs);
      this.silenceDelaySamples = Math.round(4.0 * fs);
      this.activeSamples = 0;
      this.silenceSamples = 0;

      // Soft-knee feed-forward compressor state (RMS-linked, zero hidden makeup gain)
      this.compPwr = 0;
      this.compGrDb = 0;
      this.compLin = 1.0;
      this.compTargetLin = 1.0;
      this.compSmoothCoeff = 1 - Math.exp(-1 / (0.002 * fs));
      this.compThreshDb = -10.0;
      this.compKneeDb = 12.0;
      this.compHalfKneeDb = 6.0;
      this.compSlope = 1 / 2.8 - 1;
      this.compAttackCoeff = Math.exp(-1 / (0.012 * fs));
      this.compReleaseCoeff = Math.exp(-1 / (0.180 * fs));

      // True 5 ms lookahead peak limiter with O(1) monotonic min-deque
      const lookaheadSamples = Math.max(16, Math.round(0.005 * fs));
      this.L = lookaheadSamples;
      this.delayL = new Float32Array(lookaheadSamples);
      this.delayR = new Float32Array(lookaheadSamples);
      this.writeIdx = 0;
      this.prevCL = 0;
      this.prevCR = 0;
      this.sampleCounter = 0;

      let dequeSize = 1;
      while (dequeSize < lookaheadSamples + 2) dequeSize <<= 1;
      this.dequeMask = dequeSize - 1;
      this.dequeIdx = new Float64Array(dequeSize);
      this.dequeVal = new Float32Array(dequeSize);
      this.dequeHead = 0;
      this.dequeTail = 0;

      this.limAttackCoeff = 1 - Math.exp(-6.0 / lookaheadSamples);
      this.limFastRelCoeff = 1 - Math.exp(-1 / (0.045 * fs));
      this.limSlowRelCoeff = 1 - Math.exp(-1 / (0.200 * fs));
      this.limFast = 1.0;
      this.limSlow = 1.0;
      this.limGain = 1.0;
      this.limGrDb = 0;

      // Smooth bypass crossfade (~20ms transition, zero clicks or comb filtering)
      this.bypassMix = 1.0;
      this.targetBypassMix = 1.0;
      this.bypassCoeff = 1 - Math.exp(-1 / (0.006 * fs));
      this.inFastBypass = false;

      // Config state
      this.enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : true;
      this.leveling = opts.leveling !== undefined ? Boolean(opts.leveling) : true;
      this.limiterEnabled = opts.limiterEnabled !== undefined
        ? Boolean(opts.limiterEnabled)
        : (opts.limiterMode === 'off' ? false : DEFAULT_LIMITER_ENABLED);
      this.limiterMode = normalizeMode(opts.limiterMode, 'balanced');
      this.ceilingDb = normalizeCeiling(opts.limiterCeiling, DEFAULT_CEILING_DB);
      if (opts.boostEnabled !== undefined) {
        this.boostEnabled = Boolean(opts.boostEnabled);
      } else if (opts.lowBoost !== undefined && Number(opts.lowBoost) <= 0) {
        this.boostEnabled = false;
      } else {
        this.boostEnabled = DEFAULT_BOOST_ENABLED;
      }
      this.boostFloorDb = opts.boostFloor !== undefined
        ? normalizeBoostFloor(opts.boostFloor, DEFAULT_BOOST_FLOOR_DB)
        : (opts.lowBoost !== undefined ? migrateLegacyBoostFloor(opts.lowBoost) : DEFAULT_BOOST_FLOOR_DB);
      this.effBoostTargetDb = this.boostFloorDb;
      this.ceilingLin = dbToLin(this.ceilingDb);
      this.gateFloorDb = -48.0;
      this.gateFullDb = -40.0;
      this.metering = Boolean(opts.metering);

      // Telemetry cadence (~40ms)
      this.meterInterval = Math.max(128, Math.round(fs * 0.040));
      this.meterCount = 0;
      this.hasSignal = false;

      this._applyPreset();
      this.bypassMix = this.targetBypassMix;

      if (this.port) {
        this.port.onmessage = (e) => this._handleMessage(e && e.data);
      }
    }

    _applyPreset() {
      const limOn = this.limiterEnabled;
      const mode = this.limiterMode;
      const ceil = this.ceilingDb;
      this.ceilingLin = dbToLin(ceil);

      this.effBoostTargetDb = limOn
        ? Math.min(this.boostFloorDb, ceil - MIN_WINDOW_GAP_DB)
        : this.boostFloorDb;
      this.gateFloorDb = Math.min(-48.0, this.effBoostTargetDb - 10.0);
      this.gateFullDb = this.gateFloorDb + 8.0;

      const anyStageActive = this.enabled && this.leveling && (this.boostEnabled || limOn);
      this.targetBypassMix = anyStageActive ? 1.0 : 0.0;

      if (!limOn) {
        this.compSlope = 0;
        this.limSlowRelCoeff = 1 - Math.exp(-1 / (0.200 * this.fs));
        return;
      }

      const p = COMP_PRESETS[mode] || COMP_PRESETS.balanced;
      this.compThreshDb = clamp(ceil + p.threshOffset, -48.0, -0.5);
      this.compKneeDb = p.knee;
      this.compHalfKneeDb = p.knee * 0.5;
      this.compSlope = (1 / p.ratio) - 1;
      this.compAttackCoeff = Math.exp(-1 / (p.attackS * this.fs));
      this.compReleaseCoeff = Math.exp(-1 / (p.releaseS * this.fs));
      this.limSlowRelCoeff = 1 - Math.exp(-1 / (p.limSlowRelS * this.fs));
    }

    _resetEnvelope() {
      this.inputEnergy = 0;
      this.inputRmsDb = -140;
      this.peakEnv = 0;
      this.inputPeakDb = -140;
      this.agcGainDb = 0;
      this.agcTargetLin = 1.0;
      this.activeSamples = 0;
      this.silenceSamples = 0;
      this.compPwr = 0;
      this.compGrDb = 0;
      this.compTargetLin = 1.0;
      this.limGrDb = 0;
      this.outEnergy = 0;
      this.outPeakHold = 0;
      this.s1z1L = 0; this.s1z2L = 0; this.s1z1R = 0; this.s1z2R = 0;
      this.s2z1L = 0; this.s2z2L = 0; this.s2z1R = 0; this.s2z2R = 0;
    }

    _handleMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'reset') {
        this._resetEnvelope();
        return;
      }
      if (msg.type === 'config') {
        if (msg.enabled !== undefined) this.enabled = Boolean(msg.enabled);
        if (msg.leveling !== undefined) this.leveling = Boolean(msg.leveling);
        if (msg.limiterEnabled !== undefined) {
          this.limiterEnabled = Boolean(msg.limiterEnabled);
        } else if (msg.limiterMode === 'off') {
          this.limiterEnabled = false;
        }
        if (msg.limiterMode !== undefined && msg.limiterMode !== 'off') {
          this.limiterMode = normalizeMode(msg.limiterMode, this.limiterMode);
        }
        if (msg.limiterCeiling !== undefined) this.ceilingDb = normalizeCeiling(msg.limiterCeiling, this.ceilingDb);
        if (msg.boostEnabled !== undefined) this.boostEnabled = Boolean(msg.boostEnabled);
        if (msg.boostFloor !== undefined) {
          this.boostFloorDb = normalizeBoostFloor(msg.boostFloor, this.boostFloorDb);
        } else if (msg.lowBoost !== undefined && msg.boostEnabled === undefined) {
          this.boostEnabled = Number(msg.lowBoost) > 0;
          this.boostFloorDb = migrateLegacyBoostFloor(msg.lowBoost);
        }
        if (msg.metering !== undefined) {
          this.metering = Boolean(msg.metering);
          if (this.metering) this.meterCount = 0;
        }
        this._applyPreset();
      }
    }

    _updateAgcControl() {
      const rmsDb = this.inputEnergy > 1e-12 ? 10 * Math.log10(this.inputEnergy) : -140;
      this.inputRmsDb = rmsDb;
      const pkDb = this.peakEnv > 1e-7 ? 20 * Math.log10(this.peakEnv) : -140;
      this.inputPeakDb = pkDb;

      if (!this.boostEnabled) {
        this.agcGainDb = 0;
        this.agcTargetLin = 1.0;
        return;
      }

      if (rmsDb < this.gateFloorDb) {
        this.silenceSamples += this.ctrlInterval;
        if (this.silenceSamples > this.silenceDelaySamples && this.agcGainDb > 0.05) {
          this.agcGainDb += (0 - this.agcGainDb) * this.agcRelaxAlpha;
          if (this.agcGainDb < 0.05) this.agcGainDb = 0;
          this.agcTargetLin = dbToLin(this.agcGainDb);
        }
        return;
      }

      this.silenceSamples = 0;
      const inLockIn = this.activeSamples < this.lockInSamples;
      this.activeSamples += this.ctrlInterval;

      // Upward-only quiet booster: lifts media below boostFloorDb up to the floor,
      // and leaves audio at or above boostFloorDb completely untouched (0.0 dB).
      let rawDesiredDb = 0;
      if (rmsDb < this.effBoostTargetDb) {
        rawDesiredDb = clamp(this.effBoostTargetDb - rmsDb, 0, MAX_BOOST_GAIN_DB);
        // Progressive noise-floor ramp prevents ambient silence from pumping
        if (rmsDb < this.gateFullDb) {
          const weight = (rmsDb - this.gateFloorDb) / (this.gateFullDb - this.gateFloorDb);
          rawDesiredDb *= weight;
        }
        // Peak-aware headroom guard:
        // Limiter ON allows high-crest speech to lift freely while lookahead catches peaks;
        // Limiter OFF caps boost near digital full-scale so boosting never clips.
        const peakHeadroomDb = this.limiterEnabled
          ? (this.ceilingDb + 14.0) - pkDb
          : (SAFETY_OFF_CEIL_DB + 3.0) - pkDb;
        const maxSafeBoost = peakHeadroomDb > 0 ? peakHeadroomDb : 0;
        if (rawDesiredDb > maxSafeBoost) rawDesiredDb = maxSafeBoost;
      }

      if (rawDesiredDb === 0 && this.agcGainDb < 0.08) {
        this.agcGainDb = 0;
        this.agcTargetLin = 1.0;
        return;
      }

      const deltaDb = rawDesiredDb - this.agcGainDb;
      if (rawDesiredDb > 0 && deltaDb > -DEADBAND_DB && deltaDb < DEADBAND_DB) return;

      const alpha = deltaDb < 0
        ? (inLockIn ? this.agcLockAttackAlpha : this.agcAttackAlpha)
        : (inLockIn ? this.agcLockReleaseAlpha : this.agcReleaseAlpha);

      this.agcGainDb = clamp(this.agcGainDb + deltaDb * alpha, 0, MAX_BOOST_GAIN_DB);
      if (rawDesiredDb === 0 && this.agcGainDb < 0.05) this.agcGainDb = 0;
      this.agcTargetLin = dbToLin(this.agcGainDb);
    }

    _updateCompControl() {
      if (!this.limiterEnabled || this.compSlope === 0) {
        this.compGrDb = 0;
        this.compTargetLin = 1.0;
        return;
      }
      const xDb = this.compPwr > 1e-12 ? 10 * Math.log10(this.compPwr) : -140;
      const ov = xDb - this.compThreshDb;
      let grDb = 0;
      if (ov <= -this.compHalfKneeDb) {
        grDb = 0;
      } else if (ov < this.compHalfKneeDb) {
        const d = ov + this.compHalfKneeDb;
        grDb = (this.compSlope * d * d) / (2 * this.compKneeDb);
      } else {
        grDb = this.compSlope * ov;
      }
      if (grDb > 0) grDb = 0;
      this.compGrDb = grDb;
      this.compTargetLin = grDb < -0.001 ? dbToLin(grDb) : 1.0;
    }

    process(inputs, outputs) {
      const output = outputs[0];
      if (!output || output.length === 0) return true;
      const outChL = output[0];
      const outChR = output[1] || outChL;
      const frames = outChL.length;

      const input = inputs[0];
      const hasInput = input && input.length > 0 && input[0] && input[0].length > 0;
      const inChL = hasInput ? input[0] : null;
      const inChR = hasInput ? (input[1] || input[0]) : null;
      this.hasSignal = Boolean(hasInput);

      // Zero-CPU pure passthrough when bypassed and popup meter is closed
      if (!this.metering && this.targetBypassMix === 0 && this.bypassMix < 0.0005) {
        this.bypassMix = 0;
        if (!this.inFastBypass) {
          this.inFastBypass = true;
          this.delayL.fill(0);
          this.delayR.fill(0);
        }
        if (!hasInput) {
          outChL.fill(0);
          if (outChR !== outChL) outChR.fill(0);
        } else if (outChR === outChL) {
          for (let i = 0; i < frames; i++) outChL[i] = 0.5 * (inChL[i] + inChR[i]);
        } else {
          outChL.set(inChL);
          outChR.set(inChR);
        }
        return true;
      }
      this.inFastBypass = false;

      // Hoist state into locals for tight V8 TurboFan optimization
      const s1b0 = this.s1b0, s1b1 = this.s1b1, s1b2 = this.s1b2, s1a1 = this.s1a1, s1a2 = this.s1a2;
      const s2b0 = this.s2b0, s2b1 = this.s2b1, s2b2 = this.s2b2, s2a1 = this.s2a1, s2a2 = this.s2a2;
      let s1z1L = this.s1z1L, s1z2L = this.s1z2L, s1z1R = this.s1z1R, s1z2R = this.s1z2R;
      let s2z1L = this.s2z1L, s2z2L = this.s2z2L, s2z1R = this.s2z1R, s2z2R = this.s2z2R;

      const rmsAlpha = this.rmsAlpha;
      const outRmsAlpha = this.outRmsAlpha;
      const peakRelCoeff = this.peakRelCoeff;
      let inputEnergy = this.inputEnergy;
      let peakEnv = this.peakEnv;
      let outEnergy = this.outEnergy;
      let outPeakHold = this.outPeakHold;

      const ctrlInterval = this.ctrlInterval;
      let ctrlCount = this.ctrlCount;
      let agcLin = this.agcLin;
      const agcSmoothCoeff = this.agcSmoothCoeff;

      let compPwr = this.compPwr;
      const compAttackCoeff = this.compAttackCoeff;
      const compReleaseCoeff = this.compReleaseCoeff;
      let compLin = this.compLin;
      const compSmoothCoeff = this.compSmoothCoeff;

      const L = this.L;
      const delayL = this.delayL;
      const delayR = this.delayR;
      let writeIdx = this.writeIdx;
      let prevCL = this.prevCL;
      let prevCR = this.prevCR;
      let sampleCounter = this.sampleCounter;

      const dequeMask = this.dequeMask;
      const dequeIdx = this.dequeIdx;
      const dequeVal = this.dequeVal;
      let dHead = this.dequeHead;
      let dTail = this.dequeTail;

      const limAttackCoeff = this.limAttackCoeff;
      const limFastRelCoeff = this.limFastRelCoeff;
      const limSlowRelCoeff = this.limSlowRelCoeff;
      let limFast = this.limFast;
      let limSlow = this.limSlow;
      let limGain = this.limGain;

      const limiterOff = !this.limiterEnabled;
      const ceil = limiterOff ? SAFETY_OFF_CEIL_LIN : this.ceilingLin;
      const isMonoOut = outChR === outChL;

      let bypassMix = this.bypassMix;
      const targetBypassMix = this.targetBypassMix;
      const bypassCoeff = this.bypassCoeff;
      const meterOn = this.metering;
      const meterInterval = this.meterInterval;
      let meterCount = this.meterCount;
      let worstLimGr = this.limGrDb;

      for (let i = 0; i < frames; i++) {
        const inL = inChL ? inChL[i] : 0;
        const inR = inChR ? inChR[i] : 0;

        // 1. Exact stereo ITU-R BS.1770-4 K-weighting sidechain (parallel only)
        const y1L = s1b0 * inL + s1z1L;
        s1z1L = s1b1 * inL - s1a1 * y1L + s1z2L;
        s1z2L = s1b2 * inL - s1a2 * y1L;
        const kL = s2b0 * y1L + s2z1L;
        s2z1L = s2b1 * y1L - s2a1 * kL + s2z2L;
        s2z2L = s2b2 * y1L - s2a2 * kL;

        const y1R = s1b0 * inR + s1z1R;
        s1z1R = s1b1 * inR - s1a1 * y1R + s1z2R;
        s1z2R = s1b2 * inR - s1a2 * y1R;
        const kR = s2b0 * y1R + s2z1R;
        s2z1R = s2b1 * y1R - s2a1 * kR + s2z2R;
        s2z2R = s2b2 * y1R - s2a2 * kR;

        const pwr = 0.5 * (kL * kL + kR * kR);
        inputEnergy += (pwr - inputEnergy) * rmsAlpha;

        const absInL = inL < 0 ? -inL : inL;
        const absInR = inR < 0 ? -inR : inR;
        const inPk = absInL > absInR ? absInL : absInR;
        peakEnv = inPk > peakEnv ? inPk : peakEnv * peakRelCoeff;

        // Smooth bypass crossfade (phase-coherent through same 5ms delay line)
        bypassMix += (targetBypassMix - bypassMix) * bypassCoeff;

        // 2. Sub-block AGC + compressor control update (~3000 Hz)
        if (ctrlCount === 0) {
          this.inputEnergy = inputEnergy;
          this.peakEnv = peakEnv;
          this.compPwr = compPwr;
          this._updateAgcControl();
          this._updateCompControl();
          ctrlCount = ctrlInterval;
        }
        ctrlCount--;

        // Smooth per-sample linear gain interpolation
        agcLin += (this.agcTargetLin - agcLin) * agcSmoothCoeff;
        compLin += (this.compTargetLin - compLin) * compSmoothCoeff;

        // Pre-limiter leveled stereo signal (with smooth bypass blend)
        const sL = inL * agcLin;
        const sR = inR * agcLin;

        // 3. Soft-knee compressor linked stereo RMS detector
        const pSL = sL * sL;
        const pSR = sR * sR;
        const detPwr = pSL > pSR ? pSL : pSR;
        const cCoeff = detPwr > compPwr ? compAttackCoeff : compReleaseCoeff;
        compPwr = detPwr + cCoeff * (compPwr - detPwr);

        const procGain = 1.0 + bypassMix * (agcLin * compLin - 1.0);
        const cL = inL * procGain;
        const cR = inR * procGain;

        // 4. True 5ms lookahead mastering peak limiter (O(1) monotonic min-deque)
        const dL = delayL[writeIdx];
        const dR = delayR[writeIdx];
        delayL[writeIdx] = cL;
        delayR[writeIdx] = cR;
        writeIdx++;
        if (writeIdx === L) writeIdx = 0;

        const absCL = cL < 0 ? -cL : cL;
        const absCR = cR < 0 ? -cR : cR;
        const p0 = absCL > absCR ? absCL : absCR;
        const mL = 0.5 * (cL + prevCL);
        const mR = 0.5 * (cR + prevCR);
        prevCL = cL;
        prevCR = cR;
        const absML = mL < 0 ? -mL : mL;
        const absMR = mR < 0 ? -mR : mR;
        const pMid = absML > absMR ? absML : absMR;
        const pk = p0 > pMid ? p0 : pMid;

        // Compute required gain:
        // - Limiter ON: enforce user ceilingDb cleanly
        // - Limiter OFF: completely transparent unless booster is actively lifting toward 0 dBFS
        const enforceLim = !limiterOff || agcLin > 1.001;
        const rawReq = (enforceLim && pk > ceil) ? ceil / pk : 1.0;
        const reqGain = bypassMix >= 0.999 ? rawReq : 1.0 + bypassMix * (rawReq - 1.0);

        const n = sampleCounter++;
        const expiry = n - L;
        while (dHead !== dTail && dequeIdx[dHead] <= expiry) {
          dHead = (dHead + 1) & dequeMask;
        }
        while (dHead !== dTail && dequeVal[(dTail - 1) & dequeMask] >= reqGain) {
          dTail = (dTail - 1) & dequeMask;
        }
        dequeIdx[dTail] = n;
        dequeVal[dTail] = reqGain;
        dTail = (dTail + 1) & dequeMask;

        const minReq = dequeVal[dHead];
        limFast += (minReq - limFast) * (minReq < limFast ? limAttackCoeff : limFastRelCoeff);
        limSlow += (minReq - limSlow) * (minReq < limSlow ? limAttackCoeff : limSlowRelCoeff);
        limGain = limFast < limSlow ? limFast : limSlow;

        // Exact final delayed-sample safety guard: mathematically ZERO samples > ceilingLin
        const absDL = dL < 0 ? -dL : dL;
        const absDR = dR < 0 ? -dR : dR;
        const delayedPk = absDL > absDR ? absDL : absDR;
        if (enforceLim && bypassMix > 0.001 && delayedPk * limGain > ceil) {
          const effCeil = bypassMix >= 0.999 ? ceil : ceil + (1 - bypassMix) * (delayedPk - ceil);
          if (delayedPk * limGain > effCeil && delayedPk > 1e-9) {
            const safe = effCeil / delayedPk;
            limGain = safe;
            if (safe < limFast) limFast = safe;
            if (safe < limSlow) limSlow = safe;
          }
        }

        const outL = dL * limGain;
        const outR = dR * limGain;

        if (isMonoOut) {
          outChL[i] = 0.5 * (outL + outR);
        } else {
          outChL[i] = outL;
          outChR[i] = outR;
        }

        // Output telemetry tracking (only runs peak/RMS math when popup meter is open)
        if (meterOn) {
          const outPwr = 0.5 * (outL * outL + outR * outR);
          outEnergy += (outPwr - outEnergy) * outRmsAlpha;
          const aOL = outL < 0 ? -outL : outL;
          const aOR = outR < 0 ? -outR : outR;
          const oPk = aOL > aOR ? aOL : aOR;
          if (oPk > outPeakHold) outPeakHold = oPk;
          const curGr = limGain < 0.9999 ? 20 * Math.log10(limGain) : 0;
          if (curGr < worstLimGr) worstLimGr = curGr;
          meterCount++;
          if (meterCount >= meterInterval) {
            meterCount = 0;
            const outRmsDb = outEnergy > 1e-12 ? 10 * Math.log10(outEnergy) : -140;
            const outPeakDb = outPeakHold > 1e-7 ? 20 * Math.log10(outPeakHold) : -140;
            const combinedGr = this.bypassMix < 0.01 || limiterOff
              ? 0
              : Math.min(0, this.compGrDb + worstLimGr);
            if (this.port) {
              this.port.postMessage({
                inputRmsDb: round1(this.inputRmsDb),
                outputRmsDb: round1(outRmsDb),
                outputPeakDb: round1(outPeakDb),
                agcGainDb: round1(this.bypassMix < 0.01 || !this.boostEnabled ? 0 : Math.max(0, this.agcGainDb)),
                limiterGrDb: round1(combinedGr),
                boostEnabled: this.boostEnabled,
                boostFloor: this.boostFloorDb,
                limiterEnabled: this.limiterEnabled,
                targetDb: round1(this.effBoostTargetDb),
              });
            }
            outPeakHold = 0;
            worstLimGr = 0;
          }
        }
      }

      // Guard denormals and save state back
      this.s1z1L = Math.abs(s1z1L) < 1e-15 ? 0 : s1z1L;
      this.s1z2L = Math.abs(s1z2L) < 1e-15 ? 0 : s1z2L;
      this.s1z1R = Math.abs(s1z1R) < 1e-15 ? 0 : s1z1R;
      this.s1z2R = Math.abs(s1z2R) < 1e-15 ? 0 : s1z2R;
      this.s2z1L = Math.abs(s2z1L) < 1e-15 ? 0 : s2z1L;
      this.s2z2L = Math.abs(s2z2L) < 1e-15 ? 0 : s2z2L;
      this.s2z1R = Math.abs(s2z1R) < 1e-15 ? 0 : s2z1R;
      this.s2z2R = Math.abs(s2z2R) < 1e-15 ? 0 : s2z2R;

      this.inputEnergy = inputEnergy < 1e-14 ? 0 : inputEnergy;
      this.peakEnv = peakEnv < 1e-10 ? 0 : peakEnv;
      this.outEnergy = outEnergy < 1e-14 ? 0 : outEnergy;
      this.outPeakHold = outPeakHold;
      this.ctrlCount = ctrlCount;
      this.agcLin = agcLin;
      this.compPwr = compPwr < 1e-14 ? 0 : compPwr;
      this.compLin = compLin;
      this.writeIdx = writeIdx;
      this.prevCL = prevCL;
      this.prevCR = prevCR;
      this.sampleCounter = sampleCounter;
      this.dequeHead = dHead;
      this.dequeTail = dTail;
      this.limFast = limFast;
      this.limSlow = limSlow;
      this.limGain = limGain;
      this.limGrDb = worstLimGr;
      this.bypassMix = bypassMix;
      this.meterCount = meterCount;

      return true;
    }
  }

  if (typeof registerProcessor === 'function') {
    registerProcessor('xvol-mastering-processor', XVolMasteringProcessor);
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { XVolMasteringProcessor };
  }
})();

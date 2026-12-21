(() => {
  'use strict';

  const STORAGE_KEY = 'xConsistentVolumeSettings';
  const EVT_SETTINGS = 'xvol:settings';
  const EVT_PREVIEW = 'xvol:preview';
  const EVT_READY = 'xvol:ready';
  const EVT_CHANGE = 'xvol:player-change';
  const EVT_METER_SUB = 'xvol:meter-sub';
  const EVT_METER = 'xvol:meter';
  const METER_PORT_NAME = 'xvol-meter';
  const WORKLET_URL = (() => {
    try {
      return chrome?.runtime?.getURL ? chrome.runtime.getURL('content/leveler-worklet.js') : '';
    } catch (_) {
      return '';
    }
  })();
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

  let current = { ...DEFAULTS };
  let storageLoaded = false;
  let saveTimer = null;
  let pendingPatch = null;
  let inFlightWrites = 0;
  let deferredStorageValue = undefined;

  function normalizeScale(val, legacyWidth) {
    let n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n) && legacyWidth !== null && legacyWidth !== undefined && legacyWidth !== '' && Number.isFinite(Number(legacyWidth))) {
      n = Math.round((Number(legacyWidth) / 600) * 100);
    }
    if (!Number.isFinite(n)) return DEFAULTS.feedScale;
    return Math.min(200, Math.max(100, Math.round(n)));
  }

  function normalizeLimiterMode(val) {
    const s = String(val || '').toLowerCase();
    return VALID_LIMITER_MODES.includes(s) ? s : DEFAULTS.limiterMode;
  }

  function normalizeLimiterCeiling(val) {
    const n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n)) return DEFAULTS.limiterCeiling;
    return Math.round(Math.min(-0.5, Math.max(-42, n)) * 2) / 2;
  }

  function normalizeBoostFloor(val) {
    const n = val !== null && val !== undefined && val !== '' ? Number(val) : NaN;
    if (!Number.isFinite(n)) return DEFAULTS.boostFloor;
    return Math.round(Math.min(-6, Math.max(-46, n)) * 2) / 2;
  }

  function migrateLegacyBoostFloor(lowBoost) {
    const n = Number(lowBoost);
    if (!Number.isFinite(n) || n <= 0) return DEFAULTS.boostFloor;
    const mapped = -22 + (Math.min(24, Math.max(0, n)) / 24) * 8;
    return Math.round(Math.min(-6, Math.max(-46, mapped)) * 2) / 2;
  }

  function normalize(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const vol = o.volume !== null && o.volume !== undefined && o.volume !== '' ? Number(o.volume) : NaN;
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
      volume: Number.isFinite(vol) ? Math.min(1, Math.max(0, Math.round(vol * 100) / 100)) : DEFAULTS.volume,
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
  }

  function settingsDiffer(a, b) {
    return (
      a.enabled !== b.enabled ||
      Math.abs(a.volume - b.volume) > 0.001 ||
      a.muted !== b.muted ||
      a.syncFromPlayer !== b.syncFromPlayer ||
      a.alwaysUnmuteNew !== b.alwaysUnmuteNew ||
      a.captionsOnMute !== b.captionsOnMute ||
      a.audioLeveling !== b.audioLeveling ||
      a.boostEnabled !== b.boostEnabled ||
      Math.abs(a.boostFloor - b.boostFloor) > 0.01 ||
      a.limiterEnabled !== b.limiterEnabled ||
      a.limiterMode !== b.limiterMode ||
      Math.abs(a.limiterCeiling - b.limiterCeiling) > 0.01 ||
      a.hideDuplicateControls !== b.hideDuplicateControls ||
      a.hideSidebar !== b.hideSidebar ||
      a.pauseOnBlur !== b.pauseOnBlur ||
      a.resumeOnReturn !== b.resumeOnReturn ||
      a.quality !== b.quality ||
      a.feedScale !== b.feedScale
    );
  }

  function applyExternalStorage(rawValue) {
    const next = normalize(rawValue);
    const changed = settingsDiffer(current, next);
    current = next;
    if (changed) pushToMain(true);
  }

  function pushToMain(fromPopup = false) {
    try {
      window.dispatchEvent(new CustomEvent(EVT_SETTINGS, {
        detail: JSON.stringify({ ...current, _fromPopup: fromPopup, _workletUrl: WORKLET_URL }),
      }));
    } catch (_) {}
  }

  function flushSave() {
    saveTimer = null;
    if (!pendingPatch || !chrome?.runtime?.id || !chrome?.storage?.local) return;
    if (!storageLoaded) return;
    const patch = pendingPatch;
    pendingPatch = null;
    const hadDeferred = deferredStorageValue !== undefined;
    const base = hadDeferred ? normalize(deferredStorageValue) : current;
    deferredStorageValue = undefined;
    const next = normalize({ ...base, ...patch });
    const pushDeferred = hadDeferred && settingsDiffer(current, next);
    current = next;
    if (pushDeferred) pushToMain(true);
    inFlightWrites++;
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: current }, () => {
        inFlightWrites = Math.max(0, inFlightWrites - 1);
        void chrome.runtime.lastError;
        if (inFlightWrites === 0 && saveTimer === null && deferredStorageValue !== undefined) {
          const val = deferredStorageValue;
          deferredStorageValue = undefined;
          applyExternalStorage(val);
        }
      });
    } catch (_) {
      inFlightWrites = Math.max(0, inFlightWrites - 1);
    }
  }

  window.addEventListener(EVT_CHANGE, (e) => {
    try {
      const patch = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!patch || typeof patch !== 'object') return;
      pendingPatch = { ...(pendingPatch || {}), ...patch };
      if (!storageLoaded) return;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(flushSave, 120);
    } catch (_) {}
  });

  window.addEventListener(EVT_READY, () => {
    if (!storageLoaded) return;
    pushToMain(false);
  });

  // Direct zero-storage-IPC live preview while dragging sliders in popup
  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'PREVIEW' && msg.patch) {
        try {
          window.dispatchEvent(new CustomEvent(EVT_PREVIEW, {
            detail: JSON.stringify(msg.patch),
          }));
        } catch (_) {}
      }
    });
  }

  // Zero-overhead live audio-level metering port (only active while popup is open)
  const meterPorts = new Set();

  function dispatchMeterSub(active) {
    try {
      window.dispatchEvent(new CustomEvent(EVT_METER_SUB, {
        detail: JSON.stringify({ active: Boolean(active) }),
      }));
    } catch (_) {}
  }

  window.addEventListener(EVT_METER, (e) => {
    if (meterPorts.size === 0) return;
    let payload = null;
    try {
      payload = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
    } catch (_) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    for (const port of Array.from(meterPorts)) {
      try {
        port.postMessage(payload);
      } catch (_) {
        meterPorts.delete(port);
      }
    }
    if (meterPorts.size === 0) dispatchMeterSub(false);
  });

  if (chrome?.runtime?.onConnect) {
    chrome.runtime.onConnect.addListener((port) => {
      if (!port || port.name !== METER_PORT_NAME) return;
      const wasEmpty = meterPorts.size === 0;
      meterPorts.add(port);
      if (wasEmpty) dispatchMeterSub(true);
      port.onDisconnect.addListener(() => {
        if (!meterPorts.delete(port)) return;
        if (meterPorts.size === 0) dispatchMeterSub(false);
      });
    });
  }

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
      if (!storageLoaded || saveTimer !== null || inFlightWrites > 0) {
        deferredStorageValue = changes[STORAGE_KEY].newValue;
        return;
      }
      applyExternalStorage(changes[STORAGE_KEY].newValue);
    });
  }

  if (chrome?.runtime?.id && chrome?.storage?.local) {
    try {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        if (chrome.runtime.lastError) return;
        const base = deferredStorageValue !== undefined
          ? normalize(deferredStorageValue)
          : normalize(res && res[STORAGE_KEY]);
        deferredStorageValue = undefined;
        current = base;
        storageLoaded = true;
        if (pendingPatch) {
          flushSave();
        }
        pushToMain(false);
      });
    } catch (_) {}
  }
})();

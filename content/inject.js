(() => {
  'use strict';

  if (window.__X_CONSISTENT_VOLUME_INSTALLED__) return;
  window.__X_CONSISTENT_VOLUME_INSTALLED__ = true;

  const EVT_SETTINGS = 'xvol:settings';
  const EVT_PREVIEW = 'xvol:preview';
  const EVT_READY = 'xvol:ready';
  const EVT_CHANGE = 'xvol:player-change';
  const EVT_METER_SUB = 'xvol:meter-sub';
  const EVT_METER = 'xvol:meter';
  const LEVELER_KEY = Symbol.for('xvol.audioLeveler');

  const VALID_QUALITIES = ['auto', 'best', '1080', '720', '480', '360'];
  const VALID_LIMITER_MODES = ['soft', 'balanced', 'broadcast'];
  const DEFAULTS = {
    enabled: true,
    volume: 0.7,
    muted: false,
    audioLeveling: true,
    boostEnabled: true,
    boostFloor: -18,
    limiterEnabled: true,
    limiterMode: 'balanced',
    limiterCeiling: -3,
    syncFromPlayer: true,
    alwaysUnmuteNew: true,
    captionsOnMute: true,
    hideDuplicateControls: true,
    hideSidebar: false,
    pauseOnBlur: true,
    resumeOnReturn: false,
    quality: 'auto',
    feedScale: 100,
  };

  const clampVol = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 100) / 100)) : DEFAULTS.volume;
  };

  const normalizeBoostFloor = (val) => {
    if (val === null || val === undefined || val === '') return DEFAULTS.boostFloor;
    const n = Number(val);
    if (!Number.isFinite(n)) return DEFAULTS.boostFloor;
    return Math.min(-6, Math.max(-46, Math.round(n * 2) / 2));
  };

  const migrateLegacyBoostFloor = (lowBoost) => {
    const n = Number(lowBoost);
    if (!Number.isFinite(n) || n <= 0) return DEFAULTS.boostFloor;
    const mapped = -22 + (Math.min(24, Math.max(0, n)) / 24) * 8;
    return Math.min(-6, Math.max(-46, Math.round(mapped * 2) / 2));
  };

  const normalizeLimiterMode = (m) => {
    const s = String(m || '').toLowerCase();
    return VALID_LIMITER_MODES.includes(s) ? s : DEFAULTS.limiterMode;
  };

  const normalizeLimiterCeiling = (val) => {
    if (val === null || val === undefined || val === '') return DEFAULTS.limiterCeiling;
    const n = Number(val);
    if (!Number.isFinite(n)) return DEFAULTS.limiterCeiling;
    const stepped = Math.round(n * 2) / 2;
    return Math.min(-0.5, Math.max(-42, stepped));
  };

  const normalizeQuality = (q) => {
    const s = String(q);
    if (s === 'highest') return 'best';
    return VALID_QUALITIES.includes(s) ? s : DEFAULTS.quality;
  };

  const normalizeScale = (val, legacyWidth) => {
    let n = Number(val);
    if (!Number.isFinite(n) && Number.isFinite(Number(legacyWidth))) {
      n = Math.round((Number(legacyWidth) / 600) * 100);
    }
    if (!Number.isFinite(n)) return DEFAULTS.feedScale;
    return Math.min(200, Math.max(100, Math.round(n)));
  };

  const volDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  const mutDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
  const origPlay = HTMLMediaElement.prototype.play;
  const origPause = HTMLMediaElement.prototype.pause;
  if (!volDesc || !mutDesc || !volDesc.set || !mutDesc.set) return;

  const origVolGet = volDesc.get;
  const origVolSet = volDesc.set;
  const origMutGet = mutDesc.get;
  const origMutSet = mutDesc.set;
  const trackModeDesc = typeof TextTrack !== 'undefined'
    ? Object.getOwnPropertyDescriptor(TextTrack.prototype, 'mode')
    : null;
  const origTrackModeGet = trackModeDesc && trackModeDesc.get ? trackModeDesc.get : null;
  const origTrackModeSet = trackModeDesc && trackModeDesc.set ? trackModeDesc.set : null;
  const origAddCue = typeof TextTrack !== 'undefined' && typeof TextTrack.prototype.addCue === 'function'
    ? TextTrack.prototype.addCue
    : null;

  let settings = { ...DEFAULTS };
  let autoplayUnlocked = false;
  let waitingForGesture = false;
  let internalDepth = 0;
  let internalCaptionDepth = 0;
  let internalCaptionClickDepth = 0;
  let weTurnedGlobalCcOn = false;
  let pendingGlobalCcOff = false;
  let lastGlobalCcClickAt = -1e9;
  let lastGlobalCcDesired = '';
  let activeHoverBox = null;
  let ccSyncSeq = 0;
  let ccProbeTimers = [];
  let popupOpen = false;
  let blurPauseTimer = null;
  let resumeTimers = [];
  let blurPausedAt = 0;
  const BLUR_PAUSE_GRACE_MS = 380;
  const POPUP_RECOVER_MAX_MS = 3500;
  const RESUME_RETRY_DELAYS = [60, 180, 400];

  const videoMeta = new WeakMap();
  const perVideoMuted = new WeakSet();
  const unityRawVideos = new WeakSet();
  const autoPausedVideos = new Set();
  const blurPausedForPopup = new Set();
  const ignoreNextPause = new WeakSet();
  const trackToVideo = new WeakMap();
  const textTrackHooked = new WeakSet();
  const autoCaptionedVideos = new WeakSet();
  const perVideoCaptionsOff = new WeakSet();
  const ccProbedVideos = new WeakSet();
  const gesture = { kind: null, video: null, time: 0, dragging: false };

  const getLeveler = () => window[LEVELER_KEY] || null;
  const isVideo = (el) => el instanceof HTMLVideoElement;
  const isGif = (v) => (v.currentSrc || v.src || '').includes('tweet_video');
  const isPausableVideo = (v) => isVideo(v) && !isGif(v) && document.pictureInPictureElement !== v;
  const isTopFrame = () => {
    try { return !window.top || window === window.top; } catch (_) { return false; }
  };
  const TOP_FRAME = isTopFrame();

  const safeHasFocus = () => {
    try {
      return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    } catch (_) {
      return true;
    }
  };

  const isTabInactive = () => Boolean(document.hidden || (!safeHasFocus() && !popupOpen));
  const shouldBlockPlay = () => Boolean(document.hidden || (!safeHasFocus() && !popupOpen && blurPauseTimer === null));

  const clearBlurPauseTimer = () => {
    if (blurPauseTimer !== null) {
      clearTimeout(blurPauseTimer);
      blurPauseTimer = null;
    }
  };

  const clearResumeTimers = () => {
    for (let i = 0; i < resumeTimers.length; i++) clearTimeout(resumeTimers[i]);
    resumeTimers = [];
  };

  const clearAutoPaused = () => {
    autoPausedVideos.clear();
  };

  const clearBlurPausedForPopup = () => {
    blurPausedForPopup.clear();
    blurPausedAt = 0;
  };

  const clearVideoPauseTracking = (v) => {
    ignoreNextPause.delete(v);
    autoPausedVideos.delete(v);
    blurPausedForPopup.delete(v);
    if (blurPausedForPopup.size === 0) blurPausedAt = 0;
  };

  const pauseVideo = (v, reason = 'hidden') => {
    if (!isPausableVideo(v) || v.paused || v.ended) return;
    ignoreNextPause.add(v);
    if (settings.resumeOnReturn) autoPausedVideos.add(v);
    if (reason === 'blur' && !document.hidden) {
      blurPausedForPopup.add(v);
      blurPausedAt = performance.now();
    }
    try {
      if (typeof origPause === 'function') origPause.call(v);
      else v.pause();
    } catch (_) {
      clearVideoPauseTracking(v);
    }
  };

  const resumeVideo = (v) => {
    if (!v || !v.isConnected || !isPausableVideo(v) || !v.paused || v.ended) return;
    clearVideoPauseTracking(v);
    applyToVideo(v, false);
    try {
      const p = origPlay.call(v);
      if (p && p.catch) {
        p.catch((err) => {
          if (err && err.name === 'NotAllowedError') {
            autoplayUnlocked = false;
            waitingForGesture = true;
            internalDepth++;
            try { origMutSet.call(v, true); } finally { internalDepth--; }
            syncLevelerForVideo(v, settings.volume, true);
            try {
              const p2 = origPlay.call(v);
              if (p2 && p2.catch) p2.catch(() => {});
            } catch (_) {}
          }
        });
      }
    } catch (_) {}
  };

  const resumeAutoPausedVideos = () => {
    if (!settings.enabled || !settings.pauseOnBlur || !settings.resumeOnReturn) {
      clearAutoPaused();
      clearResumeTimers();
      return false;
    }
    if (document.hidden || !safeHasFocus()) return false;
    if (autoPausedVideos.size === 0) {
      clearResumeTimers();
      return true;
    }
    const list = Array.from(autoPausedVideos);
    clearAutoPaused();
    clearBlurPausedForPopup();
    clearResumeTimers();
    for (let i = 0; i < list.length; i++) resumeVideo(list[i]);
    return true;
  };

  const scheduleResumeCheck = () => {
    clearResumeTimers();
    if (!settings.enabled || !settings.pauseOnBlur || !settings.resumeOnReturn || autoPausedVideos.size === 0) {
      return;
    }
    if (resumeAutoPausedVideos()) return;
    for (let i = 0; i < RESUME_RETRY_DELAYS.length; i++) {
      resumeTimers.push(setTimeout(() => {
        if (resumeAutoPausedVideos() || document.hidden || autoPausedVideos.size === 0) {
          clearResumeTimers();
        }
      }, RESUME_RETRY_DELAYS[i]));
    }
  };

  const resumeBlurPausedForPopup = () => {
    if (document.hidden || blurPausedForPopup.size === 0) return;
    if (performance.now() - blurPausedAt >= POPUP_RECOVER_MAX_MS) {
      clearBlurPausedForPopup();
      return;
    }
    const list = Array.from(blurPausedForPopup);
    clearBlurPausedForPopup();
    for (let i = 0; i < list.length; i++) resumeVideo(list[i]);
  };

  const pauseAllVideos = (reason = 'hidden') => {
    if (!settings.enabled || !settings.pauseOnBlur) return;
    if (reason === 'hidden' || reason === 'pagehide') clearBlurPausedForPopup();
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) pauseVideo(vids[i], reason);
  };

  const maybePauseIfInactive = (v) => {
    if (!settings.enabled || !settings.pauseOnBlur || !isPausableVideo(v) || !shouldBlockPlay()) {
      return false;
    }
    pauseVideo(v, document.hidden ? 'hidden' : 'blur');
    return true;
  };

  const scheduleBlurPause = () => {
    if (!settings.enabled || !settings.pauseOnBlur) return;
    clearBlurPauseTimer();
    clearResumeTimers();
    blurPauseTimer = setTimeout(() => {
      blurPauseTimer = null;
      if (settings.enabled && settings.pauseOnBlur && isTabInactive()) {
        pauseAllVideos(document.hidden ? 'hidden' : 'blur');
      }
    }, BLUR_PAUSE_GRACE_MS);
  };

  const getMeta = (v) => {
    let m = videoMeta.get(v);
    const now = performance.now();
    const s = v.currentSrc || v.src || '';
    if (!m) {
      m = { seen: now, src: s, srcAt: now, syncAt: 0, probed: false, virtualVol: undefined };
      videoMeta.set(v, m);
    } else if (s && m.src && s !== m.src) {
      m.src = s;
      m.srcAt = now;
      m.probed = false;
      perVideoMuted.delete(v);
      perVideoCaptionsOff.delete(v);
      autoCaptionedVideos.delete(v);
      ccProbedVideos.delete(v);
      clearVideoPauseTracking(v);
      const lvl = getLeveler();
      if (lvl && typeof lvl.onSourceChange === 'function') lvl.onSourceChange(v);
    } else if (s && !m.src) {
      m.src = s;
    }
    return m;
  };

  const isSettled = (v) => {
    const m = getMeta(v);
    const now = performance.now();
    return now - m.seen > 250 && now - m.srcAt > 250;
  };

  const hasActivation = () => {
    if (autoplayUnlocked) return true;
    if (navigator.userActivation && navigator.userActivation.hasBeenActive) {
      autoplayUnlocked = true;
      return true;
    }
    return false;
  };

  const syncUi = (v) => {
    const m = getMeta(v);
    const now = performance.now();
    if (now - m.syncAt < 500) return;
    m.syncAt = now;
    queueMicrotask(() => {
      if (v.isConnected) {
        try { v.dispatchEvent(new Event('volumechange')); } catch (_) {}
      }
    });
  };

  const notifyChange = (patch) => {
    try { window.dispatchEvent(new CustomEvent(EVT_CHANGE, { detail: JSON.stringify(patch) })); } catch (_) {}
  };

  // =========================================================================
  // Symmetric, O(1), Zero-:has() Layout Engine (Branch A: 2026 Grid, Branch B: rweb)
  // Expands ONLY the feed column symmetrically from both sides; never touches
  // =========================================================================
  // True Viewport-Centered, O(1), Zero-:has() Layout Engine (Branch A: 2026 Grid, Branch B: rweb)
  // Always centers the FEED column itself on the viewport (`feed_center === W / 2`
  // whenever space permits), expanding symmetrically from the center across
  // full sidebar, search-only sidebar, and hidden (no-search) sidebar states.
  // =========================================================================
  let taggedRoot = null;
  let taggedSide = null;
  let taggedFrame = null;
  let taggedOuter = null;
  let taggedInner = null;
  let taggedGNav = null;
  let taggedWrap = null;
  let taggedRwebNav = null;
  let taggedRwebMain = null;
  let taggedRwebRow = null;
  let tagRetryTimer = null;
  let tagAttempts = 0;
  let layoutObserver = null;
  let observedLayoutTarget = null;
  let layoutRetagTimer = null;
  let resizeTimer = null;
  let resizeHooked = false;
  let sideObserver = null;
  let observedSide = null;
  let sideRetagTimer = null;
  let routeRetagTimers = [];
  let routeHooksInstalled = false;
  let receivedSettings = false;
  let readyRetryTimers = [];
  let ctlStyleEl = null;
  let lastFeedWidthCss = '';
  let lastFeedScaleCss = '';
  let vwrapAttrObserver = null;
  let observedVWraps = new WeakSet();

  const VWRAP_CANDIDATE_SEL = 'video, [role="group"][style*="aspect-ratio"], [data-testid="videoComponent"], [data-testid="videoPlayer"]';

  const LAYOUT_ATTRS = [
    'data-xvol-g-frame', 'data-xvol-g-outer', 'data-xvol-g-inner', 'data-xvol-g-nav', 'data-xvol-g-main', 'data-xvol-g-aside',
    'data-xvol-rweb-nav', 'data-xvol-rweb-main', 'data-xvol-rweb-wrap', 'data-xvol-rweb-row', 'data-xvol-rweb-feed',
  ];

  const SEARCH_ATTRS = [
    'data-xvol-side-has-search', 'data-xvol-search-keep', 'data-xvol-search-box',
  ];

  const clearLayoutTags = () => {
    for (const a of LAYOUT_ATTRS) {
      const els = document.querySelectorAll(`[${a}]`);
      for (let i = 0; i < els.length; i++) els[i].removeAttribute(a);
    }
    taggedRoot = null;
    taggedSide = null;
    taggedFrame = null;
    taggedOuter = null;
    taggedInner = null;
    taggedGNav = null;
    taggedWrap = null;
    taggedRwebNav = null;
    taggedRwebMain = null;
    taggedRwebRow = null;
  };

  const syncViewportWidth = () => {
    const root = document.documentElement;
    if (!root) return;
    const w = root.clientWidth || window.innerWidth || 0;
    if (w > 0) root.style.setProperty('--xvol-vw', `${w}px`);
  };

  const onWindowResize = () => {
    if (resizeTimer) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      if (settings.enabled && (settings.feedScale > 100 || settings.hideSidebar)) {
        syncViewportWidth();
      }
    }, 16);
  };

  const syncResizeHook = (active) => {
    if (active && !resizeHooked) {
      resizeHooked = true;
      window.addEventListener('resize', onWindowResize, { passive: true });
    } else if (!active && resizeHooked) {
      resizeHooked = false;
      window.removeEventListener('resize', onWindowResize);
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
    }
  };

  const clearSearchTags = (scope = document) => {
    for (const a of SEARCH_ATTRS) {
      if (scope !== document && scope.hasAttribute && scope.hasAttribute(a)) {
        scope.removeAttribute(a);
      }
      const els = scope.querySelectorAll(`[${a}]`);
      for (let i = 0; i < els.length; i++) els[i].removeAttribute(a);
    }
  };

  const findSidebarEl = () => document.querySelector('[data-xvol-g-aside], [data-testid="sidebarColumn"]');

  const findSidebarSearchBox = (side) => {
    if (!side) return null;
    const form = side.querySelector('form[role="search"], [role="search"]');
    if (form) return form;
    const input = side.querySelector(
      '[data-testid="SearchBox_Search_Input"], input[type="search"], input[role="searchbox"], input[role="combobox"], input[aria-label*="Search" i], input[placeholder*="Search" i]'
    );
    if (!input) return null;
    const closestForm = input.closest('form, [role="search"]');
    if (closestForm && side.contains(closestForm)) return closestForm;
    const wrap = input.closest('[role="combobox"], [data-testid*="SearchBox"]');
    if (wrap && side.contains(wrap)) return wrap;
    return input.parentElement && side.contains(input.parentElement) ? input.parentElement : input;
  };

  const tagPathToSide = (el, side) => {
    for (let cur = el.parentElement; cur && cur !== side && cur !== document.body; cur = cur.parentElement) {
      cur.setAttribute('data-xvol-search-keep', '1');
    }
  };

  const isWithinSearchAncestors = (el, searchBox, side, maxUp = 3) => {
    let anc = searchBox.parentElement;
    for (let d = 0; d < maxUp && anc && anc !== side && anc !== document.body; d++) {
      if (anc.contains(el)) {
        // Avoid leaking unrelated listboxes inside Trends / Who to follow / Footer cards
        if (anc.querySelector('nav, [data-testid="trend"], [data-testid="UserCell"], [aria-label="Timeline: Trending now"]')) {
          return false;
        }
        return true;
      }
      anc = anc.parentElement;
    }
    return false;
  };

  const tagSidebarSearch = (side) => {
    if (!side) return false;
    clearSearchTags(side);

    const searchBox = findSidebarSearchBox(side);
    if (!searchBox) {
      side.setAttribute('data-xvol-side-has-search', '0');
      return false;
    }

    side.setAttribute('data-xvol-side-has-search', '1');
    searchBox.setAttribute('data-xvol-search-box', '1');
    tagPathToSide(searchBox, side);

    const popovers = side.querySelectorAll('[data-testid^="typeaheadDropdown"], [id^="typeaheadDropdown"], [role="listbox"]');
    for (let i = 0; i < popovers.length; i++) {
      const pop = popovers[i];
      if (searchBox.contains(pop)) continue;
      const isTypeahead =
        (pop.getAttribute('data-testid') || '').startsWith('typeaheadDropdown') ||
        (pop.id || '').startsWith('typeaheadDropdown');
      if (isTypeahead || isWithinSearchAncestors(pop, searchBox, side, 3)) {
        pop.setAttribute('data-xvol-search-box', '1');
        tagPathToSide(pop, side);
      }
    }
    return true;
  };

  const disconnectSidebarObserver = () => {
    if (sideObserver) {
      sideObserver.disconnect();
      sideObserver = null;
    }
    observedSide = null;
    if (sideRetagTimer) {
      clearTimeout(sideRetagTimer);
      sideRetagTimer = null;
    }
  };

  const scheduleSidebarRetag = () => {
    if (sideRetagTimer) return;
    sideRetagTimer = setTimeout(() => {
      sideRetagTimer = null;
      if (!(settings.enabled && settings.hideSidebar)) return;
      const side = findSidebarEl();
      if (!side) {
        if (document.documentElement) document.documentElement.setAttribute('data-xvol-has-side', '0');
        return;
      }
      const hasSearch = tagSidebarSearch(side);
      if (document.documentElement) {
        document.documentElement.setAttribute('data-xvol-has-side', hasSearch ? '1' : '0');
      }
    }, 16);
  };

  const syncSidebarObserver = (side) => {
    if (!(settings.enabled && settings.hideSidebar) || !side || typeof MutationObserver !== 'function') {
      disconnectSidebarObserver();
      return;
    }
    if (observedSide === side && sideObserver) return;
    disconnectSidebarObserver();
    observedSide = side;
    sideObserver = new MutationObserver(scheduleSidebarRetag);
    sideObserver.observe(side, { childList: true, subtree: true });
  };

  const cancelRouteRetags = () => {
    for (let i = 0; i < routeRetagTimers.length; i++) clearTimeout(routeRetagTimers[i]);
    routeRetagTimers = [];
  };

  const scheduleRouteRetag = () => {
    if (!(settings.enabled && (settings.hideSidebar || settings.feedScale > 100))) return;
    cancelRouteRetags();
    tagAttempts = 0;
    const delays = [40, 180, 480, 1200];
    for (let i = 0; i < delays.length; i++) {
      routeRetagTimers.push(setTimeout(() => {
        if (!(settings.enabled && (settings.hideSidebar || settings.feedScale > 100))) return;
        syncLayoutCss();
      }, delays[i]));
    }
  };

  const installRouteHooks = () => {
    if (routeHooksInstalled) return;
    routeHooksInstalled = true;
    try {
      const wrapHistory = (name) => {
        const orig = window.history && window.history[name];
        if (typeof orig !== 'function') return;
        window.history[name] = function historyPatched(...args) {
          const ret = orig.apply(this, args);
          scheduleRouteRetag();
          return ret;
        };
      };
      wrapHistory('pushState');
      wrapHistory('replaceState');
      window.addEventListener('popstate', scheduleRouteRetag);
    } catch (_) {}
  };

  const isLayoutIntact = () => {
    const root = document.documentElement;
    if (!root) return false;
    const hideSide = settings.enabled && settings.hideSidebar;
    const hideCtl = settings.enabled && settings.hideDuplicateControls;
    const widen = settings.enabled && settings.feedScale > 100;
    const center = widen || hideSide;

    if (center || hideCtl) {
      const st = ctlStyleEl && ctlStyleEl.isConnected ? ctlStyleEl : document.getElementById('xvol-ctl-style');
      ctlStyleEl = st || null;
      if (!st || !st.isConnected) return false;
    }
    if (center && (!root.hasAttribute('data-xvol-center') || !lastFeedWidthCss)) {
      return false;
    }
    if (widen && (!root.hasAttribute('data-xvol-feed-w') || !lastFeedScaleCss)) return false;
    if (hideSide && !root.hasAttribute('data-xvol-hide-side')) return false;
    if (hideCtl && !root.hasAttribute('data-xvol-hide-ctl')) return false;

    if (!center) return true;
    if (!taggedRoot || !taggedRoot.isConnected) return false;

    if (taggedFrame) {
      if (!taggedFrame.isConnected || !taggedFrame.hasAttribute('data-xvol-g-frame')) return false;
      if (!taggedRoot.hasAttribute('data-xvol-g-main')) return false;
      if (taggedOuter && (!taggedOuter.isConnected || !taggedOuter.hasAttribute('data-xvol-g-outer'))) return false;
      if (taggedInner && taggedInner !== taggedOuter && (!taggedInner.isConnected || !taggedInner.hasAttribute('data-xvol-g-inner'))) {
        return false;
      }
      if (taggedGNav && (!taggedGNav.isConnected || !taggedGNav.hasAttribute('data-xvol-g-nav'))) return false;
      if (taggedSide && (!taggedSide.isConnected || !taggedSide.hasAttribute('data-xvol-g-aside'))) return false;
      if (!taggedSide && taggedInner && taggedInner.children && taggedInner.children.length > 1) return false;
      if (hideSide && taggedSide && !taggedSide.hasAttribute('data-xvol-side-has-search')) return false;
      return true;
    }

    if (!taggedRoot.hasAttribute('data-xvol-rweb-feed')) return false;
    if (taggedRwebMain && (!taggedRwebMain.isConnected || !taggedRwebMain.hasAttribute('data-xvol-rweb-main'))) return false;
    if (taggedRwebNav && (!taggedRwebNav.isConnected || !taggedRwebNav.hasAttribute('data-xvol-rweb-nav'))) return false;
    if (taggedWrap && (!taggedWrap.isConnected || !taggedWrap.hasAttribute('data-xvol-rweb-wrap'))) return false;
    if (taggedRwebRow && (!taggedRwebRow.isConnected || !taggedRwebRow.hasAttribute('data-xvol-rweb-row'))) return false;
    if (taggedSide && !taggedSide.isConnected) return false;
    if (!taggedSide && taggedWrap && taggedWrap.children && taggedWrap.children.length > 1) return false;
    if (hideSide && taggedSide && !taggedSide.hasAttribute('data-xvol-side-has-search')) return false;
    return true;
  };

  const disconnectLayoutObserver = () => {
    if (layoutObserver) {
      layoutObserver.disconnect();
      layoutObserver = null;
    }
    observedLayoutTarget = null;
    if (layoutRetagTimer) {
      clearTimeout(layoutRetagTimer);
      layoutRetagTimer = null;
    }
  };

  const scheduleLayoutHeal = () => {
    if (layoutRetagTimer) return;
    layoutRetagTimer = setTimeout(() => {
      layoutRetagTimer = null;
      if (!(settings.enabled && (settings.feedScale > 100 || settings.hideSidebar))) return;
      if (!isLayoutIntact()) {
        tagAttempts = 0;
        syncLayoutCss();
      }
    }, 50);
  };

  const syncLayoutObserver = () => {
    const active = settings.enabled && (settings.feedScale > 100 || settings.hideSidebar);
    if (!active || typeof MutationObserver !== 'function') {
      disconnectLayoutObserver();
      return;
    }
    const target = document.getElementById('react-root') || document.body;
    if (!target) return;
    if (observedLayoutTarget === target && layoutObserver) return;
    disconnectLayoutObserver();
    observedLayoutTarget = target;
    layoutObserver = new MutationObserver((mutations) => {
      if (settings.enabled && settings.feedScale > 100) {
        processVerticalVideoMutations(mutations);
      }
      if (layoutRetagTimer) return;
      if (
        taggedRoot && taggedRoot.isConnected &&
        (!taggedSide || taggedSide.isConnected) &&
        ctlStyleEl && ctlStyleEl.isConnected &&
        (!settings.hideSidebar || !taggedSide || taggedSide.hasAttribute('data-xvol-side-has-search'))
      ) {
        return;
      }
      if (!isLayoutIntact()) scheduleLayoutHeal();
    });
    layoutObserver.observe(target, { childList: true, subtree: true });
  };

  const findTailwindAppLayout = () => {
    // Legacy 2026 Tailwind 2-layer grid (`group/app-frame`)
    const legacyFrame = document.querySelector('[class~="group/app-frame"]');
    if (legacyFrame) {
      const main = legacyFrame.querySelector('main');
      if (!main) return null;
      const innerGrid = main.parentElement;
      const outerGrid = legacyFrame.querySelector(':scope > .grid');
      const aside = innerGrid ? innerGrid.querySelector(':scope > aside') : null;
      return { appFrame: legacyFrame, outerGrid, innerGrid, main, aside };
    }

    // Current X.com Tailwind v4 / XDS 2-layer grid (no `group/app-frame`, no `data-testid`)
    const main = document.querySelector('main');
    if (!main || main.querySelector('[data-testid="primaryColumn"]')) return null;
    const innerGrid = main.parentElement;
    if (!innerGrid || innerGrid === document.body || !innerGrid.classList.contains('grid')) return null;
    const outerGrid = innerGrid.parentElement;
    if (!outerGrid || outerGrid === document.body || !outerGrid.classList.contains('grid')) return null;
    const appFrame = outerGrid.parentElement;
    if (!appFrame || appFrame === document.body || appFrame === document.documentElement) return null;
    const aside = innerGrid.querySelector(':scope > aside');
    return { appFrame, outerGrid, innerGrid, main, aside };
  };

  const tagLiveLayout = () => {
    // Branch A: X.com 2026 Tailwind 2-layer grid (XDS or `group/app-frame`)
    const twLayout = findTailwindAppLayout();
    if (twLayout) {
      const { appFrame, outerGrid, innerGrid, main, aside } = twLayout;
      let gNav = null;
      if (outerGrid && outerGrid.children) {
        for (let i = 0; i < outerGrid.children.length; i++) {
          const ch = outerGrid.children[i];
          if (ch !== innerGrid && ch !== main) {
            gNav = ch;
            break;
          }
        }
      }

      if (
        taggedFrame === appFrame &&
        taggedRoot === main &&
        taggedOuter === outerGrid &&
        taggedInner === innerGrid &&
        taggedGNav === gNav &&
        taggedSide === aside &&
        appFrame.isConnected &&
        main.isConnected &&
        appFrame.hasAttribute('data-xvol-g-frame') &&
        main.hasAttribute('data-xvol-g-main') &&
        (!outerGrid || (outerGrid.isConnected && outerGrid.hasAttribute('data-xvol-g-outer'))) &&
        (!innerGrid || innerGrid === outerGrid || (innerGrid.isConnected && innerGrid.hasAttribute('data-xvol-g-inner'))) &&
        (!gNav || (gNav.isConnected && gNav.hasAttribute('data-xvol-g-nav'))) &&
        (!aside || (aside.isConnected && aside.hasAttribute('data-xvol-g-aside')))
      ) {
        return true;
      }

      clearLayoutTags();
      taggedFrame = appFrame;
      taggedOuter = outerGrid;
      taggedInner = innerGrid;
      taggedGNav = gNav;
      taggedRoot = main;
      taggedSide = aside;
      appFrame.setAttribute('data-xvol-g-frame', '1');
      if (outerGrid) outerGrid.setAttribute('data-xvol-g-outer', '1');
      if (innerGrid && innerGrid !== outerGrid) innerGrid.setAttribute('data-xvol-g-inner', '1');
      if (gNav) gNav.setAttribute('data-xvol-g-nav', '1');
      main.setAttribute('data-xvol-g-main', '1');
      if (aside) aside.setAttribute('data-xvol-g-aside', '1');
      return true;
    }

    // Branch B: Legacy rweb (`header[role="banner"]` + `main[role="main"]` + `primaryColumn`)
    // Sizes `header` to L = max(navW, min((W-F)/2, W-F-sideSpace)) so `primaryColumn` is dead center!
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    if (!primary) return false;
    const main = primary.closest('main');
    if (!main) return false;
    const side = document.querySelector('[data-testid="sidebarColumn"]');
    const rwebNav = main.parentElement
      ? (main.parentElement.querySelector(':scope > header[role="banner"]') ||
         (main.previousElementSibling && main.previousElementSibling.tagName === 'HEADER' ? main.previousElementSibling : null))
      : null;
    const directWrap = primary.parentElement && primary.parentElement !== main && primary.parentElement !== document.body
      ? primary.parentElement
      : null;
    const rwebRow = directWrap && (!side || directWrap.contains(side)) ? directWrap : null;

    let wrapsIntact = true;
    for (let el = primary.parentElement; el && el !== main && el !== document.body; el = el.parentElement) {
      if (!el.hasAttribute('data-xvol-rweb-wrap')) {
        wrapsIntact = false;
        break;
      }
    }

    if (
      taggedRoot === primary &&
      taggedSide === side &&
      taggedWrap === directWrap &&
      taggedRwebRow === rwebRow &&
      taggedRwebNav === rwebNav &&
      taggedRwebMain === main &&
      taggedFrame === null &&
      primary.isConnected &&
      primary.hasAttribute('data-xvol-rweb-feed') &&
      main.hasAttribute('data-xvol-rweb-main') &&
      (!rwebNav || (rwebNav.isConnected && rwebNav.hasAttribute('data-xvol-rweb-nav'))) &&
      (!rwebRow || (rwebRow.isConnected && rwebRow.hasAttribute('data-xvol-rweb-row'))) &&
      wrapsIntact &&
      (!side || side.isConnected)
    ) {
      return true;
    }

    clearLayoutTags();
    taggedRoot = primary;
    taggedSide = side;
    taggedWrap = directWrap;
    taggedRwebRow = rwebRow;
    taggedRwebNav = rwebNav;
    taggedRwebMain = main;
    if (rwebNav) rwebNav.setAttribute('data-xvol-rweb-nav', '1');
    main.setAttribute('data-xvol-rweb-main', '1');
    primary.setAttribute('data-xvol-rweb-feed', '1');
    if (rwebRow) rwebRow.setAttribute('data-xvol-rweb-row', '1');
    for (let el = primary.parentElement; el && el !== main && el !== document.body; el = el.parentElement) {
      el.setAttribute('data-xvol-rweb-wrap', '1');
    }
    return true;
  };

  const scheduleTagRetry = () => {
    if (tagRetryTimer || tagAttempts >= 8) return;
    const delays = [100, 250, 500, 900, 1400, 2000, 3000, 4000];
    const delay = delays[tagAttempts++] || 2000;
    tagRetryTimer = setTimeout(() => {
      tagRetryTimer = null;
      if (tagLiveLayout()) {
        tagAttempts = 0;
        syncLayoutCss();
      } else {
        scheduleTagRetry();
      }
    }, delay);
  };

  const parseAspectRatio = (raw) => {
    if (!raw || typeof raw !== 'string') return 0;
    const cleaned = raw.replace(/\bauto\b/gi, '').trim();
    if (!cleaned) return 0;
    const slash = cleaned.indexOf('/');
    if (slash !== -1) {
      const w = parseFloat(cleaned.slice(0, slash));
      const h = parseFloat(cleaned.slice(slash + 1));
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
      return 0;
    }
    const single = parseFloat(cleaned);
    return Number.isFinite(single) && single > 0 ? single : 0;
  };

  const untagVerticalWrap = (el) => {
    if (!el || el.nodeType !== 1) return;
    if (el.hasAttribute('data-xvol-vwrap')) el.removeAttribute('data-xvol-vwrap');
    if (el.style && el.style.getPropertyValue('--xvol-v-ar')) {
      el.style.removeProperty('--xvol-v-ar');
    }
  };

  const clearVerticalVideoTags = () => {
    if (vwrapAttrObserver) {
      vwrapAttrObserver.disconnect();
      vwrapAttrObserver = null;
    }
    observedVWraps = new WeakSet();
    const els = document.querySelectorAll('[data-xvol-vwrap]');
    for (let i = 0; i < els.length; i++) untagVerticalWrap(els[i]);
  };

  const isMultiColumnOrCarouselParent = (el) => {
    const p = el && el.parentElement;
    if (!p) return false;
    if (el.closest('.snap-x, .overflow-x-auto, [class*="group/slides"]')) return true;
    const selfCls = typeof el.className === 'string' ? el.className : '';
    if (/\bsnap-center\b/.test(selfCls)) return true;
    if (p.children && p.children.length > 1) {
      const cls = typeof p.className === 'string' ? p.className : '';
      if (/\bgrid-cols-[2-9]\b|\bflex-row\b/.test(cls)) return true;
    }
    return false;
  };

  const ensureVWrapAttrObserver = () => {
    if (vwrapAttrObserver || typeof MutationObserver !== 'function') return vwrapAttrObserver;
    vwrapAttrObserver = new MutationObserver((mutations) => {
      if (!TOP_FRAME || !settings.enabled || settings.feedScale <= 100) return;
      for (let i = 0; i < mutations.length; i++) {
        const target = mutations[i].target;
        if (target && target.nodeType === 1 && target.hasAttribute('data-xvol-vwrap')) {
          revalidateVerticalWrap(target);
        }
      }
    });
    return vwrapAttrObserver;
  };

  const applyVerticalWrap = (el, mode, ar) => {
    const arStr = String(Math.round(ar * 1000000) / 1000000);
    if (el.getAttribute('data-xvol-vwrap') !== mode) {
      el.setAttribute('data-xvol-vwrap', mode);
    }
    if (el.style.getPropertyValue('--xvol-v-ar') !== arStr) {
      el.style.setProperty('--xvol-v-ar', arStr);
    }
    const obs = ensureVWrapAttrObserver();
    if (obs && !observedVWraps.has(el)) {
      observedVWraps.add(el);
      obs.observe(el, { attributes: true, attributeFilter: ['style'] });
    }
  };

  const revalidateVerticalWrap = (wrap) => {
    if (!wrap || !wrap.isConnected) return;
    const mode = wrap.getAttribute('data-xvol-vwrap');
    if (!mode) return;
    if (!wrap.closest('main article') || wrap.closest('[role="dialog"], [aria-modal="true"], [data-theater-mode], [data-has-theater-mode]')) {
      untagVerticalWrap(wrap);
      return;
    }
    if (mode === '1') {
      const ar = parseAspectRatio(wrap.style.aspectRatio);
      if (!wrap.style.maxWidth || !(ar > 0.15 && ar <= 1.02) || isMultiColumnOrCarouselParent(wrap)) {
        untagVerticalWrap(wrap);
        return;
      }
      applyVerticalWrap(wrap, '1', ar);
      return;
    }
    if (mode === 'ar') {
      const ar = parseAspectRatio(wrap.style.aspectRatio);
      if (!(ar > 0.15 && ar < 0.98) || isMultiColumnOrCarouselParent(wrap)) {
        untagVerticalWrap(wrap);
        return;
      }
      applyVerticalWrap(wrap, 'ar', ar);
      return;
    }
    const vid = wrap.querySelector('video');
    if (vid) syncVerticalVideoFromCandidate(vid);
    else untagVerticalWrap(wrap);
  };

  const clearStaleVWrapsInChain = (startEl, article, keepEl) => {
    for (let cur = startEl; cur && cur !== article && cur !== document.body; cur = cur.parentElement) {
      if (cur !== keepEl && cur.hasAttribute('data-xvol-vwrap')) {
        untagVerticalWrap(cur);
      }
    }
  };

  const getRwebVideoAspectRatio = (cand, videoEl, article) => {
    if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      return videoEl.videoWidth / videoEl.videoHeight;
    }
    const comp = cand.closest('[data-testid="videoComponent"], [data-testid="videoPlayer"]');
    const scope = comp && comp.parentElement && comp.parentElement !== article ? comp.parentElement : comp;
    if (!scope) return 0;
    const spacers = scope.querySelectorAll('[style*="padding-bottom"]');
    for (let i = 0; i < spacers.length; i++) {
      const pb = spacers[i].style && spacers[i].style.paddingBottom;
      if (pb && pb.endsWith('%')) {
        const pct = parseFloat(pb);
        if (Number.isFinite(pct) && pct > 10) return 100 / pct;
      }
    }
    return 0;
  };

  const syncVerticalVideoFromCandidate = (cand) => {
    if (!TOP_FRAME || !settings.enabled || settings.feedScale <= 100) return;
    if (!cand || cand.nodeType !== 1 || !cand.isConnected) return;
    const article = cand.closest('main article');
    if (!article) return;
    if (cand.closest('[role="dialog"], [aria-modal="true"], [data-theater-mode], [data-has-theater-mode]')) return;

    const isVideoEl = cand.tagName === 'VIDEO';
    const isGroupEl = !isVideoEl && cand.getAttribute('role') === 'group';
    if (isGroupEl) {
      const hasPlayer = Boolean(
        cand.querySelector('video, [class*="aspect-video"], [data-testid="videoPlayer"], [data-testid="videoComponent"]')
      );
      if (!hasPlayer) return;
    }

    // Branch A (2026 Tailwind UI): locate the aspect-ratio + max-width clamping wrapper
    let clampedWrap = null;
    let clampedAr = 0;
    let portraitWrap = null;
    let portraitAr = 0;
    let cur = cand;
    for (let d = 0; d < 6 && cur && cur !== article && cur !== document.body; d++, cur = cur.parentElement) {
      const rawAr = cur.style && cur.style.aspectRatio;
      if (!rawAr) continue;
      const ar = parseAspectRatio(rawAr);
      if (!(ar > 0.15)) continue;
      if (isMultiColumnOrCarouselParent(cur)) continue;
      if (cur.style.maxWidth && ar <= 1.02) {
        clampedWrap = cur;
        clampedAr = ar;
        break;
      }
      if (ar < 0.98) {
        portraitWrap = cur;
        portraitAr = ar;
      }
    }

    if (clampedWrap) {
      clearStaleVWrapsInChain(cand, article, clampedWrap);
      applyVerticalWrap(clampedWrap, '1', clampedAr);
      return;
    }
    if (portraitWrap) {
      clearStaleVWrapsInChain(cand, article, portraitWrap);
      applyVerticalWrap(portraitWrap, 'ar', portraitAr);
      return;
    }

    // Branch B (Legacy rweb fallback): single vertical video inside primaryColumn
    if (cand.closest('[data-testid="primaryColumn"]')) {
      const videoEl = isVideoEl ? cand : cand.querySelector('video');
      const comp = cand.closest('[data-testid="videoComponent"], [data-testid="videoPlayer"]');
      if (comp) {
        const ar = getRwebVideoAspectRatio(cand, videoEl, article);
        if (ar > 0.15 && ar <= 1.02) {
          let target = comp;
          for (let p = comp.parentElement, d = 0; d < 4 && p && p !== article && p !== document.body; d++, p = p.parentElement) {
            if (p.querySelector('[data-testid="tweetText"], [data-testid="User-Name"]')) break;
            if (p.querySelectorAll('[data-testid="videoComponent"], a[href*="/photo/"]').length > 1) {
              target = null;
              break;
            }
            if (p.style && (p.style.maxWidth || p.style.width)) {
              target = p;
            }
          }
          if (target && !isMultiColumnOrCarouselParent(target)) {
            clearStaleVWrapsInChain(cand, article, target);
            applyVerticalWrap(target, 'rweb', ar);
            return;
          }
        }
      }
    }

    clearStaleVWrapsInChain(cand, article, null);
  };

  const scanVerticalVideos = (rootNode) => {
    if (!TOP_FRAME || !settings.enabled || settings.feedScale <= 100) return;
    if (!rootNode) return;
    if (rootNode.nodeType === 1 && rootNode.matches && rootNode.matches(VWRAP_CANDIDATE_SEL)) {
      syncVerticalVideoFromCandidate(rootNode);
    }
    if (typeof rootNode.querySelectorAll !== 'function') return;
    const list = rootNode.querySelectorAll(VWRAP_CANDIDATE_SEL);
    for (let i = 0; i < list.length; i++) syncVerticalVideoFromCandidate(list[i]);
  };

  const processVerticalVideoMutations = (mutations) => {
    if (!TOP_FRAME || !mutations || !mutations.length) return;
    for (let i = 0; i < mutations.length; i++) {
      const added = mutations[i].addedNodes;
      if (!added || !added.length) continue;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (!node || node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO') {
          syncVerticalVideoFromCandidate(node);
          continue;
        }
        if (!node.firstElementChild) continue;
        if (node.closest && !node.closest('main') && !node.querySelector('main')) continue;
        scanVerticalVideos(node);
      }
    }
  };

  const syncLayoutCss = () => {
    if (!TOP_FRAME) return;
    const root = document.documentElement;
    if (!root) return;

    const hideCtl = settings.enabled && settings.hideDuplicateControls;
    const hideSide = settings.enabled && settings.hideSidebar;
    const scale = settings.enabled ? settings.feedScale : 100;
    const widen = scale > 100;
    const center = widen || hideSide;

    if (hideCtl) root.setAttribute('data-xvol-hide-ctl', '1');
    else root.removeAttribute('data-xvol-hide-ctl');

    if (hideSide) root.setAttribute('data-xvol-hide-side', '1');
    else root.removeAttribute('data-xvol-hide-side');

    if (center) {
      root.setAttribute('data-xvol-center', '1');
      const nextW = `${Math.round(6 * scale)}px`;
      if (lastFeedWidthCss !== nextW) {
        lastFeedWidthCss = nextW;
        root.style.setProperty('--xvol-feed-w', nextW); // 100%->600, 150%->900, 200%->1200
      }
      syncViewportWidth();
      syncResizeHook(true);
      installRouteHooks();
      syncLayoutObserver();
      if (!tagLiveLayout()) scheduleTagRetry();
    } else {
      root.removeAttribute('data-xvol-center');
      if (lastFeedWidthCss) {
        lastFeedWidthCss = '';
        root.style.removeProperty('--xvol-feed-w');
      }
      root.style.removeProperty('--xvol-vw');
      syncResizeHook(false);
      cancelRouteRetags();
      disconnectLayoutObserver();
      disconnectSidebarObserver();
      clearSearchTags(document);
      clearLayoutTags();
    }

    const liveSide = center ? findSidebarEl() : null;
    let sideHasSearch = false;
    if (hideSide) {
      if (liveSide) sideHasSearch = tagSidebarSearch(liveSide);
      syncSidebarObserver(liveSide);
    } else {
      disconnectSidebarObserver();
      clearSearchTags(document);
    }

    const hasSidebar = Boolean(liveSide && (!hideSide || sideHasSearch));
    root.setAttribute('data-xvol-has-side', hasSidebar ? '1' : '0');

    if (widen) {
      root.setAttribute('data-xvol-feed-w', '1');
      const nextScaleCss = String(scale / 100);
      if (lastFeedScaleCss !== nextScaleCss) {
        lastFeedScaleCss = nextScaleCss;
        root.style.setProperty('--xvol-feed-scale', nextScaleCss);
      }
    } else {
      root.removeAttribute('data-xvol-feed-w');
      if (lastFeedScaleCss) {
        lastFeedScaleCss = '';
        root.style.removeProperty('--xvol-feed-scale');
      }
      clearVerticalVideoTags();
    }

    let st = ctlStyleEl && ctlStyleEl.isConnected ? ctlStyleEl : document.getElementById('xvol-ctl-style');
    if (!st) {
      st = document.createElement('style');
      st.id = 'xvol-ctl-style';
      st.textContent =
        /* 1. Hide duplicate native browser video controls */
        'html[data-xvol-hide-ctl="1"] main video:not(:fullscreen)::-webkit-media-controls,' +
        'html[data-xvol-hide-ctl="1"] main video:not(:fullscreen)::-webkit-media-controls-enclosure' +
        '{display:none!important;opacity:0!important;pointer-events:none!important;}' +

        /* 2. Search-Only Right Sidebar */
        'html[data-xvol-hide-side="1"] [data-xvol-g-aside]:not([data-xvol-side-has-search="1"]),' +
        'html[data-xvol-hide-side="1"] [data-testid="sidebarColumn"]:not([data-xvol-side-has-search="1"])' +
        '{display:none!important;}' +
        'html[data-xvol-hide-side="1"] [data-xvol-side-has-search="1"] > :not([data-xvol-search-keep="1"]):not([data-xvol-search-box="1"]):not([data-testid^="typeaheadDropdown"]):not([id^="typeaheadDropdown"]),' +
        'html[data-xvol-hide-side="1"] [data-xvol-search-keep="1"] > :not([data-xvol-search-keep="1"]):not([data-xvol-search-box="1"]):not([data-testid^="typeaheadDropdown"]):not([id^="typeaheadDropdown"])' +
        '{display:none!important;}' +
        'html[data-xvol-hide-side="1"] [data-xvol-side-has-search="1"]' +
        '{background:transparent!important;border:0!important;box-shadow:none!important;' +
        'min-height:0!important;height:auto!important;max-height:none!important;padding-bottom:0!important;' +
        'overflow:visible!important;position:sticky!important;top:0!important;align-self:start!important;z-index:30!important;}' +
        'html[data-xvol-hide-side="1"] [data-xvol-search-keep="1"]' +
        '{background:transparent!important;border:0!important;box-shadow:none!important;' +
        'min-height:0!important;height:auto!important;max-height:none!important;padding-bottom:0!important;' +
        'margin-bottom:0!important;gap:0!important;overflow:visible!important;}' +
        'html[data-xvol-hide-side="1"] [data-xvol-side-has-search="1"] form[role="search"],' +
        'html[data-xvol-hide-side="1"] [data-xvol-side-has-search="1"] [data-xvol-search-box="1"]:not([data-testid^="typeaheadDropdown"]):not([id^="typeaheadDropdown"]):not([role="listbox"])' +
        '{width:100%!important;max-width:100%!important;min-width:0!important;box-sizing:border-box!important;}' +

        /* Shared true-viewport-centered layout tokens (uses clientWidth via --xvol-vw, avoiding 100vw scrollbar drift!) */
        'html[data-xvol-center="1"]' +
        '{--xvol-vw:100vw;--xvol-nav-w:275px;--xvol-side-w:350px;--xvol-side-space:380px;' +
        '--xvol-left-w:max(var(--xvol-nav-w),min(calc((var(--xvol-vw) - var(--xvol-feed-w)) / 2),calc(var(--xvol-vw) - var(--xvol-feed-w) - var(--xvol-side-space))));}' +
        '@media (max-width:1279.98px){html[data-xvol-center="1"]{--xvol-nav-w:88px;}}' +
        '@media (max-width:639.98px){html[data-xvol-center="1"]{--xvol-nav-w:0px;}}' +
        'html[data-xvol-center="1"][data-xvol-hide-side="1"][data-xvol-has-side="1"]' +
        '{--xvol-side-w:clamp(220px,calc((var(--xvol-vw) - var(--xvol-feed-w)) / 2 - 30px),350px);' +
        '--xvol-side-space:calc(var(--xvol-side-w) + 30px);}' +
        'html[data-xvol-center="1"][data-xvol-has-side="0"]' +
        '{--xvol-side-w:0px;--xvol-side-space:0px;}' +

        /* === Branch A: X.com 2026 Tailwind 2-layer grid (dead-center feed, nav hugs feed left edge) === */
        'html[data-xvol-center="1"] [data-xvol-g-frame]' +
        '{width:100%!important;max-width:100%!important;margin-inline:0!important;' +
        '--x-main-column-width:var(--xvol-feed-w)!important;--x-timeline-max-width:100%!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-outer]' +
        '{grid-template-columns:var(--xvol-left-w) minmax(0,1fr)!important;width:100%!important;max-width:100%!important;column-gap:0!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-nav]' +
        '{justify-self:end!important;margin-left:auto!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-inner]' +
        '{grid-template-columns:minmax(0,min(var(--xvol-feed-w),calc(100% - var(--xvol-side-space)))) var(--xvol-side-w)!important;' +
        'column-gap:30px!important;width:100%!important;max-width:none!important;padding-inline:0!important;justify-content:start!important;}' +
        'html[data-xvol-center="1"][data-xvol-has-side="0"] [data-xvol-g-inner]' +
        '{grid-template-columns:minmax(0,min(var(--xvol-feed-w),100%))!important;column-gap:0!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-main]' +
        '{--x-main-column-width:100%!important;--x-timeline-max-width:100%!important;width:100%!important;max-width:100%!important;min-width:0!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-main] [class*="--x-timeline-max-width"],' +
        'html[data-xvol-center="1"] [data-xvol-g-main] [class*="--x-main-column-width"]' +
        '{--x-timeline-max-width:100%!important;--x-main-column-width:100%!important;max-width:100%!important;width:100%!important;}' +
        'html[data-xvol-center="1"] [data-xvol-g-aside]' +
        '{width:var(--xvol-side-w)!important;max-width:var(--xvol-side-w)!important;min-width:0!important;}' +

        /* === Branch B: Legacy rweb (header track = L so primaryColumn is mathematically dead center!) === */
        'html[data-xvol-center="1"] [data-xvol-rweb-nav]' +
        '{flex:0 0 var(--xvol-left-w)!important;width:var(--xvol-left-w)!important;min-width:var(--xvol-nav-w)!important;' +
        'max-width:var(--xvol-left-w)!important;align-items:flex-end!important;}' +
        'html[data-xvol-center="1"] [data-xvol-rweb-main]' +
        '{flex:1 1 auto!important;width:auto!important;min-width:0!important;align-items:flex-start!important;}' +
        'html[data-xvol-center="1"] [data-xvol-rweb-wrap]' +
        '{width:100%!important;max-width:100%!important;min-width:0!important;margin-inline:0!important;justify-content:flex-start!important;}' +
        'html[data-xvol-center="1"] [data-xvol-rweb-row]' +
        '{column-gap:30px!important;justify-content:flex-start!important;}' +
        'html[data-xvol-center="1"][data-xvol-has-side="0"] [data-xvol-rweb-row]' +
        '{column-gap:0!important;}' +
        'html[data-xvol-center="1"] [data-xvol-rweb-feed]' +
        '{flex:0 1 min(var(--xvol-feed-w),calc(100% - var(--xvol-side-space)))!important;' +
        'width:min(var(--xvol-feed-w),calc(100% - var(--xvol-side-space)))!important;' +
        'max-width:var(--xvol-feed-w)!important;min-width:0!important;margin-inline:0!important;}' +
        'html[data-xvol-center="1"][data-xvol-has-side="0"] [data-xvol-rweb-feed]' +
        '{flex:0 1 min(var(--xvol-feed-w),100%)!important;width:min(var(--xvol-feed-w),100%)!important;}' +
        'html[data-xvol-center="1"] [data-xvol-rweb-feed] :is(.r-1ye8kvj,[style*="max-width: 600px"],[style*="max-width:600px"])' +
        '{max-width:100%!important;}' +
        'html[data-xvol-center="1"] [data-testid="sidebarColumn"]' +
        '{flex:0 0 var(--xvol-side-w)!important;width:var(--xvol-side-w)!important;max-width:var(--xvol-side-w)!important;min-width:0!important;margin-inline:0!important;}' +

        /* Media & videos inside widened feed scale smoothly up to 82vh */
        'html[data-xvol-feed-w="1"]' +
        '{--xvol-v-max-h:min(calc(510px * var(--xvol-feed-scale, 1)),max(510px,78vh));}' +
        'html[data-xvol-feed-w="1"] main article [role="group"][style*="aspect-ratio"],' +
        'html[data-xvol-feed-w="1"] main article [data-testid="videoComponent"],' +
        'html[data-xvol-feed-w="1"] main article [data-testid="videoPlayer"]' +
        '{width:100%!important;max-width:100%!important;max-height:82vh!important;}' +
        'html[data-xvol-feed-w="1"] main article [data-testid="tweetPhoto"],' +
        'html[data-xvol-feed-w="1"] main article [data-testid="card.layoutLarge.media"]' +
        '{max-width:100%!important;max-height:82vh!important;}' +
        /* Vertical videos: extend proportionally with exact aspect ratio & center cleanly */
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap="1"][style*="max-width"],' +
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap="ar"][style*="aspect-ratio"],' +
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap="rweb"]' +
        '{width:min(100%,calc(var(--xvol-v-max-h) * var(--xvol-v-ar)))!important;' +
        'max-width:100%!important;height:auto!important;max-height:none!important;' +
        'margin-inline:auto!important;align-self:center!important;}' +
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap] [role="group"][style*="aspect-ratio"],' +
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap] [data-testid="videoComponent"],' +
        'html[data-xvol-feed-w="1"] main article [data-xvol-vwrap] [data-testid="videoPlayer"]' +
        '{max-height:none!important;}';
      (document.head || root).appendChild(st);
      ctlStyleEl = st;
    } else {
      ctlStyleEl = st;
      if (document.head && st.parentElement !== document.head) {
        document.head.appendChild(st);
      }
    }

    if (widen) {
      scanVerticalVideos(document.querySelector('main') || document);
    }
  };

  const setRawVolume = (v, val) => {
    internalDepth++;
    try {
      const clamped = clampVol(val);
      if (Math.abs(origVolGet.call(v) - clamped) > 0.005) {
        origVolSet.call(v, clamped);
      }
    } finally {
      internalDepth--;
    }
  };

  const getRawVolume = (v) => origVolGet.call(v);

  let workletUrl = '';

  const isValidWorkletUrl = (u) => typeof u === 'string' && /^(chrome-extension|moz-extension):\/\//.test(u);

  const configureLeveler = () => {
    const lvl = getLeveler();
    if (!lvl || typeof lvl.configure !== 'function') return;
    const cfg = {
      enabled: settings.enabled,
      leveling: settings.audioLeveling,
      boostEnabled: settings.boostEnabled,
      boostFloor: settings.boostFloor,
      limiterEnabled: settings.limiterEnabled,
      limiterMode: settings.limiterMode,
      limiterCeiling: settings.limiterCeiling,
      volume: settings.volume,
      muted: settings.muted,
      setRawVolume,
      getRawVolume,
      isGif,
      hasActivation,
    };
    if (workletUrl) cfg.workletUrl = workletUrl;
    lvl.configure(cfg);
  };

  const syncLevelerForVideo = (v, volume = settings.volume, enabled = settings.enabled) => {
    const lvl = getLeveler();
    if (!lvl || typeof lvl.syncVideo !== 'function') {
      unityRawVideos.delete(v);
      return false;
    }
    const res = lvl.syncVideo(v, {
      volume,
      muted: settings.muted,
      perVideoMuted: perVideoMuted.has(v),
      leveling: settings.audioLeveling,
      boostEnabled: settings.boostEnabled,
      boostFloor: settings.boostFloor,
      limiterEnabled: settings.limiterEnabled,
      limiterMode: settings.limiterMode,
      limiterCeiling: settings.limiterCeiling,
      enabled,
    });
    const wantsUnity = Boolean(res && res.wantsUnityRawVolume);
    if (wantsUnity) unityRawVideos.add(v);
    else unityRawVideos.delete(v);
    return wantsUnity;
  };

  const releaseAllVideos = () => {
    const vids = document.getElementsByTagName('video');
    const lvl = getLeveler();
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (!isVideo(v)) continue;
      if (lvl && typeof lvl.isManaged === 'function' && lvl.isManaged(v)) {
        syncLevelerForVideo(v, settings.volume, false);
      } else {
        unityRawVideos.delete(v);
      }
      const m = videoMeta.get(v);
      if (m) m.virtualVol = undefined;
    }
    if (weTurnedGlobalCcOn || pendingGlobalCcOff) {
      syncAllVideoCaptions(true);
    }
  };

  // =========================================================================
  // Captions-on-Mute Controller (Native TextTrack enforcement + X.com CC sync)
  // Automatically enables captions when X Media is muted (or at 0% volume),
  // and cleanly deactivates them when unmuted or volume is raised.
  // =========================================================================
  const CC_ON_RE = /\b(hide|disable|turn off)\b.*\b(captions?|subtitles?|cc)\b|\b(captions?|subtitles?)\s*(on|enabled|active)\b|ocultar\s+subt|d[ée]sactiver.*sous-titre|untertitel\s+(ausblenden|deaktivieren)|ocultar\s+legendas|nascondi\s+sottotitol|字幕を非表示|字幕をオフ|자막\s*끄기|скрыть\s+субтитр|隐藏字幕|关闭字幕/i;
  const CC_OFF_RE = /\b(show|enable|turn on)\b.*\b(captions?|subtitles?|cc)\b|\b(captions?|subtitles?)\s*(off|disabled)\b|mostrar\s+subt|activer.*sous-titre|untertitel\s+(einblenden|aktivieren)|mostrar\s+legendas|mostra\s+sottotitol|字幕を表示|字幕をオン|자막\s*켜기|показать\s+субтитр|显示字幕|开启字幕/i;
  const CC_ANY_RE = /\b(closed\s+captions?|captions?|subtitles?)\b|subt[íi]tul|sous-titre|untertitel|legendas|sottotitol|字幕|자막|субтитр/i;
  const NON_CC_RE = /\b(mute|unmute|volume|audio|sound|play|pause|fullscreen|full screen|picture-in-picture|pip|settings|speed|quality|download)\b/i;

  const isToolMuted = () => Boolean(settings.enabled && (settings.muted || settings.volume <= 0.001));
  const isCaptionsOnMuteActive = () => Boolean(settings.enabled && settings.captionsOnMute && isToolMuted());
  const shouldForceCaptionsForVideo = (v) => Boolean(
    isCaptionsOnMuteActive() && isVideo(v) && !isGif(v) && !perVideoCaptionsOff.has(v)
  );
  const isCaptionTrack = (t) => Boolean(t && (t.kind === 'subtitles' || t.kind === 'captions'));

  const getTrackModeRaw = (t) => {
    try {
      return origTrackModeGet ? origTrackModeGet.call(t) : t.mode;
    } catch (_) {
      return 'disabled';
    }
  };

  const setTrackModeRaw = (t, mode) => {
    internalCaptionDepth++;
    try {
      if (origTrackModeSet) origTrackModeSet.call(t, mode);
      else t.mode = mode;
    } catch (_) {
    } finally {
      internalCaptionDepth--;
    }
  };

  const getCaptionTracks = (v) => {
    const out = [];
    if (!v || !v.textTracks) return out;
    const list = v.textTracks;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (isCaptionTrack(t)) out.push(t);
    }
    return out;
  };

  const hasCaptionCapability = (v) => {
    if (!v || !isVideo(v) || isGif(v)) return false;
    if (getCaptionTracks(v).length > 0) return true;
    try {
      return Boolean(v.querySelector('track'));
    } catch (_) {
      return false;
    }
  };

  const hasShowingCaptionTrack = (v) => {
    const tracks = getCaptionTracks(v);
    for (let i = 0; i < tracks.length; i++) {
      if (getTrackModeRaw(tracks[i]) === 'showing') return true;
    }
    return false;
  };

  const hasPopulatedCues = (v) => {
    const tracks = getCaptionTracks(v);
    for (let i = 0; i < tracks.length; i++) {
      try {
        if (tracks[i].cues && tracks[i].cues.length > 0) return true;
      } catch (_) {}
    }
    return false;
  };

  const pickPrimaryCaptionTrack = (v) => {
    const tracks = getCaptionTracks(v);
    if (tracks.length === 0) return null;
    if (tracks.length === 1) return tracks[0];
    for (let i = 0; i < tracks.length; i++) {
      if (getTrackModeRaw(tracks[i]) === 'showing') return tracks[i];
    }
    for (let i = 0; i < tracks.length; i++) {
      try {
        if (tracks[i].cues && tracks[i].cues.length > 0) return tracks[i];
      } catch (_) {}
    }
    const navLang = (navigator.language || '').toLowerCase().split('-')[0];
    if (navLang) {
      for (let i = 0; i < tracks.length; i++) {
        const tl = (tracks[i].language || '').toLowerCase().split('-')[0];
        if (tl && tl === navLang) return tracks[i];
      }
    }
    try {
      const defEl = v.querySelector('track[default]');
      if (defEl && defEl.track && isCaptionTrack(defEl.track)) return defEl.track;
    } catch (_) {}
    return tracks[0];
  };

  const findVideoForTrack = (track) => {
    const cached = trackToVideo.get(track);
    if (cached && cached.isConnected) return cached;
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      const list = v.textTracks;
      if (!list) continue;
      for (let j = 0; j < list.length; j++) {
        if (list[j] === track) {
          trackToVideo.set(track, v);
          return v;
        }
      }
    }
    return null;
  };

  const registerVideoTracks = (v) => {
    if (!v || !isVideo(v) || isGif(v) || !v.textTracks) return;
    const list = v.textTracks;
    for (let i = 0; i < list.length; i++) {
      trackToVideo.set(list[i], v);
    }
    if (!textTrackHooked.has(list)) {
      textTrackHooked.add(list);
      try {
        list.addEventListener('addtrack', (e) => {
          if (e && e.track) trackToVideo.set(e.track, v);
          syncVideoCaptions(v);
        });
      } catch (_) {}
    }
  };

  const getVideoPlayerBox = (v) => {
    if (!v || !v.closest) return null;
    return (
      v.closest('[role="group"][style*="aspect-ratio"], [data-testid="videoPlayer"], [data-testid="videoComponent"]') ||
      v.parentElement ||
      null
    );
  };

  const classifyCaptionsButton = (btn, video) => {
    if (!(btn instanceof Element)) return null;
    if (btn.getAttribute('aria-hidden') === 'true') return null;
    if (btn.hasAttribute('aria-haspopup') || btn.hasAttribute('disabled')) return null;
    const isNativeBtn = btn.tagName === 'BUTTON';
    const tid = (btn.getAttribute('data-testid') || '').toLowerCase();
    const isTestIdCc = tid.includes('caption') || tid.includes('subtitle');
    if (!isNativeBtn && !isTestIdCc) return null;

    const lbl = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
    if (lbl && CC_ON_RE.test(lbl)) return { btn, state: 'on' };
    if (lbl && CC_OFF_RE.test(lbl)) return { btn, state: 'off' };
    if (isTestIdCc || (lbl && CC_ANY_RE.test(lbl))) {
      const pressed = btn.getAttribute('aria-pressed') || btn.getAttribute('aria-checked');
      if (pressed === 'true') return { btn, state: 'on' };
      if (pressed === 'false') return { btn, state: 'off' };
      return { btn, state: (weTurnedGlobalCcOn || (hasShowingCaptionTrack(video) && hasPopulatedCues(video))) ? 'on' : 'off' };
    }

    // Locale-independent fallback for X.com 2026 control bar: CC button sits right before Settings menu trigger
    if (isNativeBtn && btn.getAttribute('data-slot') === 'xds-button' && hasCaptionCapability(video)) {
      if (lbl && NON_CC_RE.test(lbl)) return null;
      const parent = btn.parentElement;
      const next = btn.nextElementSibling;
      if (next && next.matches && next.matches('button[data-slot="xds-menu-trigger"][aria-haspopup="menu"]')) {
        const siblings = parent ? Array.from(parent.querySelectorAll(':scope > button[data-slot="xds-button"]')) : [];
        const idx = siblings.indexOf(btn);
        if (idx >= 1) {
          return { btn, state: (weTurnedGlobalCcOn || (hasShowingCaptionTrack(video) && hasPopulatedCues(video))) ? 'on' : 'off' };
        }
      }
    }
    return null;
  };

  const findCaptionsButton = (v) => {
    const box = getVideoPlayerBox(v);
    if (!box || typeof box.querySelectorAll !== 'function') return null;
    const btns = box.querySelectorAll('button, [data-testid*="caption" i], [data-testid*="subtitle" i]');
    for (let i = 0; i < btns.length; i++) {
      const hit = classifyCaptionsButton(btns[i], v);
      if (hit) return hit;
    }
    return null;
  };

  const cancelCcProbeTimers = () => {
    ccSyncSeq++;
    for (let i = 0; i < ccProbeTimers.length; i++) clearTimeout(ccProbeTimers[i]);
    ccProbeTimers = [];
    if (activeHoverBox) {
      const box = activeHoverBox;
      activeHoverBox = null;
      dispatchSyntheticHover(box, false);
    }
  };

  const clickCaptionsButton = (btn, desired = '') => {
    if (!btn || !btn.isConnected) return false;
    lastGlobalCcClickAt = performance.now();
    lastGlobalCcDesired = desired;
    internalCaptionClickDepth++;
    try {
      btn.click();
      if (document.activeElement === btn && typeof btn.blur === 'function') {
        btn.blur();
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      internalCaptionClickDepth--;
    }
  };

  const dispatchSyntheticHover = (box, enter) => {
    if (!box || !box.isConnected) return;
    try {
      const r = box.getBoundingClientRect();
      const cx = r.left + Math.max(1, r.width * 0.5);
      const cy = r.top + Math.max(1, r.height * 0.5);
      if (enter) {
        const pOpts = { bubbles: true, cancelable: false, clientX: cx, clientY: cy, pointerType: 'mouse', relatedTarget: document.body };
        const mOpts = { bubbles: true, cancelable: false, clientX: cx, clientY: cy, relatedTarget: document.body };
        if (typeof PointerEvent === 'function') {
          box.dispatchEvent(new PointerEvent('pointerover', pOpts));
          box.dispatchEvent(new PointerEvent('pointerenter', { ...pOpts, bubbles: false }));
          box.dispatchEvent(new PointerEvent('pointermove', pOpts));
        }
        box.dispatchEvent(new MouseEvent('mouseover', mOpts));
        box.dispatchEvent(new MouseEvent('mouseenter', { ...mOpts, bubbles: false }));
        box.dispatchEvent(new MouseEvent('mousemove', mOpts));
      } else {
        if (box.matches && box.matches(':hover')) return;
        const pOpts = { bubbles: true, cancelable: false, clientX: 0, clientY: 0, pointerType: 'mouse', relatedTarget: document.body };
        const mOpts = { bubbles: true, cancelable: false, clientX: 0, clientY: 0, relatedTarget: document.body };
        if (typeof PointerEvent === 'function') {
          box.dispatchEvent(new PointerEvent('pointerout', pOpts));
          box.dispatchEvent(new PointerEvent('pointerleave', { ...pOpts, bubbles: false }));
        }
        box.dispatchEvent(new MouseEvent('mouseout', mOpts));
        box.dispatchEvent(new MouseEvent('mouseleave', { ...mOpts, bubbles: false }));
      }
    } catch (_) {}
  };

  const isInViewport = (el) => {
    try {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < (window.innerHeight || 1000);
    } catch (_) {
      return false;
    }
  };

  const pickBestCaptionedVideo = (preferredVideo) => {
    if (preferredVideo && preferredVideo.isConnected && hasCaptionCapability(preferredVideo)) {
      return preferredVideo;
    }
    const vids = document.getElementsByTagName('video');
    let visible = null;
    let first = null;
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (!v.isConnected || !hasCaptionCapability(v)) continue;
      if (!v.paused && !v.ended) return v;
      if (!visible && isInViewport(v)) visible = v;
      if (!first) first = v;
    }
    return visible || first;
  };

  const ensureGlobalCcState = (desired, preferredVideo) => {
    const elapsed = performance.now() - lastGlobalCcClickAt;
    if (elapsed < 350) {
      if (desired === lastGlobalCcDesired) return;
      const seq = ccSyncSeq;
      const retry = setTimeout(() => {
        if (seq !== ccSyncSeq) return;
        if (desired === 'on' && isCaptionsOnMuteActive()) ensureGlobalCcState('on', preferredVideo);
        else if (desired === 'off' && pendingGlobalCcOff) ensureGlobalCcState('off', preferredVideo);
      }, Math.max(40, 360 - elapsed));
      ccProbeTimers.push(retry);
      return;
    }

    // Fast path: check if any captioned video already has its CC button mounted in the DOM
    const vids = document.getElementsByTagName('video');
    const candidates = preferredVideo ? [preferredVideo] : [];
    for (let i = 0; i < vids.length; i++) {
      if (vids[i] !== preferredVideo) candidates.push(vids[i]);
    }
    for (let i = 0; i < candidates.length; i++) {
      const v = candidates[i];
      if (!v || !v.isConnected || isGif(v)) continue;
      const cc = findCaptionsButton(v);
      if (!cc) continue;
      if (desired === 'on') {
        if (cc.state === 'off') {
          if (clickCaptionsButton(cc.btn, 'on')) {
            weTurnedGlobalCcOn = true;
            pendingGlobalCcOff = false;
            autoCaptionedVideos.add(v);
          }
        }
        return;
      }
      if (desired === 'off') {
        if (cc.state === 'on') {
          if (clickCaptionsButton(cc.btn, 'off')) {
            pendingGlobalCcOff = false;
            weTurnedGlobalCcOn = false;
          }
        } else {
          pendingGlobalCcOff = false;
          weTurnedGlobalCcOn = false;
        }
        return;
      }
    }

    // Feed timeline path: X.com unmounts controls when unhovered; reveal once on the active captioned video
    const best = pickBestCaptionedVideo(preferredVideo);
    if (!best) return;
    if (desired === 'on' && (weTurnedGlobalCcOn || ccProbedVideos.has(best))) {
      return;
    }
    if (desired === 'off' && ccProbedVideos.has(best)) return;

    const box = getVideoPlayerBox(best);
    if (!box) return;
    ccProbedVideos.add(best);
    const seq = ccSyncSeq;
    activeHoverBox = box;
    dispatchSyntheticHover(box, true);
    const t1 = setTimeout(() => {
      if (seq !== ccSyncSeq || !best.isConnected) return;
      const cc = findCaptionsButton(best);
      if (cc) {
        if (desired === 'on' && isCaptionsOnMuteActive() && !perVideoCaptionsOff.has(best)) {
          if (cc.state === 'off' && clickCaptionsButton(cc.btn, 'on')) {
            weTurnedGlobalCcOn = true;
            pendingGlobalCcOff = false;
            autoCaptionedVideos.add(best);
          }
        } else if (desired === 'off' && pendingGlobalCcOff) {
          if (cc.state === 'on') {
            if (clickCaptionsButton(cc.btn, 'off')) {
              pendingGlobalCcOff = false;
              weTurnedGlobalCcOn = false;
            }
          } else {
            pendingGlobalCcOff = false;
            weTurnedGlobalCcOn = false;
          }
        }
      }
      const t2 = setTimeout(() => {
        if (activeHoverBox === box) activeHoverBox = null;
        dispatchSyntheticHover(box, false);
      }, 50);
      ccProbeTimers.push(t2);
    }, 90);
    ccProbeTimers.push(t1);
  };

  const syncVideoCaptions = (v) => {
    if (!isVideo(v) || isGif(v)) return;
    registerVideoTracks(v);
    const tracks = getCaptionTracks(v);

    if (shouldForceCaptionsForVideo(v)) {
      if (tracks.length > 0) {
        const primary = pickPrimaryCaptionTrack(v);
        if (primary && getTrackModeRaw(primary) !== 'showing') {
          setTrackModeRaw(primary, 'showing');
        }
        autoCaptionedVideos.add(v);
      }
      if (hasCaptionCapability(v)) {
        const cc = findCaptionsButton(v);
        if ((cc && cc.state === 'off') || (!weTurnedGlobalCcOn && !hasPopulatedCues(v))) {
          ensureGlobalCcState('on', v);
        }
      }
      return;
    }

    if (pendingGlobalCcOff || (!isCaptionsOnMuteActive() && autoCaptionedVideos.has(v))) {
      for (let i = 0; i < tracks.length; i++) {
        if (getTrackModeRaw(tracks[i]) === 'showing') {
          setTrackModeRaw(tracks[i], 'hidden');
        }
      }
      autoCaptionedVideos.delete(v);
      if (pendingGlobalCcOff && hasCaptionCapability(v)) {
        ensureGlobalCcState('off', v);
      }
    }
  };

  const syncAllVideoCaptions = (forceOff = false) => {
    cancelCcProbeTimers();
    const vids = document.getElementsByTagName('video');

    if (!forceOff && isCaptionsOnMuteActive()) {
      pendingGlobalCcOff = false;
      let needsGlobalOn = false;
      let bestTarget = null;
      for (let i = 0; i < vids.length; i++) {
        const v = vids[i];
        if (!isVideo(v) || isGif(v)) continue;
        perVideoCaptionsOff.delete(v);
        ccProbedVideos.delete(v);
        registerVideoTracks(v);
        const tracks = getCaptionTracks(v);
        if (tracks.length > 0) {
          const primary = pickPrimaryCaptionTrack(v);
          if (primary && getTrackModeRaw(primary) !== 'showing') {
            setTrackModeRaw(primary, 'showing');
          }
          autoCaptionedVideos.add(v);
        }
        if (hasCaptionCapability(v)) {
          const cc = findCaptionsButton(v);
          if ((cc && cc.state === 'off') || !weTurnedGlobalCcOn) {
            needsGlobalOn = true;
            if (!bestTarget || (!v.paused && !v.ended)) bestTarget = v;
          }
        }
      }
      if (needsGlobalOn) ensureGlobalCcState('on', bestTarget);
      return;
    }

    if (forceOff || pendingGlobalCcOff || weTurnedGlobalCcOn) {
      pendingGlobalCcOff = true;
      for (let i = 0; i < vids.length; i++) {
        const v = vids[i];
        if (!isVideo(v) || isGif(v)) continue;
        ccProbedVideos.delete(v);
        registerVideoTracks(v);
        const tracks = getCaptionTracks(v);
        for (let j = 0; j < tracks.length; j++) {
          if (getTrackModeRaw(tracks[j]) === 'showing') {
            setTrackModeRaw(tracks[j], 'hidden');
          }
        }
        autoCaptionedVideos.delete(v);
      }
      ensureGlobalCcState('off', null);
    }
  };

  if (trackModeDesc && trackModeDesc.configurable && origTrackModeGet && origTrackModeSet) {
    Object.defineProperty(TextTrack.prototype, 'mode', {
      configurable: true,
      enumerable: trackModeDesc.enumerable,
      get() {
        return origTrackModeGet.call(this);
      },
      set(value) {
        if (internalCaptionDepth > 0 || !settings.enabled || !settings.captionsOnMute || !isCaptionTrack(this)) {
          return origTrackModeSet.call(this, value);
        }
        const v = findVideoForTrack(this);
        if (!v || isGif(v)) {
          return origTrackModeSet.call(this, value);
        }
        if (isGestureFor(v, ['cc-button', 'key-cc'], 450)) {
          if (value === 'showing') {
            perVideoCaptionsOff.delete(v);
            autoCaptionedVideos.delete(v);
            pendingGlobalCcOff = false;
            weTurnedGlobalCcOn = false;
          } else {
            if (isToolMuted()) perVideoCaptionsOff.add(v);
            autoCaptionedVideos.delete(v);
          }
          return origTrackModeSet.call(this, value);
        }
        if (shouldForceCaptionsForVideo(v)) {
          const primary = pickPrimaryCaptionTrack(v);
          if (value !== 'showing' && primary === this) {
            autoCaptionedVideos.add(v);
            return origTrackModeSet.call(this, 'showing');
          }
          if (value === 'showing') autoCaptionedVideos.add(v);
          return origTrackModeSet.call(this, value);
        }
        if (pendingGlobalCcOff && value === 'showing') {
          return origTrackModeSet.call(this, 'hidden');
        }
        return origTrackModeSet.call(this, value);
      },
    });
  }

  if (origAddCue) {
    TextTrack.prototype.addCue = function addCuePatched(cue) {
      const ret = origAddCue.apply(this, arguments);
      if (settings.enabled && settings.captionsOnMute && isCaptionTrack(this)) {
        const v = trackToVideo.get(this);
        if (v && v.isConnected && !isGif(v)) {
          if (shouldForceCaptionsForVideo(v)) {
            if (getTrackModeRaw(this) !== 'showing' && !hasShowingCaptionTrack(v)) {
              setTrackModeRaw(this, 'showing');
              autoCaptionedVideos.add(v);
            }
          } else if (pendingGlobalCcOff && getTrackModeRaw(this) === 'showing') {
            setTrackModeRaw(this, 'hidden');
          }
        }
      }
      return ret;
    };
  }

  const applyToVideo = (v, probe = false, syncCaptions = true) => {
    if (!settings.enabled || !isVideo(v) || isGif(v)) return;

    const m = getMeta(v);
    const targetVol = settings.volume;
    const prevVirtual = m.virtualVol;
    const shouldMute = settings.muted || perVideoMuted.has(v);

    internalDepth++;
    try {
      let changed = false;
      m.virtualVol = targetVol;
      const wantsUnity = syncLevelerForVideo(v, targetVol, true);
      const rawTarget = wantsUnity ? 1 : targetVol;
      if (Math.abs(origVolGet.call(v) - rawTarget) > 0.005) {
        origVolSet.call(v, rawTarget);
        changed = true;
      } else if (prevVirtual !== undefined && Math.abs(prevVirtual - targetVol) > 0.005) {
        changed = true;
      }

      const curMut = origMutGet.call(v);
      if (shouldMute) {
        if (!curMut) {
          origMutSet.call(v, true);
          changed = true;
        }
      } else if (hasActivation()) {
        if (curMut) {
          const wasPlaying = !v.paused && !v.ended;
          origMutSet.call(v, false);
          changed = true;
          if (wasPlaying && v.paused) {
            const p = origPlay.call(v);
            if (p && p.catch) {
              p.catch((err) => {
                if (err && err.name === 'NotAllowedError') {
                  autoplayUnlocked = false;
                  waitingForGesture = true;
                  internalDepth++;
                  try { origMutSet.call(v, true); } finally { internalDepth--; }
                  syncLevelerForVideo(v, targetVol, true);
                  origPlay.call(v).catch(() => {});
                }
              });
            }
          }
        }
      } else if (probe && !m.probed && !v.paused && !waitingForGesture) {
        m.probed = true;
        origMutSet.call(v, false);
        const p = origPlay.call(v);
        if (p && p.then) {
          p.then(() => {
            autoplayUnlocked = true;
            waitingForGesture = false;
            const lvl = getLeveler();
            if (lvl && typeof lvl.tryAutoStart === 'function') lvl.tryAutoStart();
            syncLevelerForVideo(v, targetVol, true);
          }).catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              waitingForGesture = true;
              internalDepth++;
              try { origMutSet.call(v, true); } finally { internalDepth--; }
              syncLevelerForVideo(v, targetVol, true);
              origPlay.call(v).catch(() => {});
            }
          });
        }
      }

      if (origMutGet.call(v) !== curMut) {
        const postUnity = syncLevelerForVideo(v, targetVol, true);
        const postRaw = postUnity ? 1 : targetVol;
        if (Math.abs(origVolGet.call(v) - postRaw) > 0.005) {
          origVolSet.call(v, postRaw);
        }
      }

      if (changed) syncUi(v);
    } finally {
      internalDepth--;
    }
    if (syncCaptions) syncVideoCaptions(v);
  };

  const applyAllVideos = (probe = false, syncCaptions = true) => {
    if (!settings.enabled) {
      releaseAllVideos();
      return;
    }
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) applyToVideo(vids[i], probe, syncCaptions);
  };

  const isGestureFor = (v, kinds, maxMs) => {
    if (!gesture.kind || !kinds.includes(gesture.kind)) return false;
    if (!gesture.dragging && performance.now() - gesture.time > maxMs) return false;
    return !gesture.video || gesture.video === v;
  };

  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    configurable: true,
    enumerable: volDesc.enumerable,
    get() {
      if (internalDepth === 0 && settings.enabled && isVideo(this) && !isGif(this)) {
        const lvl = getLeveler();
        if (unityRawVideos.has(this) || (lvl && typeof lvl.isManaged === 'function' && lvl.isManaged(this))) {
          const m = videoMeta.get(this);
          return m && m.virtualVol !== undefined ? m.virtualVol : settings.volume;
        }
      }
      return origVolGet.call(this);
    },
    set(value) {
      if (internalDepth > 0 || !settings.enabled || !isVideo(this) || isGif(this)) {
        return origVolSet.call(this, value);
      }
      internalDepth++;
      try {
        const next = clampVol(value);
        const m = getMeta(this);

        if (isGestureFor(this, ['slider', 'native', 'key-vol'], 450)) {
          m.virtualVol = next;
          if (settings.syncFromPlayer) {
            const wasToolMuted = isToolMuted();
            const patch = {};
            if (Math.abs(settings.volume - next) > 0.005) {
              settings.volume = next;
              patch.volume = next;
            }
            if (next > 0) {
              perVideoMuted.delete(this);
              if (settings.muted) {
                settings.muted = false;
                patch.muted = false;
              }
            }
            if (patch.volume !== undefined || patch.muted !== undefined) notifyChange(patch);
            const nowToolMuted = isToolMuted();
            if (wasToolMuted !== nowToolMuted && settings.captionsOnMute) {
              syncAllVideoCaptions(!nowToolMuted);
            }
          }
          const wantsUnity = syncLevelerForVideo(this, next, true);
          const rawTarget = wantsUnity ? 1 : next;
          if (Math.abs(origVolGet.call(this) - rawTarget) > 0.005) origVolSet.call(this, rawTarget);
          return;
        }

        const target = settings.volume;
        m.virtualVol = target;
        const wantsUnity = syncLevelerForVideo(this, target, true);
        const rawTarget = wantsUnity ? 1 : target;
        if (Math.abs(origVolGet.call(this) - rawTarget) > 0.005) origVolSet.call(this, rawTarget);
        if (Math.abs(next - target) > 0.005) syncUi(this);
      } finally {
        internalDepth--;
      }
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
    configurable: true,
    enumerable: mutDesc.enumerable,
    get() { return origMutGet.call(this); },
    set(value) {
      const next = Boolean(value);
      if (internalDepth > 0 || !settings.enabled || !isVideo(this) || isGif(this)) {
        return origMutSet.call(this, next);
      }
      internalDepth++;
      try {
        const m = getMeta(this);

        const isToggle = isGestureFor(this, ['button', 'native', 'key-mute'], 250) &&
          (gesture.kind !== 'button' || isSettled(this));
        const isSlider = isGestureFor(this, ['slider'], 450);

        if (isToggle || isSlider) {
          origMutSet.call(this, next);
          const wasToolMuted = isToolMuted();
          if (next) {
            if (settings.alwaysUnmuteNew && !settings.muted) perVideoMuted.add(this);
            else if (settings.syncFromPlayer && !settings.muted) {
              settings.muted = true;
              notifyChange({ muted: true });
            }
          } else {
            perVideoMuted.delete(this);
            const targetVol = m.virtualVol !== undefined ? m.virtualVol : settings.volume;
            const wantsUnity = syncLevelerForVideo(this, targetVol, true);
            const rawTarget = wantsUnity ? 1 : targetVol;
            if (!isSlider && Math.abs(origVolGet.call(this) - rawTarget) > 0.005) {
              origVolSet.call(this, rawTarget);
              syncUi(this);
            }
            if (settings.syncFromPlayer && settings.muted) {
              settings.muted = false;
              notifyChange({ muted: false });
            }
          }
          syncLevelerForVideo(this, m.virtualVol !== undefined ? m.virtualVol : settings.volume, true);
          const nowToolMuted = isToolMuted();
          if (wasToolMuted !== nowToolMuted && settings.captionsOnMute) {
            syncAllVideoCaptions(!nowToolMuted);
          }
          return;
        }

        if (settings.muted || perVideoMuted.has(this)) {
          if (!origMutGet.call(this)) origMutSet.call(this, true);
          syncLevelerForVideo(this, m.virtualVol !== undefined ? m.virtualVol : settings.volume, true);
          if (!next) syncUi(this);
          return;
        }

        if (hasActivation()) {
          if (origMutGet.call(this)) origMutSet.call(this, false);
          syncLevelerForVideo(this, m.virtualVol !== undefined ? m.virtualVol : settings.volume, true);
          if (next) syncUi(this);
        } else {
          origMutSet.call(this, next);
          syncLevelerForVideo(this, m.virtualVol !== undefined ? m.virtualVol : settings.volume, true);
        }
      } finally {
        internalDepth--;
      }
    },
  });

  HTMLMediaElement.prototype.play = function playPatched(...args) {
    if (internalDepth === 0 && settings.enabled && isVideo(this)) {
      if (settings.pauseOnBlur && isPausableVideo(this) && shouldBlockPlay()) {
        const res = origPlay.apply(this, args);
        pauseVideo(this, document.hidden ? 'hidden' : 'blur');
        return res;
      }
      applyToVideo(this, false);
    }
    return origPlay.apply(this, args);
  };

  // =========================================================================
  // Lazy Network Hooks: ZERO fetch/XHR overhead when Quality === 'auto'!
  // Only installed when user explicitly selects a quality preset, and
  // completely restored to native browser functions when switched back to Auto.
  // =========================================================================
  let textDecoder = null;
  let textEncoder = null;
  let netHooked = false;
  let nativeFetch = null;
  let nativeXhrOpen = null;
  let nativeXhrTextDesc = null;
  let nativeXhrRespDesc = null;

  const isMasterPlaylistUrl = (url) => {
    if (!url || typeof url !== 'string' || !url.includes('.m3u8')) return false;
    // Skip child media/audio segment playlists immediately (zero cloning/parsing)
    if (url.includes('/avc1/') || url.includes('/mp4a/') || url.includes('/av01/') || url.includes('/hevc/')) {
      return false;
    }
    return true;
  };

  const isPlayableVariant = (codecsStr, hasRes) => {
    if (!codecsStr) return hasRes;
    const parts = codecsStr.split(',').map((s) => s.trim()).filter(Boolean);
    const videoParts = parts.filter((c) => !/^(mp4a|ac-3|ec-3|opus|flac|vorbis)/i.test(c));
    if (videoParts.length === 0) return false;
    if (typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
      return true;
    }
    try {
      return videoParts.every((vc) => MediaSource.isTypeSupported(`video/mp4; codecs="${vc}"`));
    } catch (_) {
      return true;
    }
  };

  const isAvc = (codecs) => Boolean(codecs && /(?:avc1|avc3)/i.test(codecs));

  const rewritePlaylist = (text, preset) => {
    const q = normalizeQuality(preset);
    if (!text || q === 'auto' || !text.includes('#EXT-X-STREAM-INF')) return text;
    try {
      const lines = text.split(/\r?\n/);
      const variants = [];
      const lineOwner = new Map();

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
        let uriIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
          const t = lines[j].trim();
          if (!t) continue;
          if (!t.startsWith('#')) { uriIdx = j; break; }
          if (t.startsWith('#EXT-X-STREAM-INF:')) break;
        }
        if (uriIdx === -1) continue;

        const bw = line.match(/(?:^|[,:])BANDWIDTH=(\d+)/i);
        const res = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const cod = line.match(/CODECS="([^"]+)"/i);
        const w = res ? Number(res[1]) : 0;
        const h = res ? Number(res[2]) : 0;
        const codecs = cod ? cod[1] : '';
        const idx = variants.length;

        variants.push({
          idx,
          short: w && h ? Math.min(w, h) : 0,
          bw: bw ? Number(bw[1]) : 0,
          avc: isAvc(codecs),
          playable: isPlayableVariant(codecs, Boolean(w && h)),
        });
        lineOwner.set(i, idx);
        lineOwner.set(uriIdx, idx);
      }

      if (variants.length < 2) return text;

      const playablePool = variants.filter((v) => v.playable);
      if (playablePool.length === 0) return text;

      const avcPool = playablePool.filter((v) => v.avc);
      const pool = avcPool.length > 0 ? avcPool : playablePool;

      const pickTop = (list) => [...list].sort((a, b) => (b.short - a.short) || (b.bw - a.bw))[0];

      let chosen;
      if (q === 'best') {
        chosen = pickTop(pool);
      } else {
        const cap = Number(q) * 1.08;
        const under = pool.filter((v) => v.short > 0 && v.short <= cap);
        chosen = under.length > 0
          ? pickTop(under)
          : [...pool].sort((a, b) => (a.short - b.short) || (a.bw - b.bw))[0];
      }

      const out = [];
      for (let i = 0; i < lines.length; i++) {
        if (lineOwner.has(i) && lineOwner.get(i) !== chosen.idx) continue;
        out.push(lines[i]);
      }
      return out.join('\n');
    } catch (_) {
      return text;
    }
  };

  const installNetworkHooks = () => {
    if (netHooked) return;
    netHooked = true;
    if (!textDecoder) textDecoder = new TextDecoder();
    if (!textEncoder) textEncoder = new TextEncoder();

    if (typeof window.fetch === 'function') {
      nativeFetch = window.fetch;
      const boundFetch = nativeFetch.bind(window);
      window.fetch = function fetchPatched(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url);
        if (!isMasterPlaylistUrl(url)) return boundFetch(input, init);

        return boundFetch(input, init).then((res) => {
          if (!res || !res.ok || res.type === 'opaque') return res;
          return res.text().then((text) => {
            const rewritten = rewritePlaylist(text, settings.quality);
            const headers = new Headers(res.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            const nextRes = new Response(rewritten, {
              status: res.status,
              statusText: res.statusText,
              headers,
            });
            try { Object.defineProperty(nextRes, 'url', { value: res.url }); } catch (_) {}
            return nextRes;
          }).catch(() => res);
        });
      };
    }

    const XHRProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XHRProto) {
      nativeXhrOpen = XHRProto.open;
      nativeXhrTextDesc = Object.getOwnPropertyDescriptor(XHRProto, 'responseText');
      nativeXhrRespDesc = Object.getOwnPropertyDescriptor(XHRProto, 'response');
      const m3u8Xhrs = new WeakSet();
      const xhrCache = new WeakMap();

      XHRProto.open = function openPatched(method, url, ...rest) {
        if (isMasterPlaylistUrl(url)) {
          m3u8Xhrs.add(this);
          xhrCache.delete(this);
        } else {
          m3u8Xhrs.delete(this);
        }
        return nativeXhrOpen.call(this, method, url, ...rest);
      };

      const getRewrittenXhr = (xhr, asText) => {
        if (!m3u8Xhrs.has(xhr) || xhr.readyState !== 4) return null;
        const cached = xhrCache.get(xhr);
        if (cached && cached.q === settings.quality) return asText ? cached.t : cached.v;

        const rt = xhr.responseType || '';
        if (asText || rt === '' || rt === 'text') {
          if (!nativeXhrTextDesc || !nativeXhrTextDesc.get) return null;
          const raw = nativeXhrTextDesc.get.call(xhr);
          if (typeof raw !== 'string' || !raw.includes('#EXT-X-STREAM-INF')) return null;
          const rw = rewritePlaylist(raw, settings.quality);
          xhrCache.set(xhr, { q: settings.quality, t: rw, v: rw });
          return rw;
        }
        if (rt === 'arraybuffer' && nativeXhrRespDesc && nativeXhrRespDesc.get) {
          const buf = nativeXhrRespDesc.get.call(xhr);
          if (!(buf instanceof ArrayBuffer)) return null;
          const raw = textDecoder.decode(buf);
          if (!raw.includes('#EXT-X-STREAM-INF')) return null;
          const rw = rewritePlaylist(raw, settings.quality);
          const enc = textEncoder.encode(rw).buffer;
          xhrCache.set(xhr, { q: settings.quality, t: rw, v: enc });
          return enc;
        }
        return null;
      };

      if (nativeXhrTextDesc && nativeXhrTextDesc.get) {
        Object.defineProperty(XHRProto, 'responseText', {
          configurable: true,
          enumerable: nativeXhrTextDesc.enumerable,
          get() {
            const rw = getRewrittenXhr(this, true);
            return rw !== null ? rw : nativeXhrTextDesc.get.call(this);
          },
        });
      }
      if (nativeXhrRespDesc && nativeXhrRespDesc.get) {
        Object.defineProperty(XHRProto, 'response', {
          configurable: true,
          enumerable: nativeXhrRespDesc.enumerable,
          get() {
            const rw = getRewrittenXhr(this, false);
            return rw !== null ? rw : nativeXhrRespDesc.get.call(this);
          },
        });
      }
    }
  };

  const uninstallNetworkHooks = () => {
    if (!netHooked) return;
    netHooked = false;
    if (nativeFetch) {
      window.fetch = nativeFetch;
      nativeFetch = null;
    }
    const XHRProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XHRProto) {
      if (nativeXhrOpen) { XHRProto.open = nativeXhrOpen; nativeXhrOpen = null; }
      if (nativeXhrTextDesc) { Object.defineProperty(XHRProto, 'responseText', nativeXhrTextDesc); nativeXhrTextDesc = null; }
      if (nativeXhrRespDesc) { Object.defineProperty(XHRProto, 'response', nativeXhrRespDesc); nativeXhrRespDesc = null; }
    }
  };

  const syncNetworkHooks = () => {
    if (settings.enabled && settings.quality !== 'auto') installNetworkHooks();
    else uninstallNetworkHooks();
  };

  // =========================================================================
  // Zero-reflow user-gesture detection (no idle listeners, no layout thrash on feed clicks)
  // =========================================================================
  const looksLikeSlider = (el, inVideoContainer) => {
    if (!(el instanceof Element)) return false;
    // Fast-path: outside a video player, only check explicit slider elements (zero reflows on regular X clicks!)
    if (!inVideoContainer) {
      const explicit = el.closest('[role="slider"], input[type="range"]');
      if (!explicit) return false;
      const lbl = (explicit.getAttribute('aria-label') || '').toLowerCase();
      if (/seek|progress|scrub|timeline|position/.test(lbl)) return false;
      if (explicit.getAttribute('aria-orientation') === 'vertical' || /volume|audio|sound/.test(lbl)) return true;
      const r = explicit.getBoundingClientRect();
      return !(r.width > 160 && r.height < 40);
    }
    const directBtn = el.closest('button');
    let cur = el;
    for (let d = 0; d < 7 && cur && cur.nodeType === 1 && cur !== document.body; d++) {
      if (cur.tagName === 'ARTICLE') break;
      if (cur.getAttribute('role') === 'slider' || (cur.tagName === 'INPUT' && cur.type === 'range')) {
        const lbl = (cur.getAttribute('aria-label') || '').toLowerCase();
        if (/seek|progress|scrub|timeline|position/.test(lbl)) return false;
        if (cur.getAttribute('aria-orientation') === 'vertical' || /volume|audio|sound/.test(lbl)) return true;
        const r = cur.getBoundingClientRect();
        return !(r.width > 160 && r.height < 40);
      }
      if (!directBtn || !directBtn.contains(cur)) {
        const r = cur.getBoundingClientRect();
        if (r.width >= 2 && r.width <= 72 && r.height >= 45 && r.height <= 260 && r.height > r.width * 1.4) {
          return true;
        }
      }
      const tid = cur.getAttribute('data-testid');
      if (tid === 'videoPlayer' || tid === 'videoComponent') break;
      cur = cur.parentElement;
    }
    return false;
  };

  const classifyTarget = (target) => {
    if (!settings.enabled || !(target instanceof Element)) return { kind: null, video: null };

    const container = target.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"], [role="group"][style*="aspect-ratio"]');
    const video = container ? container.querySelector('video') : (target.tagName === 'VIDEO' ? target : null);

    if (video && target === video && video.controls) return { kind: 'native', video };
    if (looksLikeSlider(target, Boolean(container))) return { kind: 'slider', video: video || null };
    if (!video) return { kind: null, video: null };

    const btn = target.closest('button, [role="button"]');
    if (btn && container && container.contains(btn)) {
      const br = btn.getBoundingClientRect();
      const vr = video.getBoundingClientRect();
      if (!(vr.width > 0 && vr.height > 0 && br.width >= vr.width * 0.7 && br.height >= vr.height * 0.7)) {
        if (classifyCaptionsButton(btn, video)) {
          return { kind: 'cc-button', video };
        }
        return { kind: 'button', video };
      }
    }
    return { kind: null, video: null };
  };

  let lastPointerDownTarget = null;
  let lastPointerDownAt = 0;

  const unlockOnGesture = () => {
    const lvl = getLeveler();
    if (lvl && typeof lvl.onUserGesture === 'function') lvl.onUserGesture();
    if (autoplayUnlocked) return;
    autoplayUnlocked = true;
    if (waitingForGesture) {
      waitingForGesture = false;
      applyAllVideos(false);
    } else {
      const vids = document.getElementsByTagName('video');
      for (let i = 0; i < vids.length; i++) {
        if (!vids[i].paused && !isGif(vids[i])) applyToVideo(vids[i], false);
      }
    }
  };

  const onDragMove = () => { gesture.time = performance.now(); };
  const onDragEnd = () => {
    window.removeEventListener('pointermove', onDragMove, true);
    window.removeEventListener('pointerup', onDragEnd, true);
    window.removeEventListener('pointercancel', onDragEnd, true);
    const wasSlider = gesture.kind === 'slider';
    const targetVid = gesture.video;
    gesture.dragging = false;
    gesture.time = performance.now();
    if (wasSlider) {
      setTimeout(() => {
        const vids = document.getElementsByTagName('video');
        for (let i = 0; i < vids.length; i++) {
          if (vids[i] !== targetVid) applyToVideo(vids[i], false);
        }
      }, 60);
    }
  };

  window.addEventListener('pointerdown', (e) => {
    if (internalCaptionClickDepth > 0) return;
    unlockOnGesture();
    lastPointerDownTarget = e.target;
    lastPointerDownAt = performance.now();
    const { kind, video } = classifyTarget(e.target);
    if (!kind) {
      gesture.dragging = false;
      return;
    }
    gesture.kind = kind;
    gesture.video = video;
    gesture.time = lastPointerDownAt;
    if (kind === 'slider' || kind === 'native') {
      gesture.dragging = true;
      window.addEventListener('pointermove', onDragMove, true);
      window.addEventListener('pointerup', onDragEnd, true);
      window.addEventListener('pointercancel', onDragEnd, true);
    }
  }, true);

  window.addEventListener('click', (e) => {
    if (internalCaptionClickDepth > 0) return;
    unlockOnGesture();
    const now = performance.now();
    let kind = null;
    let video = null;
    if (e.target === lastPointerDownTarget && now - lastPointerDownAt < 350) {
      if (gesture.kind) {
        gesture.time = now;
        gesture.dragging = false;
        kind = gesture.kind;
        video = gesture.video;
      }
    } else {
      const classified = classifyTarget(e.target);
      kind = classified.kind;
      video = classified.video;
      if (kind) {
        gesture.kind = kind;
        gesture.video = video;
        gesture.time = now;
        gesture.dragging = false;
      }
    }
    if (kind === 'cc-button' && video && e.isTrusted) {
      const btn = e.target instanceof Element ? e.target.closest('button, [role="button"]') : null;
      const cc = btn ? classifyCaptionsButton(btn, video) : null;
      if (cc && cc.state === 'on') {
        if (isToolMuted()) perVideoCaptionsOff.add(video);
        autoCaptionedVideos.delete(video);
      } else if (cc && cc.state === 'off') {
        perVideoCaptionsOff.delete(video);
        autoCaptionedVideos.delete(video);
        pendingGlobalCcOff = false;
        weTurnedGlobalCcOn = false;
      }
    }
  }, true);

  window.addEventListener('keydown', (e) => {
    unlockOnGesture();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'm') {
      gesture.kind = 'key-mute';
      gesture.video = null;
      gesture.time = performance.now();
      gesture.dragging = false;
    } else if (k === 'c') {
      gesture.kind = 'key-cc';
      gesture.video = null;
      gesture.time = performance.now();
      gesture.dragging = false;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (performance.now() - gesture.time < 1500 && gesture.kind === 'slider') {
        gesture.kind = 'key-vol';
        gesture.time = performance.now();
      }
    }
  }, true);

  document.addEventListener('loadstart', (e) => {
    if (!isVideo(e.target)) return;
    const m = getMeta(e.target);
    m.srcAt = performance.now();
    m.probed = false;
    perVideoMuted.delete(e.target);
    perVideoCaptionsOff.delete(e.target);
    autoCaptionedVideos.delete(e.target);
    ccProbedVideos.delete(e.target);
    clearVideoPauseTracking(e.target);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onSourceChange === 'function') lvl.onSourceChange(e.target);
    applyToVideo(e.target, false);
    if (TOP_FRAME && settings.enabled && settings.feedScale > 100) {
      syncVerticalVideoFromCandidate(e.target);
    }
  }, true);

  document.addEventListener('play', (e) => {
    if (!isVideo(e.target)) return;
    if (maybePauseIfInactive(e.target)) return;
    clearVideoPauseTracking(e.target);
    applyToVideo(e.target, false);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  }, true);

  document.addEventListener('playing', (e) => {
    if (!isVideo(e.target)) return;
    if (maybePauseIfInactive(e.target)) return;
    clearVideoPauseTracking(e.target);
    applyToVideo(e.target, true);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  }, true);

  document.addEventListener('pause', (e) => {
    if (!isVideo(e.target)) return;
    if (ignoreNextPause.has(e.target)) {
      ignoreNextPause.delete(e.target);
    } else {
      clearVideoPauseTracking(e.target);
    }
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  }, true);

  document.addEventListener('ended', (e) => {
    if (!isVideo(e.target)) return;
    clearVideoPauseTracking(e.target);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  }, true);

  const onLateMediaReady = (e) => {
    if (e.type === 'loadedmetadata' && isVideo(e.target)) {
      if (TOP_FRAME && settings.enabled && settings.feedScale > 100) {
        syncVerticalVideoFromCandidate(e.target);
      }
      syncVideoCaptions(e.target);
    }
    if (!settings.enabled || !isVideo(e.target) || e.target.paused || e.target.ended) return;
    if (maybePauseIfInactive(e.target)) return;
    applyToVideo(e.target, false);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  };
  document.addEventListener('loadedmetadata', onLateMediaReady, true);
  document.addEventListener('canplay', onLateMediaReady, true);

  document.addEventListener('emptied', (e) => {
    if (!isVideo(e.target)) return;
    clearVideoPauseTracking(e.target);
    const lvl = getLeveler();
    if (lvl && typeof lvl.onPlayStateChange === 'function') lvl.onPlayStateChange(e.target);
  }, true);

  const stopReadyRetries = () => {
    for (let i = 0; i < readyRetryTimers.length; i++) clearTimeout(readyRetryTimers[i]);
    readyRetryTimers = [];
  };

  const requestSettings = () => {
    if (receivedSettings) return;
    try { window.dispatchEvent(new CustomEvent(EVT_READY)); } catch (_) {}
  };

  const healLayoutIfActive = () => {
    if (settings.enabled && (settings.feedScale > 100 || settings.hideSidebar)) {
      tagAttempts = 0;
      syncLayoutCss();
    }
  };

  configureLeveler();
  if (document.documentElement) syncLayoutCss();
  document.addEventListener('DOMContentLoaded', () => {
    configureLeveler();
    healLayoutIfActive();
    applyAllVideos(false);
    requestSettings();
  }, { once: true });
  window.addEventListener('load', () => {
    healLayoutIfActive();
    requestSettings();
  }, { once: true });
  window.addEventListener('pageshow', () => {
    healLayoutIfActive();
    requestSettings();
  });
  window.addEventListener('pagehide', () => {
    clearBlurPauseTimer();
    clearResumeTimers();
    pauseAllVideos('pagehide');
  });
  window.addEventListener('blur', () => {
    scheduleBlurPause();
  });
  window.addEventListener('focus', () => {
    clearBlurPauseTimer();
    clearBlurPausedForPopup();
    scheduleResumeCheck();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearBlurPauseTimer();
      clearResumeTimers();
      pauseAllVideos('hidden');
    } else {
      if (safeHasFocus()) clearBlurPauseTimer();
      scheduleResumeCheck();
      healLayoutIfActive();
      requestSettings();
    }
  });
  document.addEventListener('leavepictureinpicture', (e) => {
    if (isVideo(e.target)) maybePauseIfInactive(e.target);
  });

  const emitMeterFrame = (frame) => {
    if (!frame || typeof frame !== 'object') return;
    try { window.dispatchEvent(new CustomEvent(EVT_METER, { detail: JSON.stringify(frame) })); } catch (_) {}
  };

  const hasPlayingCorsUnsafeVideo = () => {
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (!isVideo(v) || v.paused || v.ended || isGif(v)) continue;
      const src = v.currentSrc || v.src || '';
      if (!src) continue;
      if (src.startsWith('data:')) continue;
      if (src.startsWith('blob:')) {
        if (!src.startsWith(`blob:${window.location.origin}/`)) return true;
        continue;
      }
      const co = v.crossOrigin || (v.getAttribute && v.getAttribute('crossorigin'));
      if (co === 'anonymous' || co === 'use-credentials') continue;
      try {
        const u = new URL(src, window.location.href);
        if (u.origin !== window.location.origin) return true;
      } catch (_) {}
    }
    return false;
  };

  const buildFallbackMeterFrame = () => {
    let status = 'idle';
    if (!settings.enabled) status = 'bypass';
    else if (settings.muted) status = 'muted';
    else if (hasPlayingCorsUnsafeVideo()) status = 'cors';
    else if (!hasActivation()) status = 'locked';
    const rawTargetDb = settings.limiterEnabled
      ? Math.min(settings.boostFloor, settings.limiterCeiling - 4)
      : settings.boostFloor;
    const targetDb = Math.round(rawTargetDb * 10) / 10;
    return {
      status,
      active: false,
      inputRmsDb: -140,
      outputRmsDb: -140,
      outputPeakDb: -140,
      agcGainDb: 0,
      limiterGrDb: 0,
      boostEnabled: settings.boostEnabled,
      boostFloor: settings.boostFloor,
      targetDb,
      ceilingDb: settings.limiterCeiling,
      limiterEnabled: settings.limiterEnabled,
      limiterMode: settings.limiterMode,
      leveling: settings.audioLeveling,
      enabled: settings.enabled,
    };
  };

  const handleMeterSub = (active) => {
    if (!TOP_FRAME) return;
    const on = Boolean(active);
    popupOpen = on;
    if (on) {
      clearBlurPauseTimer();
      resumeBlurPausedForPopup();
    } else if (settings.enabled && settings.pauseOnBlur && !safeHasFocus()) {
      scheduleBlurPause();
    }
    const lvl = getLeveler();
    if (lvl && typeof lvl.setMetering === 'function') {
      lvl.setMetering(on, emitMeterFrame);
      if (on) {
        let hasManaged = false;
        if (typeof lvl.isManaged === 'function') {
          const vids = document.getElementsByTagName('video');
          for (let i = 0; i < vids.length; i++) {
            if (lvl.isManaged(vids[i])) { hasManaged = true; break; }
          }
        }
        if (!hasManaged) {
          if (settings.enabled && settings.audioLeveling && typeof lvl.tryAutoStart === 'function') {
            lvl.tryAutoStart();
          }
          emitMeterFrame(buildFallbackMeterFrame());
        }
      }
    } else if (on) {
      emitMeterFrame(buildFallbackMeterFrame());
    }
  };

  window.addEventListener(EVT_METER_SUB, (e) => {
    try {
      const msg = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!msg || typeof msg !== 'object') return;
      handleMeterSub(msg.active);
    } catch (_) {}
  });

  // Ultra-fast live slider preview (1 CSS var write or O(1) worklet update, zero storage IPC!)
  window.addEventListener(EVT_PREVIEW, (e) => {
    try {
      const p = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!p || typeof p !== 'object') return;
      if (p.feedScale !== undefined) {
        const prevScale = settings.feedScale;
        const nextScale = normalizeScale(p.feedScale);
        settings.feedScale = nextScale;
        if (TOP_FRAME && settings.enabled && prevScale > 100 && nextScale > 100 && taggedRoot && taggedRoot.isConnected) {
          const nextW = `${Math.round(6 * nextScale)}px`;
          if (lastFeedWidthCss !== nextW) {
            lastFeedWidthCss = nextW;
            document.documentElement.style.setProperty('--xvol-feed-w', nextW);
          }
          const nextScaleCss = String(nextScale / 100);
          if (lastFeedScaleCss !== nextScaleCss) {
            lastFeedScaleCss = nextScaleCss;
            document.documentElement.style.setProperty('--xvol-feed-scale', nextScaleCss);
          }
        } else {
          syncLayoutCss();
        }
      }
      const hasVolOrRouting = (
        p.volume !== undefined ||
        p.muted !== undefined ||
        p.audioLeveling !== undefined
      );
      const hasDynamics = (
        p.boostEnabled !== undefined ||
        p.boostFloor !== undefined ||
        p.lowBoost !== undefined ||
        p.limiterEnabled !== undefined ||
        p.limiterMode !== undefined ||
        p.limiterCeiling !== undefined
      );
      if (hasVolOrRouting || hasDynamics) {
        const wasToolMuted = isToolMuted();
        if (p.volume !== undefined) settings.volume = clampVol(p.volume);
        if (p.muted !== undefined) settings.muted = Boolean(p.muted);
        if (p.audioLeveling !== undefined) settings.audioLeveling = Boolean(p.audioLeveling);
        if (p.boostEnabled !== undefined) settings.boostEnabled = Boolean(p.boostEnabled);
        if (p.boostFloor !== undefined) settings.boostFloor = normalizeBoostFloor(p.boostFloor);
        else if (p.lowBoost !== undefined && p.boostEnabled === undefined) {
          settings.boostEnabled = Number(p.lowBoost) > 0;
          settings.boostFloor = migrateLegacyBoostFloor(p.lowBoost);
        }
        if (p.limiterEnabled !== undefined) settings.limiterEnabled = Boolean(p.limiterEnabled);
        else if (String(p.limiterMode || '').toLowerCase() === 'off') settings.limiterEnabled = false;
        if (p.limiterMode !== undefined && String(p.limiterMode).toLowerCase() !== 'off') {
          settings.limiterMode = normalizeLimiterMode(p.limiterMode);
        }
        if (p.limiterCeiling !== undefined) settings.limiterCeiling = normalizeLimiterCeiling(p.limiterCeiling);
        configureLeveler();
        const nowToolMuted = isToolMuted();
        const captionsFlip = wasToolMuted !== nowToolMuted && settings.captionsOnMute;
        if (hasVolOrRouting) applyAllVideos(!settings.muted, !captionsFlip);
        if (captionsFlip) {
          syncAllVideoCaptions(!nowToolMuted);
        }
      }
    } catch (_) {}
  });

  window.addEventListener(EVT_SETTINGS, (e) => {
    try {
      const next = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!next || typeof next !== 'object') return;
      receivedSettings = true;
      stopReadyRetries();
      const fromPopup = Boolean(next._fromPopup);
      const prev = settings;
      const wasToolMuted = isToolMuted();
      const wasCaptionsActive = isCaptionsOnMuteActive();
      let workletChanged = false;
      if (isValidWorkletUrl(next._workletUrl) && next._workletUrl !== workletUrl) {
        workletUrl = next._workletUrl;
        workletChanged = true;
      }

      const nextBoostEnabled = next.boostEnabled !== undefined
        ? Boolean(next.boostEnabled)
        : (next.lowBoost !== undefined ? Number(next.lowBoost) > 0 : prev.boostEnabled);
      const nextBoostFloor = next.boostFloor !== undefined
        ? normalizeBoostFloor(next.boostFloor)
        : (next.lowBoost !== undefined ? migrateLegacyBoostFloor(next.lowBoost) : prev.boostFloor);
      const nextLimiterEnabled = next.limiterEnabled !== undefined
        ? Boolean(next.limiterEnabled)
        : (String(next.limiterMode || '').toLowerCase() === 'off' ? false : prev.limiterEnabled);

      settings = {
        enabled: next.enabled !== undefined ? Boolean(next.enabled) : prev.enabled,
        volume: next.volume !== undefined ? clampVol(next.volume) : prev.volume,
        muted: next.muted !== undefined ? Boolean(next.muted) : prev.muted,
        audioLeveling: next.audioLeveling !== undefined ? Boolean(next.audioLeveling) : prev.audioLeveling,
        boostEnabled: nextBoostEnabled,
        boostFloor: nextBoostFloor,
        limiterEnabled: nextLimiterEnabled,
        limiterMode: next.limiterMode !== undefined && String(next.limiterMode).toLowerCase() !== 'off'
          ? normalizeLimiterMode(next.limiterMode)
          : prev.limiterMode,
        limiterCeiling: next.limiterCeiling !== undefined ? normalizeLimiterCeiling(next.limiterCeiling) : prev.limiterCeiling,
        syncFromPlayer: next.syncFromPlayer !== undefined ? Boolean(next.syncFromPlayer) : prev.syncFromPlayer,
        alwaysUnmuteNew: next.alwaysUnmuteNew !== undefined ? Boolean(next.alwaysUnmuteNew) : prev.alwaysUnmuteNew,
        captionsOnMute: next.captionsOnMute !== undefined ? Boolean(next.captionsOnMute) : prev.captionsOnMute,
        hideDuplicateControls: next.hideDuplicateControls !== undefined ? Boolean(next.hideDuplicateControls) : prev.hideDuplicateControls,
        hideSidebar: next.hideSidebar !== undefined ? Boolean(next.hideSidebar) : prev.hideSidebar,
        pauseOnBlur: next.pauseOnBlur !== undefined ? Boolean(next.pauseOnBlur) : prev.pauseOnBlur,
        resumeOnReturn: next.resumeOnReturn !== undefined ? Boolean(next.resumeOnReturn) : prev.resumeOnReturn,
        quality: next.quality !== undefined ? normalizeQuality(next.quality) : prev.quality,
        feedScale: next.feedScale !== undefined || next.feedWidth !== undefined
          ? normalizeScale(next.feedScale, next.feedWidth)
          : prev.feedScale,
      };

      const layoutChanged =
        settings.enabled !== prev.enabled ||
        settings.hideDuplicateControls !== prev.hideDuplicateControls ||
        settings.hideSidebar !== prev.hideSidebar ||
        settings.feedScale !== prev.feedScale;

      const netChanged =
        settings.enabled !== prev.enabled ||
        settings.quality !== prev.quality;

      const audioChanged =
        settings.enabled !== prev.enabled ||
        settings.audioLeveling !== prev.audioLeveling ||
        settings.boostEnabled !== prev.boostEnabled ||
        Math.abs(settings.boostFloor - prev.boostFloor) > 0.001 ||
        settings.limiterEnabled !== prev.limiterEnabled ||
        settings.limiterMode !== prev.limiterMode ||
        Math.abs(settings.limiterCeiling - prev.limiterCeiling) > 0.001 ||
        Math.abs(settings.volume - prev.volume) > 0.005 ||
        settings.muted !== prev.muted;

      if (layoutChanged) {
        tagAttempts = 0;
        syncLayoutCss();
      }
      if (!settings.enabled || !settings.pauseOnBlur || !settings.resumeOnReturn) {
        clearAutoPaused();
        clearResumeTimers();
      }
      if (!settings.enabled || !settings.pauseOnBlur) {
        clearBlurPauseTimer();
        clearBlurPausedForPopup();
        clearResumeTimers();
      } else if (shouldBlockPlay()) {
        clearBlurPauseTimer();
        clearResumeTimers();
        pauseAllVideos(document.hidden ? 'hidden' : 'blur');
      }
      if (netChanged) syncNetworkHooks();
      const nowToolMuted = isToolMuted();
      const nowCaptionsActive = isCaptionsOnMuteActive();
      const captionsTransition =
        (nowCaptionsActive && !wasCaptionsActive) ||
        (wasCaptionsActive && !nowCaptionsActive) ||
        (wasToolMuted && !nowToolMuted && settings.captionsOnMute);
      if (audioChanged) {
        if (fromPopup && !settings.muted) {
          const vids = document.getElementsByTagName('video');
          for (let i = 0; i < vids.length; i++) perVideoMuted.delete(vids[i]);
        }
        configureLeveler();
        applyAllVideos(true, !captionsTransition);
      } else if (workletChanged) {
        configureLeveler();
      }
      if (nowCaptionsActive && !wasCaptionsActive) {
        syncAllVideoCaptions(false);
      } else if (wasCaptionsActive && !nowCaptionsActive) {
        syncAllVideoCaptions(true);
      } else if (wasToolMuted && !nowToolMuted && settings.captionsOnMute) {
        syncAllVideoCaptions(true);
      }
    } catch (_) {}
  });

  requestSettings();
  const readyDelays = [80, 250, 700, 1500];
  for (let i = 0; i < readyDelays.length; i++) {
    readyRetryTimers.push(setTimeout(() => {
      if (!receivedSettings) requestSettings();
    }, readyDelays[i]));
  }
})();

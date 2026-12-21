// ==UserScript==
// @name         X.com Consistent Volume & Quality
// @namespace    https://x.com/
// @version      1.1.0
// @description  Ultra-light consistent volume, auto-unmute, duplicate-controls fix, and video quality presets for X.com.
// @match        https://x.com/*
// @match        https://*.x.com/*
// @match        https://twitter.com/*
// @match        https://*.twitter.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// ==/UserScript==

(() => {
  'use strict';

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (pageWin.__X_CONSISTENT_VOLUME_INSTALLED__) return;
  pageWin.__X_CONSISTENT_VOLUME_INSTALLED__ = true;

  const STORAGE_KEY = 'xConsistentVolumeSettings';
  const VALID_QUALITIES = ['auto', 'highest', '1080', '720', '480', '360'];
  const DEFAULTS = {
    enabled: true,
    volume: 0.7,
    muted: false,
    syncFromPlayer: true,
    alwaysUnmuteNew: true,
    hideDuplicateControls: true,
    quality: 'auto',
    feedWidth: 600,
  };

  const clampVol = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 100) / 100)) : DEFAULTS.volume;
  };

  const clampFeedW = (w) => {
    const n = Number(w);
    return Number.isFinite(n) ? Math.min(1200, Math.max(600, Math.round(n / 10) * 10)) : DEFAULTS.feedWidth;
  };

  const normalize = (raw) => {
    const o = raw && typeof raw === 'object' ? raw : {};
    const q = String(o.quality);
    return {
      enabled: o.enabled !== undefined ? Boolean(o.enabled) : DEFAULTS.enabled,
      volume: o.volume !== undefined ? clampVol(o.volume) : DEFAULTS.volume,
      muted: o.muted !== undefined ? Boolean(o.muted) : DEFAULTS.muted,
      syncFromPlayer: o.syncFromPlayer !== undefined ? Boolean(o.syncFromPlayer) : DEFAULTS.syncFromPlayer,
      alwaysUnmuteNew: o.alwaysUnmuteNew !== undefined ? Boolean(o.alwaysUnmuteNew) : DEFAULTS.alwaysUnmuteNew,
      hideDuplicateControls: o.hideDuplicateControls !== undefined ? Boolean(o.hideDuplicateControls) : DEFAULTS.hideDuplicateControls,
      quality: VALID_QUALITIES.includes(q) ? q : DEFAULTS.quality,
      feedWidth: o.feedWidth !== undefined ? clampFeedW(o.feedWidth) : DEFAULTS.feedWidth,
    };
  };

  const exportFn = (fn) => {
    if (typeof exportFunction === 'function') {
      try { return exportFunction(fn, pageWin); } catch (_) { return fn; }
    }
    return fn;
  };

  let settings = (() => {
    try {
      if (typeof GM_getValue === 'function') return normalize(GM_getValue(STORAGE_KEY, DEFAULTS));
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? normalize(JSON.parse(raw)) : { ...DEFAULTS };
    } catch (_) {
      return { ...DEFAULTS };
    }
  })();

  let saveTimer = null;
  let panelHost = null;
  let panelRender = null;

  const saveImmediate = (next) => {
    settings = normalize(next);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(STORAGE_KEY, settings);
      else localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (_) {}
    if (panelRender) panelRender();
  };

  const saveDebounced = (patch) => {
    settings = normalize({ ...settings, ...patch });
    if (panelRender) panelRender();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveImmediate(settings);
    }, 150);
  };

  // =========================================================================
  // Core HTMLMediaElement prototype hooks (zero MutationObserver overhead)
  // =========================================================================
  const MediaProto = pageWin.HTMLMediaElement && pageWin.HTMLMediaElement.prototype;
  if (!MediaProto) return;

  const volDesc = Object.getOwnPropertyDescriptor(MediaProto, 'volume');
  const mutDesc = Object.getOwnPropertyDescriptor(MediaProto, 'muted');
  const ctlDesc = Object.getOwnPropertyDescriptor(MediaProto, 'controls');
  const origPlay = MediaProto.play;
  if (!volDesc || !mutDesc || !volDesc.set || !mutDesc.set) return;

  const origVolGet = volDesc.get;
  const origVolSet = volDesc.set;
  const origMutGet = mutDesc.get;
  const origMutSet = mutDesc.set;
  const origCtlGet = ctlDesc && ctlDesc.get;
  const origCtlSet = ctlDesc && ctlDesc.set;

  let autoplayUnlocked = false;
  let waitingForGesture = false;
  let internalDepth = 0;

  const videoMeta = new WeakMap();
  const perVideoMuted = new WeakSet();
  const gesture = { kind: null, video: null, time: 0, dragging: false };

  const isVideo = (el) => Boolean(el && el.tagName === 'VIDEO');
  const isGif = (v) => {
    const s = v.currentSrc || v.src || '';
    return s.includes('tweet_video');
  };

  const getMeta = (v) => {
    let m = videoMeta.get(v);
    const now = performance.now();
    const s = v.currentSrc || v.src || '';
    if (!m) {
      m = { seen: now, src: s, srcAt: now, syncAt: 0, probed: false };
      videoMeta.set(v, m);
    } else if (s && m.src && s !== m.src) {
      m.src = s;
      m.srcAt = now;
      m.probed = false;
      perVideoMuted.delete(v);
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
    const ua = pageWin.navigator && pageWin.navigator.userActivation;
    if (ua && ua.hasBeenActive) {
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
        try { v.dispatchEvent(new pageWin.Event('volumechange')); } catch (_) {}
      }
    });
  };

  // Pure CSS hides duplicate native controls & controls feed width with zero JS/layout cost
  const syncControlsStyle = () => {
    const root = document.documentElement;
    if (!root) return;
    if (settings.enabled && settings.hideDuplicateControls) {
      root.setAttribute('data-xvol-hide-ctl', '1');
    } else {
      root.removeAttribute('data-xvol-hide-ctl');
    }

    const fw = clampFeedW(settings.feedWidth);
    if (settings.enabled && fw > 600) {
      root.setAttribute('data-xvol-feed-w', '1');
      root.style.setProperty('--xvol-feed-w', `${fw}px`);
    } else {
      root.removeAttribute('data-xvol-feed-w');
      root.style.removeProperty('--xvol-feed-w');
    }

    if (!document.getElementById('xvol-ctl-style')) {
      const st = document.createElement('style');
      st.id = 'xvol-ctl-style';
      st.textContent =
        'html[data-xvol-hide-ctl="1"] [data-testid="videoPlayer"] video:not(:fullscreen)::-webkit-media-controls,' +
        'html[data-xvol-hide-ctl="1"] [data-testid="videoPlayer"] video:not(:fullscreen)::-webkit-media-controls-enclosure,' +
        'html[data-xvol-hide-ctl="1"] [data-testid="videoComponent"] video:not(:fullscreen)::-webkit-media-controls,' +
        'html[data-xvol-hide-ctl="1"] [data-testid="videoComponent"] video:not(:fullscreen)::-webkit-media-controls-enclosure' +
        '{display:none!important;opacity:0!important;pointer-events:none!important;}' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div:has([data-testid="primaryColumn"]),' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div > div:has(> [data-testid="primaryColumn"])' +
        '{width:min(calc(var(--xvol-feed-w) + 380px),calc(100vw - 290px))!important;max-width:calc(100vw - 290px)!important;}' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div:has([data-testid="primaryColumn"]):not(:has([data-testid="sidebarColumn"])),' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div > div:has(> [data-testid="primaryColumn"]):not(:has(> [data-testid="sidebarColumn"]))' +
        '{width:min(var(--xvol-feed-w),calc(100vw - 96px))!important;max-width:calc(100vw - 96px)!important;}' +
        '@media (max-width:1280px){' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div:has([data-testid="primaryColumn"]),' +
        'html[data-xvol-feed-w="1"] main[role="main"] > div > div:has(> [data-testid="primaryColumn"])' +
        '{width:min(calc(var(--xvol-feed-w) + 380px),calc(100vw - 96px))!important;max-width:calc(100vw - 96px)!important;}}' +
        'html[data-xvol-feed-w="1"] [data-testid="primaryColumn"]' +
        '{max-width:var(--xvol-feed-w)!important;width:100%!important;}' +
        'html[data-xvol-feed-w="1"] [data-testid="primaryColumn"] > div,' +
        'html[data-xvol-feed-w="1"] [data-testid="primaryColumn"] .r-1ye8kvj' +
        '{max-width:var(--xvol-feed-w)!important;}' +
        'html[data-xvol-feed-w="1"] [data-testid="sidebarColumn"]{flex-shrink:0!important;}' +
        'html[data-xvol-feed-w="1"] [data-testid="primaryColumn"] [data-testid="videoComponent"],' +
        'html[data-xvol-feed-w="1"] [data-testid="primaryColumn"] [data-testid="tweetPhoto"]' +
        '{max-height:78vh!important;}';
      (document.head || root).appendChild(st);
    }
  };

  const stripControls = (v) => {
    if (!settings.enabled || !settings.hideDuplicateControls) return;
    if (!v.hasAttribute('controls') && (!origCtlGet || !origCtlGet.call(v))) return;
    if (!v.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]')) return;
    internalDepth++;
    try {
      if (origCtlSet) origCtlSet.call(v, false);
      v.removeAttribute('controls');
    } finally {
      internalDepth--;
    }
  };

  const applyToVideo = (v, probe = false) => {
    if (!settings.enabled || !isVideo(v)) return;
    stripControls(v);
    if (isGif(v)) return;

    const m = getMeta(v);
    const targetVol = settings.volume;
    const shouldMute = settings.muted || perVideoMuted.has(v);

    internalDepth++;
    try {
      let changed = false;
      if (Math.abs(origVolGet.call(v) - targetVol) > 0.005) {
        origVolSet.call(v, targetVol);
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
                  origPlay.call(v).catch(() => {});
                  if (panelRender) panelRender();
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
            if (panelRender) panelRender();
          }).catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              waitingForGesture = true;
              internalDepth++;
              try { origMutSet.call(v, true); } finally { internalDepth--; }
              origPlay.call(v).catch(() => {});
              if (panelRender) panelRender();
            }
          });
        }
      }

      if (changed) syncUi(v);
    } finally {
      internalDepth--;
    }
  };

  const applyAll = (probe = false) => {
    syncControlsStyle();
    if (!settings.enabled) return;
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) applyToVideo(vids[i], probe);
  };

  const isGestureFor = (v, kinds, maxMs) => {
    if (!gesture.kind || !kinds.includes(gesture.kind)) return false;
    if (!gesture.dragging && performance.now() - gesture.time > maxMs) return false;
    return !gesture.video || gesture.video === v;
  };

  Object.defineProperty(MediaProto, 'volume', {
    configurable: true,
    enumerable: volDesc.enumerable,
    get: exportFn(function volumeGetter() { return origVolGet.call(this); }),
    set: exportFn(function volumeSetter(value) {
      if (internalDepth > 0 || !settings.enabled || !isVideo(this) || isGif(this)) {
        return origVolSet.call(this, value);
      }
      const next = clampVol(value);
      getMeta(this);

      if (isGestureFor(this, ['slider', 'native', 'key-vol'], 450)) {
        origVolSet.call(this, next);
        if (settings.syncFromPlayer) {
          const patch = {};
          if (Math.abs(settings.volume - next) > 0.005) patch.volume = next;
          if (next > 0) {
            perVideoMuted.delete(this);
            if (settings.muted) patch.muted = false;
          }
          if (patch.volume !== undefined || patch.muted !== undefined) saveDebounced(patch);
        }
        return;
      }

      const target = settings.volume;
      if (Math.abs(origVolGet.call(this) - target) > 0.005) origVolSet.call(this, target);
      if (Math.abs(next - target) > 0.005) syncUi(this);
    }),
  });

  Object.defineProperty(MediaProto, 'muted', {
    configurable: true,
    enumerable: mutDesc.enumerable,
    get: exportFn(function mutedGetter() { return origMutGet.call(this); }),
    set: exportFn(function mutedSetter(value) {
      const next = Boolean(value);
      if (internalDepth > 0 || !settings.enabled || !isVideo(this) || isGif(this)) {
        return origMutSet.call(this, next);
      }
      getMeta(this);

      const isToggle = isGestureFor(this, ['button', 'native', 'key-mute'], 250) &&
        (gesture.kind !== 'button' || isSettled(this));
      const isSlider = isGestureFor(this, ['slider'], 450);

      if (isToggle || isSlider) {
        origMutSet.call(this, next);
        if (next) {
          if (settings.alwaysUnmuteNew && !settings.muted) perVideoMuted.add(this);
          else if (settings.syncFromPlayer && !settings.muted) saveDebounced({ muted: true });
        } else {
          perVideoMuted.delete(this);
          if (!isSlider && Math.abs(origVolGet.call(this) - settings.volume) > 0.005) {
            internalDepth++;
            try { origVolSet.call(this, settings.volume); } finally { internalDepth--; }
            syncUi(this);
          }
          if (settings.syncFromPlayer && settings.muted) saveDebounced({ muted: false });
        }
        return;
      }

      if (settings.muted || perVideoMuted.has(this)) {
        if (!origMutGet.call(this)) origMutSet.call(this, true);
        if (!next) syncUi(this);
        return;
      }

      if (hasActivation()) {
        if (origMutGet.call(this)) origMutSet.call(this, false);
        if (next) syncUi(this);
      } else {
        origMutSet.call(this, next);
      }
    }),
  });

  if (origCtlGet && origCtlSet) {
    Object.defineProperty(MediaProto, 'controls', {
      configurable: true,
      enumerable: ctlDesc.enumerable,
      get: exportFn(function controlsGetter() { return origCtlGet.call(this); }),
      set: exportFn(function controlsSetter(value) {
        if (
          internalDepth === 0 && value && settings.enabled && settings.hideDuplicateControls &&
          isVideo(this) && this.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]')
        ) {
          return origCtlSet.call(this, false);
        }
        return origCtlSet.call(this, Boolean(value));
      }),
    });
  }

  MediaProto.play = exportFn(function playPatched(...args) {
    if (settings.enabled && isVideo(this)) applyToVideo(this, false);
    return origPlay.apply(this, args);
  });

  // =========================================================================
  // Ultra-fast HLS .m3u8 Quality Selector (hardware-friendly codec priority)
  // =========================================================================
  const textDecoder = new TextDecoder();
  const textEncoder = new TextEncoder();

  const codecRank = (codecs) => {
    if (!codecs) return 2;
    const c = codecs.toLowerCase();
    // Strongly prefer hardware-accelerated H.264 (avc1) to prevent CPU decode lag on Max
    if (c.includes('avc1') || c.includes('avc3')) return 3;
    if (c.includes('vp09') || c.includes('vp9')) return 2;
    if (c.includes('hvc1') || c.includes('hev1')) return 1;
    if (c.includes('av01')) return 0;
    return 2;
  };

  const rewritePlaylist = (text, preset) => {
    if (!text || preset === 'auto' || !text.includes('#EXT-X-STREAM-INF')) return text;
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

        const bw = line.match(/BANDWIDTH=(\d+)/i);
        const res = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const cod = line.match(/CODECS="([^"]+)"/i);
        const w = res ? Number(res[1]) : 0;
        const h = res ? Number(res[2]) : 0;
        const idx = variants.length;

        variants.push({
          idx,
          short: w && h ? Math.min(w, h) : 0,
          bw: bw ? Number(bw[1]) : 0,
          cRank: codecRank(cod ? cod[1] : ''),
        });
        lineOwner.set(i, idx);
        lineOwner.set(uriIdx, idx);
      }

      if (variants.length < 2) return text;

      // Prefer hardware-accelerated variants when selecting at the target resolution
      const pickBestFrom = (list) => {
        if (list.length === 1) return list[0];
        const maxShort = Math.max(...list.map((v) => v.short));
        const atTopRes = maxShort > 0 ? list.filter((v) => v.short >= maxShort * 0.96) : list;
        atTopRes.sort((a, b) => (b.cRank - a.cRank) || (b.bw - a.bw));
        return atTopRes[0];
      };

      let chosen;
      if (preset === 'highest') {
        chosen = pickBestFrom(variants);
      } else {
        const cap = Number(preset) * 1.08;
        const under = variants.filter((v) => v.short > 0 && v.short <= cap);
        if (under.length > 0) {
          chosen = pickBestFrom(under);
        } else {
          const sorted = [...variants].sort((a, b) => (a.short - b.short) || (b.cRank - a.cRank) || (a.bw - b.bw));
          chosen = sorted[0];
        }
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

  // O(1) fast-path fetch hook (zero allocations on non-.m3u8 requests)
  if (typeof pageWin.fetch === 'function') {
    const origFetch = pageWin.fetch.bind(pageWin);
    pageWin.fetch = exportFn(function fetchPatched(input, init) {
      if (!settings.enabled || settings.quality === 'auto') return origFetch(input, init);
      const url = typeof input === 'string' ? input : (input && input.url);
      if (!url || !url.includes('.m3u8')) return origFetch(input, init);

      const p = origFetch(input, init);
      return new pageWin.Promise((resolve, reject) => {
        p.then((res) => {
          if (!res || !res.ok) return resolve(res);
          res.clone().text().then((text) => {
            const rewritten = rewritePlaylist(text, settings.quality);
            if (rewritten === text) return resolve(res);
            // Strip stale content-length / content-encoding to prevent Shaka/browser stalls
            const headers = new pageWin.Headers(res.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            const nextRes = new pageWin.Response(rewritten, {
              status: res.status,
              statusText: res.statusText,
              headers,
            });
            try { Object.defineProperty(nextRes, 'url', { value: res.url }); } catch (_) {}
            resolve(nextRes);
          }).catch(() => resolve(res));
        }, reject);
      });
    });
  }

  // O(1) fast-path XHR hook (only tracks .m3u8 URLs; zero work on video segments or API JSON)
  const XHRProto = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype;
  if (XHRProto) {
    const origOpen = XHRProto.open;
    const textDesc = Object.getOwnPropertyDescriptor(XHRProto, 'responseText');
    const respDesc = Object.getOwnPropertyDescriptor(XHRProto, 'response');
    const m3u8Xhrs = new WeakSet();
    const xhrCache = new WeakMap();

    XHRProto.open = exportFn(function openPatched(method, url, ...rest) {
      if (typeof url === 'string' && url.includes('.m3u8')) {
        m3u8Xhrs.add(this);
        xhrCache.delete(this);
      } else {
        m3u8Xhrs.delete(this);
      }
      return origOpen.call(this, method, url, ...rest);
    });

    const getRewrittenXhr = (xhr, asText) => {
      if (!settings.enabled || settings.quality === 'auto' || !m3u8Xhrs.has(xhr) || xhr.readyState !== 4) {
        return null;
      }
      const cached = xhrCache.get(xhr);
      if (cached && cached.q === settings.quality) return asText ? cached.t : cached.v;

      const rt = xhr.responseType || '';
      if (asText || rt === '' || rt === 'text') {
        if (!textDesc || !textDesc.get) return null;
        const raw = textDesc.get.call(xhr);
        if (typeof raw !== 'string' || !raw.includes('#EXT-X-STREAM-INF')) return null;
        const rw = rewritePlaylist(raw, settings.quality);
        xhrCache.set(xhr, { q: settings.quality, t: rw, v: rw });
        return rw;
      }
      if (rt === 'arraybuffer' && respDesc && respDesc.get) {
        const buf = respDesc.get.call(xhr);
        if (!(buf instanceof pageWin.ArrayBuffer) && !(buf instanceof ArrayBuffer)) return null;
        const raw = textDecoder.decode(buf);
        if (!raw.includes('#EXT-X-STREAM-INF')) return null;
        const rw = rewritePlaylist(raw, settings.quality);
        const enc = textEncoder.encode(rw).buffer;
        xhrCache.set(xhr, { q: settings.quality, t: rw, v: enc });
        return enc;
      }
      return null;
    };

    if (textDesc && textDesc.get) {
      Object.defineProperty(XHRProto, 'responseText', {
        configurable: true,
        enumerable: textDesc.enumerable,
        get: exportFn(function responseTextGetter() {
          const rw = getRewrittenXhr(this, true);
          return rw !== null ? rw : textDesc.get.call(this);
        }),
      });
    }
    if (respDesc && respDesc.get) {
      Object.defineProperty(XHRProto, 'response', {
        configurable: true,
        enumerable: respDesc.enumerable,
        get: exportFn(function responseGetter() {
          const rw = getRewrittenXhr(this, false);
          return rw !== null ? rw : respDesc.get.call(this);
        }),
      });
    }
  }

  // =========================================================================
  // Lightweight user-gesture detection (no idle mousemove listeners!)
  // =========================================================================
  const looksLikeSlider = (el) => {
    if (!el || el.nodeType !== 1) return false;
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
    if (!target || target.nodeType !== 1) return { kind: null, video: null };
    if (panelHost && (target === panelHost || panelHost.contains(target))) return { kind: null, video: null };

    const container = target.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
    const video = container ? container.querySelector('video') : (target.tagName === 'VIDEO' ? target : null);

    if (video && target === video && video.controls) return { kind: 'native', video };
    if (looksLikeSlider(target)) return { kind: 'slider', video: video || null };
    if (!video) return { kind: null, video: null };

    const btn = target.closest('button, [role="button"]');
    if (btn && container && container.contains(btn)) {
      const br = btn.getBoundingClientRect();
      const vr = video.getBoundingClientRect();
      if (!(vr.width > 0 && vr.height > 0 && br.width >= vr.width * 0.7 && br.height >= vr.height * 0.7)) {
        return { kind: 'button', video };
      }
    }
    return { kind: null, video: null };
  };

  const unlockOnGesture = () => {
    if (autoplayUnlocked) return;
    autoplayUnlocked = true;
    if (waitingForGesture) {
      waitingForGesture = false;
      applyAll(false);
      if (panelRender) panelRender();
    } else {
      const vids = document.getElementsByTagName('video');
      for (let i = 0; i < vids.length; i++) {
        if (!vids[i].paused && !isGif(vids[i])) applyToVideo(vids[i], false);
      }
    }
  };

  // Attach move/up listeners ONLY while actively dragging a volume slider
  const onDragMove = () => {
    gesture.time = performance.now();
  };
  const onDragEnd = () => {
    pageWin.removeEventListener('pointermove', onDragMove, true);
    pageWin.removeEventListener('pointerup', onDragEnd, true);
    pageWin.removeEventListener('pointercancel', onDragEnd, true);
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

  pageWin.addEventListener('pointerdown', (e) => {
    unlockOnGesture();
    const { kind, video } = classifyTarget(e.target);
    if (!kind) {
      gesture.dragging = false;
      return;
    }
    gesture.kind = kind;
    gesture.video = video;
    gesture.time = performance.now();
    if (kind === 'slider' || kind === 'native') {
      gesture.dragging = true;
      pageWin.addEventListener('pointermove', onDragMove, true);
      pageWin.addEventListener('pointerup', onDragEnd, true);
      pageWin.addEventListener('pointercancel', onDragEnd, true);
    }
  }, true);

  pageWin.addEventListener('click', (e) => {
    unlockOnGesture();
    const { kind, video } = classifyTarget(e.target);
    if (kind) {
      gesture.kind = kind;
      gesture.video = video;
      gesture.time = performance.now();
      gesture.dragging = false;
    }
  }, true);

  pageWin.addEventListener('keydown', (e) => {
    unlockOnGesture();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && t.nodeType === 1 && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'm') {
      gesture.kind = 'key-mute';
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

  // Minimal media event hooks (3 events total, capture phase)
  document.addEventListener('loadstart', (e) => {
    if (!isVideo(e.target)) return;
    const m = getMeta(e.target);
    m.srcAt = performance.now();
    m.probed = false;
    perVideoMuted.delete(e.target);
    applyToVideo(e.target, false);
  }, true);

  document.addEventListener('play', (e) => {
    if (isVideo(e.target)) applyToVideo(e.target, false);
  }, true);

  document.addEventListener('playing', (e) => {
    if (isVideo(e.target)) applyToVideo(e.target, true);
  }, true);

  if (document.documentElement) syncControlsStyle();
  else document.addEventListener('DOMContentLoaded', () => applyAll(false), { once: true });

  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(STORAGE_KEY, (_n, _o, next, remote) => {
      if (!remote) return;
      settings = normalize(next);
      if (!settings.muted) {
        const vids = document.getElementsByTagName('video');
        for (let i = 0; i < vids.length; i++) perVideoMuted.delete(vids[i]);
      }
      applyAll(true);
      if (panelRender) panelRender();
    });
  }

  // =========================================================================
  // On-demand Apple/X Minimal Frosted Sheet (zero DOM cost while browsing)
  // =========================================================================
  let onEscClose = null;

  const closePanel = () => {
    if (!panelHost) return;
    const host = panelHost;
    panelHost = null;
    panelRender = null;
    if (onEscClose) {
      pageWin.removeEventListener('keydown', onEscClose, true);
      onEscClose = null;
    }
    const bg = host.shadowRoot && host.shadowRoot.getElementById('bg');
    if (bg) {
      bg.classList.add('is-closing');
      setTimeout(() => host.remove(), 180);
    } else {
      host.remove();
    }
  };

  const rubberband = (over, dim, c = 0.22) => (over * dim * c) / (dim + c * Math.abs(over));

  const openPanel = () => {
    if (panelHost) { closePanel(); return; }
    if (!document.body) return;

    panelHost = document.createElement('div');
    panelHost.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    const sh = panelHost.attachShadow({ mode: 'open' });

    sh.innerHTML = `<style>
      :host{--spring-ui:cubic-bezier(.22,1,.36,1);--spring-tac:cubic-bezier(.2,.9,.3,1.15);--press:cubic-bezier(.2,0,0,1)}
      @supports (transition-timing-function:linear(0,1)){
        :host{
          --spring-ui:linear(0,.012,.047,.102,.172,.252,.338,.425,.51,.59,.663,.728,.785,.834,.875,.908,.935,.955,.971,.982,.99,.995,.998,1);
          --spring-tac:linear(0,.018,.072,.158,.268,.394,.524,.651,.766,.865,.944,1.003,1.043,1.066,1.074,1.071,1.061,1.046,1.031,1.017,1.006,.999,.995,.994,.996,.998,.999,1);
        }
      }
      *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;user-select:none}
      .bg{position:fixed;inset:0;background:rgba(0,0,0,.52);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px;animation:bgIn 200ms ease both;transition:opacity 170ms ease}
      .bg.is-closing{opacity:0;pointer-events:none}
      .card{width:322px;background:radial-gradient(120% 80% at 100% 0%,rgba(29,155,240,.08),transparent 55%),rgba(10,11,14,.86);backdrop-filter:blur(28px) saturate(180%);color:#eff3f4;border:1px solid rgba(255,255,255,.11);box-shadow:0 24px 64px rgba(0,0,0,.72),inset 0 1px 0 rgba(255,255,255,.14);border-radius:18px;padding:15px;display:flex;flex-direction:column;gap:12px;animation:cardIn 280ms var(--spring-ui) both;transition:transform 170ms ease,opacity 170ms ease}
      .bg.is-closing .card{transform:scale(.96) translateY(6px);opacity:0}
      @keyframes bgIn{from{opacity:0}to{opacity:1}}
      @keyframes cardIn{from{opacity:0;transform:scale(.95) translateY(8px)}to{opacity:1;transform:scale(1) translateY(0)}}
      .hd{display:flex;align-items:center;justify-content:space-between}
      .br{display:flex;align-items:center;gap:9px}
      .mk{width:30px;height:30px;border-radius:9px;background:linear-gradient(180deg,rgba(255,255,255,.1),rgba(255,255,255,.03));border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);display:grid;place-items:center}
      .tt{font-size:15px;font-weight:700;letter-spacing:-.02em}
      .hd-r{display:flex;align-items:center;gap:8px}
      .x{width:28px;height:28px;border-radius:999px;border:1px solid transparent;background:rgba(255,255,255,.06);color:#8b9196;cursor:pointer;display:grid;place-items:center;transition:background 140ms ease,color 140ms ease,transform 320ms var(--spring-tac)}
      .x:hover{background:rgba(255,255,255,.12);color:#eff3f4}
      .x:active{transform:scale(.88);transition:transform 70ms var(--press)}
      .body{display:flex;flex-direction:column;gap:12px;transition:opacity 200ms var(--spring-ui)}
      .body.off{opacity:.36;pointer-events:none}
      .grp{display:flex;flex-direction:column;gap:7px}
      .sh{display:flex;align-items:baseline;justify-content:space-between;padding:0 2px}
      .slb{font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:#71767b}
      .shn{font-size:11px;color:#53585d}
      .vp{position:relative;height:42px;border-radius:13px;background:rgba(255,255,255,.055);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.06);overflow:hidden;cursor:ew-resize;touch-action:none;outline:none;transform:translate3d(var(--rx,0px),0,0) scaleX(var(--rsx,1)) scaleY(var(--rsy,1));transition:transform 360ms var(--spring-tac),border-color 140ms ease}
      .vp.sm{height:36px;border-radius:11px}
      .vp.drag{transition:border-color 100ms ease;border-color:rgba(255,255,255,.22)}
      .vf{position:absolute;inset:0;background:linear-gradient(180deg,#fff 0%,#e4e9ec 100%);transform-origin:left center;transform:scaleX(var(--v,.7));transition:transform 260ms var(--spring-ui),opacity 180ms ease;pointer-events:none}
      .vp.drag .vf{transition:opacity 120ms ease}
      .vp.mut .vf{opacity:.14}
      .vc{position:relative;z-index:1;height:100%;padding:0 12px 0 6px;display:flex;align-items:center;justify-content:space-between;pointer-events:none}
      .mb{pointer-events:auto;width:30px;height:30px;border:none;border-radius:9px;background:none;color:#eff3f4;mix-blend-mode:difference;display:grid;place-items:center;cursor:pointer;transition:transform 340ms var(--spring-tac),opacity 140ms ease}
      .mb:hover{opacity:.8}.mb:active{transform:scale(.84);transition:transform 70ms var(--press)}
      .vp.mut .mb{mix-blend-mode:normal;color:#f4212e}
      .pct{font-size:13px;font-weight:700;letter-spacing:-.01em;font-variant-numeric:tabular-nums;color:#eff3f4;mix-blend-mode:difference}
      .vp.mut .pct{mix-blend-mode:normal;color:#71767b}
      .seg{position:relative;display:grid;padding:3px;border-radius:11px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08)}
      .s4{grid-template-columns:repeat(4,1fr)}.s6{grid-template-columns:repeat(6,1fr)}
      .th{position:absolute;top:3px;left:3px;height:calc(100% - 6px);border-radius:8px;background:#eff3f4;box-shadow:0 2px 8px rgba(0,0,0,.45),inset 0 1px 0 #fff;pointer-events:none;opacity:0;transition:transform 330ms var(--spring-ui),width 330ms var(--spring-ui),opacity 150ms ease}
      .th.vis{opacity:1}.th.na{transition:none!important}
      .sb{position:relative;z-index:1;height:28px;border:none;border-radius:8px;background:none;color:#71767b;font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;cursor:pointer;transition:color 160ms ease,transform 320ms var(--spring-tac)}
      .sb:hover{color:#eff3f4}.sb:active{transform:scale(.93);transition:transform 70ms var(--press)}
      .sb.act{color:#000}
      .list{border-radius:13px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.085);overflow:hidden}
      .row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;cursor:pointer;transition:background 130ms ease}
      .row+.row{border-top:1px solid rgba(255,255,255,.06)}
      .row:hover{background:rgba(255,255,255,.03)}.row:active{background:rgba(255,255,255,.055)}
      .lt{font-size:13px;font-weight:500;color:#eff3f4}.ls{font-size:11px;color:#71767b;margin-top:1px}
      .sw{position:relative;display:inline-flex;width:40px;height:24px;flex-shrink:0;cursor:pointer}
      .sw input{position:absolute;opacity:0;width:0;height:0}
      .st-tr{position:relative;width:100%;height:100%;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.06);transition:background 220ms var(--spring-ui)}
      .st-th{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:999px;background:#eff3f4;box-shadow:0 1px 4px rgba(0,0,0,.45);transition:transform 330ms var(--spring-tac),width 130ms var(--press),background 160ms ease}
      .sw:active .st-th{width:22px}
      .sw input:checked+.st-tr{background:#eff3f4;border-color:transparent}
      .sw input:checked+.st-tr .st-th{background:#000;transform:translate3d(16px,0,0)}
      .sw:active input:checked+.st-tr .st-th{transform:translate3d(12px,0,0)}
      .ft{display:flex;align-items:center;gap:7px;padding:1px 3px 0;font-size:11px;color:#71767b}
      .dot{width:6px;height:6px;border-radius:50%;background:#00ba7c;box-shadow:0 0 8px rgba(0,186,124,.55);flex-shrink:0}
      .dot.w{background:#ffd400;box-shadow:0 0 8px rgba(255,212,0,.5)}
      .dot.o{background:#53585d;box-shadow:none}
      @media (prefers-reduced-motion:reduce){.bg,.card{animation:none!important}.vp,.vf,.mb,.th,.sb,.st-tr,.st-th{transition-duration:100ms!important;transition-timing-function:ease!important}}
      @media (prefers-reduced-transparency:reduce){.card{background:#0b0c0e;backdrop-filter:none}.bg{backdrop-filter:none}}
    </style>
    <div class="bg" id="bg"><div class="card" role="dialog" aria-label="X Audio Settings">
      <div class="hd">
        <div class="br">
          <span class="mk"><svg viewBox="0 0 24 24" width="18" height="18" fill="none"><path d="M3.2 4.5h3.5l4.3 6.2 4.6-6.2h2.1l-5.7 7.6 6 8.4h-3.5l-4.5-6.4-4.9 6.4H3l6-7.9-5.8-8.1Z" fill="currentColor"/><path d="M18.4 9.2a4.2 4.2 0 0 1 0 5.6" stroke="#1D9BF0" stroke-width="1.9" stroke-linecap="round"/><path d="M20.7 7a7.2 7.2 0 0 1 0 10" stroke="#58B8FF" stroke-width="1.8" stroke-linecap="round"/></svg></span>
          <span class="tt">X Media</span>
        </div>
        <div class="hd-r">
          <label class="sw" title="Enable or pause"><input type="checkbox" id="en"><span class="st-tr"><span class="st-th"></span></span></label>
          <button class="x" id="x" aria-label="Close"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
      </div>

      <div class="body" id="bd">
        <div class="grp">
          <div class="sh"><span class="slb">Volume</span><span class="shn">Locked across videos</span></div>
          <div class="vp" id="vp" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100">
            <div class="vf" id="vf"></div>
            <div class="vc">
              <button class="mb" id="mb" aria-label="Toggle mute"><svg id="mi" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></svg></button>
              <span class="pct" id="vpct">70%</span>
            </div>
          </div>
          <div class="seg s4" id="vseg"><span class="th" id="vth"></span><button class="sb" data-v="25">25%</button><button class="sb" data-v="50">50%</button><button class="sb" data-v="75">75%</button><button class="sb" data-v="100">100%</button></div>
        </div>

        <div class="grp">
          <div class="sh"><span class="slb">Quality</span><span class="shn">H.264 · new videos</span></div>
          <div class="seg s6" id="qseg"><span class="th" id="qth"></span><button class="sb" data-q="auto">Auto</button><button class="sb" data-q="360">360</button><button class="sb" data-q="480">480</button><button class="sb" data-q="720">720</button><button class="sb" data-q="1080">1080</button><button class="sb" data-q="highest">Max</button></div>
        </div>

        <div class="grp">
          <div class="sh"><span class="slb">Feed Width</span><span class="shn" id="whn">600px · drag to widen</span></div>
          <div class="vp sm" id="wp" role="slider" tabindex="0" aria-valuemin="600" aria-valuemax="1200">
            <div class="vf" id="wf"></div>
            <div class="vc">
              <button class="mb" id="wrs" aria-label="Reset feed width" title="Reset to 600px"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12H3m0 0 4-4m-4 4 4 4m14-4-4-4m4 4-4 4"/></svg></button>
              <span class="pct" id="wpct">Default</span>
            </div>
          </div>
        </div>

        <div class="list">
          <label class="row"><div><div class="lt">Sync from X player</div><div class="ls">Save volume changes made on videos</div></div><span class="sw"><input type="checkbox" id="sy"><span class="st-tr"><span class="st-th"></span></span></span></label>
          <label class="row"><div><div class="lt">Always unmute new</div><div class="ls">Muting a video only affects that clip</div></div><span class="sw"><input type="checkbox" id="un"><span class="st-tr"><span class="st-th"></span></span></span></label>
          <label class="row"><div><div class="lt">Hide duplicate bar</div><div class="ls">Remove native browser controls overlay</div></div><span class="sw"><input type="checkbox" id="hc"><span class="st-tr"><span class="st-th"></span></span></span></label>
        </div>
      </div>

      <div class="ft"><span class="dot" id="dt"></span><span id="st">Active</span></div>
    </div></div>`;

    const $ = (id) => sh.getElementById(id);
    const vp = $('vp');
    const wp = $('wp');
    const mi = $('mi');
    const vth = $('vth');
    const qth = $('qth');
    const vBtns = Array.from(sh.querySelectorAll('[data-v]'));
    const qBtns = Array.from(sh.querySelectorAll('[data-q]'));
    let firstPaint = true;

    const setIcon = (muted, pct) => {
      if (muted || pct === 0) {
        mi.innerHTML = '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="m22 9-6 6m0-6 6 6"/>';
      } else if (pct < 50) {
        mi.innerHTML = '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="M15.5 8.8a4.6 4.6 0 0 1 0 6.4"/>';
      } else {
        mi.innerHTML = '<path d="M11 5 6 9H2v6h4l5 4V5Z" fill="currentColor" stroke="none"/><path d="M15.5 8.8a4.6 4.6 0 0 1 0 6.4"/><path d="M18.8 5.6a9 9 0 0 1 0 12.8"/>';
      }
    };

    const moveThumb = (th, btn, imm) => {
      if (!btn) { th.classList.remove('vis'); return; }
      if (imm) th.classList.add('na');
      th.style.width = `${btn.offsetWidth}px`;
      th.style.transform = `translate3d(${btn.offsetLeft - 3}px,0,0)`;
      th.classList.add('vis');
      if (imm) { void th.offsetWidth; th.classList.remove('na'); }
    };

    const render = () => {
      const pct = Math.round(settings.volume * 100);
      vp.style.setProperty('--v', String(settings.muted ? 0 : settings.volume));
      vp.classList.toggle('mut', settings.muted);
      vp.setAttribute('aria-valuenow', String(pct));
      $('vpct').textContent = settings.muted ? 'Muted' : `${pct}%`;
      setIcon(settings.muted, pct);
      $('en').checked = settings.enabled;
      $('sy').checked = settings.syncFromPlayer;
      $('un').checked = settings.alwaysUnmuteNew;
      $('hc').checked = settings.hideDuplicateControls;
      $('bd').classList.toggle('off', !settings.enabled);

      let av = null;
      vBtns.forEach((b) => { const m = !settings.muted && Number(b.dataset.v) === pct; b.classList.toggle('act', m); if (m) av = b; });
      moveThumb(vth, av, firstPaint);

      let aq = null;
      qBtns.forEach((b) => { const m = b.dataset.q === settings.quality; b.classList.toggle('act', m); if (m) aq = b; });
      moveThumb(qth, aq, firstPaint);
      firstPaint = false;

      const fw = clampFeedW(settings.feedWidth);
      wp.style.setProperty('--v', String((fw - 600) / 600));
      wp.setAttribute('aria-valuenow', String(fw));
      $('wpct').textContent = fw <= 600 ? 'Default' : `${fw}px`;
      $('whn').textContent = fw <= 600 ? '600px · drag to widen' : `Expanded +${fw - 600}px`;

      const ql = settings.quality === 'highest' ? 'Max' : settings.quality === 'auto' ? 'Auto' : `${settings.quality}p`;
      if (!settings.enabled) { $('dt').className = 'dot o'; $('st').textContent = 'Paused — using X.com defaults'; }
      else if (waitingForGesture && !settings.muted) { $('dt').className = 'dot w'; $('st').textContent = 'Click anywhere on X.com once to allow audio'; }
      else { $('dt').className = 'dot'; $('st').textContent = settings.muted ? `Active · Muted · ${ql}` : `Active · ${pct}% · ${ql}`; }
    };

    const set = (patch) => {
      const next = normalize({ ...settings, ...patch });
      if (!next.muted) {
        const vids = document.getElementsByTagName('video');
        for (let i = 0; i < vids.length; i++) perVideoMuted.delete(vids[i]);
      }
      saveImmediate(next);
      applyAll(true);
    };

    // 1:1 Pointer-captured tactile volume pill with edge rubber-banding
    let dRect = null;
    let dActive = false;
    const applyPtr = (cx) => {
      if (!dRect || dRect.width <= 0) return;
      const raw = (cx - dRect.left) / dRect.width;
      const vol = clampVol(Math.min(1, Math.max(0, raw)));
      let rx = 0, rsx = 1, rsy = 1;
      if (raw < 0 || raw > 1) {
        rx = rubberband((raw < 0 ? raw : raw - 1) * dRect.width, 64, 0.25);
        rsx = 1 + Math.min(0.022, Math.abs(rx) / 260);
        rsy = 1 - Math.min(0.04, Math.abs(rx) / 140);
      }
      vp.style.setProperty('--rx', `${rx.toFixed(2)}px`);
      vp.style.setProperty('--rsx', rsx.toFixed(4));
      vp.style.setProperty('--rsy', rsy.toFixed(4));
      if (Math.abs(settings.volume - vol) > 0.005 || (vol > 0 && settings.muted)) {
        set({ volume: vol, muted: vol === 0 ? settings.muted : false });
      }
    };

    vp.addEventListener('pointerdown', (e) => {
      if (e.target.closest('#mb')) return;
      dActive = true;
      dRect = vp.getBoundingClientRect();
      vp.classList.add('drag');
      vp.setPointerCapture(e.pointerId);
      applyPtr(e.clientX);
    });
    vp.addEventListener('pointermove', (e) => { if (dActive) applyPtr(e.clientX); });
    const stopPtr = () => {
      if (!dActive) return;
      dActive = false;
      dRect = null;
      vp.classList.remove('drag');
      vp.style.setProperty('--rx', '0px');
      vp.style.setProperty('--rsx', '1');
      vp.style.setProperty('--rsy', '1');
    };
    vp.addEventListener('pointerup', stopPtr);
    vp.addEventListener('pointercancel', stopPtr);
    vp.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.1 : 0.05;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); set({ volume: clampVol(settings.volume + step), muted: false }); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); set({ volume: clampVol(settings.volume - step) }); }
    });

    $('bg').addEventListener('click', (e) => { if (e.target === $('bg')) closePanel(); });
    $('x').addEventListener('click', closePanel);
    $('mb').addEventListener('click', (e) => { e.stopPropagation(); set({ muted: !settings.muted }); });
    $('wrs').addEventListener('click', (e) => { e.stopPropagation(); set({ feedWidth: 600 }); });

    let wRect = null;
    let wActive = false;
    const applyWPtr = (cx) => {
      if (!wRect || wRect.width <= 0) return;
      const raw = (cx - wRect.left) / wRect.width;
      const fw = clampFeedW(600 + Math.min(1, Math.max(0, raw)) * 600);
      let rx = 0, rsx = 1, rsy = 1;
      if (raw < 0 || raw > 1) {
        rx = rubberband((raw < 0 ? raw : raw - 1) * wRect.width, 64, 0.25);
        rsx = 1 + Math.min(0.022, Math.abs(rx) / 260);
        rsy = 1 - Math.min(0.04, Math.abs(rx) / 140);
      }
      wp.style.setProperty('--rx', `${rx.toFixed(2)}px`);
      wp.style.setProperty('--rsx', rsx.toFixed(4));
      wp.style.setProperty('--rsy', rsy.toFixed(4));
      if (settings.feedWidth !== fw) set({ feedWidth: fw });
    };
    wp.addEventListener('pointerdown', (e) => {
      if (e.target.closest('#wrs')) return;
      wActive = true;
      wRect = wp.getBoundingClientRect();
      wp.classList.add('drag');
      wp.setPointerCapture(e.pointerId);
      applyWPtr(e.clientX);
    });
    wp.addEventListener('pointermove', (e) => { if (wActive) applyWPtr(e.clientX); });
    const stopWPtr = () => {
      if (!wActive) return;
      wActive = false;
      wRect = null;
      wp.classList.remove('drag');
      wp.style.setProperty('--rx', '0px');
      wp.style.setProperty('--rsx', '1');
      wp.style.setProperty('--rsy', '1');
    };
    wp.addEventListener('pointerup', stopWPtr);
    wp.addEventListener('pointercancel', stopWPtr);
    wp.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 50 : 20;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); set({ feedWidth: clampFeedW(settings.feedWidth + step) }); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); set({ feedWidth: clampFeedW(settings.feedWidth - step) }); }
    });
    vBtns.forEach((b) => b.addEventListener('click', () => set({ volume: Number(b.dataset.v) / 100, muted: false })));
    qBtns.forEach((b) => b.addEventListener('click', () => set({ quality: b.dataset.q })));
    $('en').addEventListener('change', () => set({ enabled: $('en').checked }));
    $('sy').addEventListener('change', () => set({ syncFromPlayer: $('sy').checked }));
    $('un').addEventListener('change', () => set({ alwaysUnmuteNew: $('un').checked }));
    $('hc').addEventListener('change', () => set({ hideDuplicateControls: $('hc').checked }));

    onEscClose = (e) => { if (e.key === 'Escape') closePanel(); };
    pageWin.addEventListener('keydown', onEscClose, true);

    panelRender = render;
    document.body.appendChild(panelHost);
    render();
  };

  if (pageWin === pageWin.top && typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('⚙️ Volume & Quality Settings', openPanel);
    GM_registerMenuCommand('🔊 Toggle Global Mute / Unmute', () => {
      const nextMuted = !settings.muted;
      if (!nextMuted) {
        const vids = document.getElementsByTagName('video');
        for (let i = 0; i < vids.length; i++) perVideoMuted.delete(vids[i]);
      }
      saveImmediate({ ...settings, muted: nextMuted });
      applyAll(true);
    });
  }
})();

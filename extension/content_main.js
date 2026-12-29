(() => {
  'use strict';

  const HOST = location.hostname.toLowerCase();
  const KNOWN_PLAYER_HOST = /(vdocipher|vimeo|jwplatform|jwpcdn|b-cdn\.net|mediadelivery\.net|bunnycdn|loom\.com|wistia|cloudflarestream|videodelivery)/i.test(HOST);
  const IS_EMBED = (() => {
    try { return window !== window.top; } catch (_) { return true; }
  })();
  const IS_VDO_FRAME = HOST.includes('vdocipher.com');

  // Detect recorder worker mode.
  let recorderMode = false;
  try {
    if (location.hash.includes('omnigrab-rec')) {
      sessionStorage.setItem('omnigrab-rec', '1');
    }
    recorderMode = sessionStorage.getItem('omnigrab-rec') === '1';
  } catch (_) {
    recorderMode = location.hash.includes('omnigrab-rec');
  }

  // Open closed shadow roots ONLY inside embedded iframes or known player hosts
  // so controls inside players like VdoCipher <player-ui> remain accessible.
  if (IS_EMBED || KNOWN_PLAYER_HOST) {
    try {
      const proto = Element.prototype;
      if (proto && typeof proto.attachShadow === 'function' && !proto.__omnigrabHooked) {
        const original = proto.attachShadow;
        const patched = function (init) {
          const opts = Object.assign({}, init || {}, { mode: 'open' });
          return original.call(this, opts);
        };
        Object.defineProperty(proto, 'attachShadow', {
          value: patched,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(proto, '__omnigrabHooked', { value: true });
      }
    } catch (_) {}
  }

  // In recorder worker tabs ONLY, append controls=off to VdoCipher iframe URLs
  // so captured video stays completely clean. Normal viewing is never touched.
  if (!IS_VDO_FRAME && recorderMode) {
    const patchVdoFrames = () => {
      for (const frame of document.querySelectorAll('iframe[src*="player.vdocipher.com"]')) {
        if (frame.dataset.omnigrabPatched === '1') continue;
        try {
          const url = new URL(frame.src);
          if (url.searchParams.get('controls') !== 'off') {
            url.searchParams.set('controls', 'off');
            const clone = frame.cloneNode(false);
            clone.src = url.toString();
            clone.dataset.omnigrabPatched = '1';
            frame.replaceWith(clone);
          } else {
            frame.dataset.omnigrabPatched = '1';
          }
        } catch (_) {}
      }
    };
    const obs = new MutationObserver(patchVdoFrames);
    if (document.documentElement) {
      obs.observe(document.documentElement, { childList: true, subtree: true });
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        obs.observe(document.documentElement, { childList: true, subtree: true });
        patchVdoFrames();
      });
    }
    patchVdoFrames();
  }

  // Deep <video> discovery including open shadow roots.
  function findVideos(root = document) {
    const found = [];
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const children = node.children || [];
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (el.tagName === 'VIDEO') found.push(el);
        if (el.shadowRoot) stack.push(el.shadowRoot);
        stack.push(el);
      }
    }
    return found;
  }

  // Official VdoCipher API access (bundled locally via vendor/vdocipher_api.js).
  let vdoCache = null;
  function getVdoApi(frameOverride = null) {
    const frame = frameOverride || document.querySelector('iframe[src*="player.vdocipher.com"]');
    if (!frame) return null;
    const Api = window.VdoPlayer || (typeof VdoPlayer !== 'undefined' ? VdoPlayer : null);
    if (!Api || typeof Api.getInstance !== 'function') return null;
    if (!vdoCache || vdoCache.frame !== frame) {
      try {
        vdoCache = { frame, player: Api.getInstance(frame) };
      } catch (_) {
        return null;
      }
    }
    return vdoCache.player && vdoCache.player.api ? vdoCache.player.api : null;
  }

  // Eagerly initialize VdoCipher handshake as soon as the iframe appears on host pages,
  // so availableQualities & metadata are ready before the user opens Video Saver.
  if (!IS_VDO_FRAME) {
    const eagerInitVdo = () => {
      const frame = document.querySelector('iframe[src*="player.vdocipher.com"]');
      if (frame) getVdoApi(frame);
    };
    const vdoObs = new MutationObserver(eagerInitVdo);
    if (document.documentElement) {
      vdoObs.observe(document.documentElement, { childList: true, subtree: true });
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        vdoObs.observe(document.documentElement, { childList: true, subtree: true });
        eagerInitVdo();
      });
    }
    eagerInitVdo();
    setTimeout(eagerInitVdo, 1500);
    setTimeout(eagerInitVdo, 4000);
  }

  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
  ]);

  function normalizeQualities(rawList) {
    const byHeight = new Map();
    for (const q of (rawList || [])) {
      const height = Number(q.height) || Number((String(q.label || q.name || '').match(/(\d{3,4})\s*p?/i) || [])[1]) || 0;
      const width = Number(q.width) || 0;
      const bitrate = Number(q.bitrate || q.bandwidth) || 0;
      const key = height > 0 ? height : String(q.id);
      const prev = byHeight.get(key);
      if (!prev || bitrate > prev.bitrate) {
        byHeight.set(key, {
          id: q.id,
          height,
          width,
          bitrate,
          label: height > 0 ? `${height}p` : String(q.label || q.name || q.id),
          active: Boolean(q.active || q.selected),
        });
      }
    }
    return [...byHeight.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
  }

  const YT_QUALITY_HEIGHT = {
    highres: 2160, hd2160: 2160, hd1440: 1440, hd1080: 1080,
    hd720: 720, large: 480, medium: 360, small: 240, tiny: 144,
  };

  function getYoutubePlayer() {
    const el = document.querySelector('#movie_player, .html5-video-player');
    if (el && (typeof el.getAvailableQualityData === 'function' || typeof el.getAvailableQualityLevels === 'function')) {
      return el;
    }
    return null;
  }

  function parseSourceHeight(srcEl) {
    for (const attr of ['size', 'data-res', 'data-quality', 'label', 'title']) {
      const val = srcEl.getAttribute(attr) || '';
      const m = val.match(/(\d{3,4})\s*p?/i);
      if (m) return Number(m[1]);
    }
    const url = srcEl.getAttribute('src') || srcEl.src || '';
    const um = url.match(/(?:^|[^0-9])(\d{3,4})p(?![a-z])/i);
    return um ? Number(um[1]) : 0;
  }

  function findHlsInstances() {
    return [window.hls, window.player?.hls, ...findVideos().map((v) => v.hls || v._hls)].filter(Boolean);
  }

  function findShakaInstances() {
    return [window.shakaPlayer, window.player, ...findVideos().map((v) => v.shakaPlayer || v._shaka)].filter(
      (p) => p && typeof p.getVariantTracks === 'function' && typeof p.selectVariantTrack === 'function'
    );
  }

  function findDashInstances() {
    return [window.dashPlayer, window.player, ...findVideos().map((v) => v.dashPlayer)].filter(
      (p) => p && typeof p.getBitrateInfoListFor === 'function' && typeof p.setQualityFor === 'function'
    );
  }

  function findPlyrInstances() {
    return [window.plyr, ...findVideos().map((v) => v.plyr)].filter(
      (p) => p && Array.isArray(p.config?.quality?.options) && p.config.quality.options.length > 0
    );
  }

  // Generic JS player quality inspection fallback.
  function inspectGenericPlayers() {
    // 1. YouTube
    try {
      const yt = getYoutubePlayer();
      if (yt) {
        if (typeof yt.getAvailableQualityData === 'function') {
          const data = yt.getAvailableQualityData() || [];
          const mapped = data
            .filter((d) => d && d.quality && d.quality !== 'auto')
            .map((d) => {
              const height = YT_QUALITY_HEIGHT[d.quality] || Number((String(d.qualityLabel || '').match(/(\d{3,4})\s*p/i) || [])[1]) || 0;
              return {
                id: d.quality,
                height,
                width: 0,
                bitrate: 0,
                label: d.qualityLabel || (height ? `${height}p` : d.quality),
                active: Boolean(d.isActive || d.selected),
              };
            })
            .filter((q) => q.height > 0);
          if (mapped.length) return { source: 'youtube', qualities: normalizeQualities(mapped) };
        }
        if (typeof yt.getAvailableQualityLevels === 'function') {
          const levels = yt.getAvailableQualityLevels() || [];
          const cur = typeof yt.getPlaybackQuality === 'function' ? yt.getPlaybackQuality() : '';
          const mapped = levels
            .filter((lv) => lv && lv !== 'auto' && YT_QUALITY_HEIGHT[lv])
            .map((lv) => ({
              id: lv,
              height: YT_QUALITY_HEIGHT[lv],
              width: 0,
              bitrate: 0,
              label: `${YT_QUALITY_HEIGHT[lv]}p`,
              active: lv === cur,
            }));
          if (mapped.length) return { source: 'youtube', qualities: normalizeQualities(mapped) };
        }
      }
    } catch (_) {}

    // 2. JWPlayer
    try {
      if (typeof window.jwplayer === 'function') {
        const jw = window.jwplayer();
        if (jw && typeof jw.getQualityLevels === 'function') {
          const levels = jw.getQualityLevels() || [];
          const cur = typeof jw.getCurrentQuality === 'function' ? jw.getCurrentQuality() : -1;
          const mapped = levels.map((lv, idx) => ({
            id: idx,
            height: Number(lv.height) || 0,
            width: Number(lv.width) || 0,
            bitrate: Number(lv.bitrate) || 0,
            label: lv.label || (lv.height ? `${lv.height}p` : `Level ${idx}`),
            active: idx === cur,
          })).filter((lv) => (lv.height > 0 || lv.bitrate > 0) && !/^auto$/i.test(String(lv.label || '').trim()));
          if (mapped.length) return { source: 'jwplayer', qualities: normalizeQualities(mapped) };
        }
      }
    } catch (_) {}

    // 3. Video.js quality levels
    try {
      if (typeof window.videojs === 'function' && window.videojs.getAllPlayers) {
        for (const p of window.videojs.getAllPlayers()) {
          if (p && typeof p.qualityLevels === 'function') {
            const ql = p.qualityLevels();
            if (ql && ql.length > 0) {
              const list = [];
              for (let i = 0; i < ql.length; i++) {
                const lv = ql[i];
                list.push({ id: i, height: lv.height || 0, width: lv.width || 0, bitrate: lv.bitrate || 0, active: i === ql.selectedIndex });
              }
              return { source: 'videojs', qualities: normalizeQualities(list) };
            }
          }
        }
      }
    } catch (_) {}

    // 4. HLS.js
    try {
      for (const hls of findHlsInstances()) {
        if (Array.isArray(hls.levels) && hls.levels.length > 0) {
          const cur = typeof hls.currentLevel === 'number' ? hls.currentLevel : -1;
          const list = hls.levels.map((lv, idx) => ({
            id: idx,
            height: lv.height || 0,
            width: lv.width || 0,
            bitrate: lv.bitrate || 0,
            active: idx === cur,
          }));
          return { source: 'hlsjs', qualities: normalizeQualities(list) };
        }
      }
    } catch (_) {}

    // 5. Shaka Player
    try {
      for (const p of findShakaInstances()) {
        const tracks = p.getVariantTracks() || [];
        const mapped = tracks
          .filter((t) => t && (t.height > 0 || t.bandwidth > 0))
          .map((t) => ({
            id: t.id,
            height: Number(t.height) || 0,
            width: Number(t.width) || 0,
            bitrate: Number(t.bandwidth) || 0,
            active: Boolean(t.active),
          }));
        if (mapped.length) return { source: 'shaka', qualities: normalizeQualities(mapped) };
      }
    } catch (_) {}

    // 6. dash.js
    try {
      for (const p of findDashInstances()) {
        const list = p.getBitrateInfoListFor('video') || [];
        const cur = typeof p.getQualityFor === 'function' ? p.getQualityFor('video') : -1;
        const mapped = list.map((lv, idx) => ({
          id: idx,
          height: Number(lv.height) || 0,
          width: Number(lv.width) || 0,
          bitrate: Number(lv.bitrate) || 0,
          active: idx === cur,
        })).filter((lv) => lv.height > 0 || lv.bitrate > 0);
        if (mapped.length) return { source: 'dashjs', qualities: normalizeQualities(mapped) };
      }
    } catch (_) {}

    // 7. Plyr
    try {
      for (const p of findPlyrInstances()) {
        const opts = p.config.quality.options || [];
        const cur = Number(p.quality) || 0;
        const mapped = opts
          .map((opt) => Number(opt))
          .filter((h) => h > 0)
          .map((h) => ({ id: h, height: h, width: 0, bitrate: 0, label: `${h}p`, active: h === cur }));
        if (mapped.length) return { source: 'plyr', qualities: normalizeQualities(mapped) };
      }
    } catch (_) {}

    // 8. Multi-<source> HTML5 <video>
    try {
      for (const v of findVideos()) {
        const srcs = [...v.querySelectorAll('source')].filter((s) => (s.getAttribute('src') || s.src));
        if (srcs.length < 2) continue;
        const curSrc = v.currentSrc || v.src || '';
        const mapped = srcs.map((s, idx) => {
          const h = parseSourceHeight(s);
          const url = s.src || s.getAttribute('src') || '';
          return {
            id: h > 0 ? `${h}p` : String(idx),
            height: h,
            width: 0,
            bitrate: 0,
            label: h > 0 ? `${h}p` : (s.getAttribute('label') || `Source ${idx + 1}`),
            active: Boolean(curSrc && url && curSrc === url),
          };
        }).filter((q) => q.height > 0);
        const uniq = new Set(mapped.map((q) => q.height));
        if (uniq.size >= 2) return { source: 'html5-sources', qualities: normalizeQualities(mapped) };
      }
    } catch (_) {}

    return null;
  }

  function setGenericPlayerQuality(qualityId, targetHeight) {
    const wantH = Number(targetHeight) || 0;

    // 1. YouTube
    try {
      const yt = getYoutubePlayer();
      if (yt && (typeof yt.setPlaybackQualityRange === 'function' || typeof yt.setPlaybackQuality === 'function')) {
        let pick = null;
        const levels = (typeof yt.getAvailableQualityLevels === 'function' ? yt.getAvailableQualityLevels() : []) || [];
        if (qualityId && levels.includes(String(qualityId))) {
          pick = String(qualityId);
        } else if (wantH > 0) {
          let bestDiff = Infinity;
          for (const lv of levels) {
            const lh = YT_QUALITY_HEIGHT[lv];
            if (!lh) continue;
            const d = Math.abs(lh - wantH);
            if (d < bestDiff) { bestDiff = d; pick = lv; }
          }
        }
        if (pick) {
          if (typeof yt.setPlaybackQualityRange === 'function') yt.setPlaybackQualityRange(pick, pick);
          if (typeof yt.setPlaybackQuality === 'function') yt.setPlaybackQuality(pick);
          return { ok: true, source: 'youtube', chosen: pick };
        }
      }
    } catch (_) {}

    // 2. JWPlayer
    try {
      if (typeof window.jwplayer === 'function') {
        const jw = window.jwplayer();
        if (jw && typeof jw.getQualityLevels === 'function' && typeof jw.setCurrentQuality === 'function') {
          const levels = jw.getQualityLevels() || [];
          let idx = levels.findIndex((_, i) => String(i) === String(qualityId));
          if (idx < 0 && wantH > 0) {
            idx = levels.findIndex((lv) => Number(lv.height) === wantH);
          }
          if (idx >= 0) {
            jw.setCurrentQuality(idx);
            return { ok: true, source: 'jwplayer', chosen: levels[idx] };
          }
        }
      }
    } catch (_) {}

    // 3. Video.js quality levels
    try {
      if (typeof window.videojs === 'function' && window.videojs.getAllPlayers) {
        for (const p of window.videojs.getAllPlayers()) {
          if (p && typeof p.qualityLevels === 'function') {
            const ql = p.qualityLevels();
            if (ql && ql.length > 0) {
              let idx = -1;
              for (let i = 0; i < ql.length; i++) {
                if (String(i) === String(qualityId)) { idx = i; break; }
              }
              if (idx < 0 && wantH > 0) {
                let bestDiff = Infinity;
                for (let i = 0; i < ql.length; i++) {
                  const d = Math.abs((Number(ql[i].height) || 0) - wantH);
                  if (d < bestDiff) { bestDiff = d; idx = i; }
                }
              }
              if (idx >= 0) {
                for (let i = 0; i < ql.length; i++) ql[i].enabled = (i === idx);
                return { ok: true, source: 'videojs', chosen: { id: idx, height: ql[idx].height } };
              }
            }
          }
        }
      }
    } catch (_) {}

    // 4. HLS.js
    try {
      for (const hls of findHlsInstances()) {
        if (Array.isArray(hls.levels) && hls.levels.length > 0) {
          let idx = hls.levels.findIndex((_, i) => String(i) === String(qualityId));
          if (idx < 0 && wantH > 0) {
            let bestDiff = Infinity;
            hls.levels.forEach((lv, i) => {
              const d = Math.abs((Number(lv.height) || 0) - wantH);
              if (d < bestDiff) { bestDiff = d; idx = i; }
            });
          }
          if (idx >= 0) {
            hls.currentLevel = idx;
            hls.nextLevel = idx;
            if ('loadLevel' in hls) hls.loadLevel = idx;
            return { ok: true, source: 'hlsjs', chosen: { id: idx, height: hls.levels[idx].height } };
          }
        }
      }
    } catch (_) {}

    // 5. Shaka Player
    try {
      for (const p of findShakaInstances()) {
        const tracks = p.getVariantTracks() || [];
        let track = tracks.find((t) => String(t.id) === String(qualityId));
        if (!track && wantH > 0) {
          track = tracks.reduce((best, t) => {
            if (!best) return t;
            return Math.abs((Number(t.height) || 0) - wantH) < Math.abs((Number(best.height) || 0) - wantH) ? t : best;
          }, null);
        }
        if (track) {
          if (typeof p.configure === 'function') p.configure({ abr: { enabled: false } });
          p.selectVariantTrack(track, true);
          return { ok: true, source: 'shaka', chosen: { id: track.id, height: track.height } };
        }
      }
    } catch (_) {}

    // 6. dash.js
    try {
      for (const p of findDashInstances()) {
        const list = p.getBitrateInfoListFor('video') || [];
        let idx = list.findIndex((_, i) => String(i) === String(qualityId));
        if (idx < 0 && wantH > 0) {
          let bestDiff = Infinity;
          list.forEach((lv, i) => {
            const d = Math.abs((Number(lv.height) || 0) - wantH);
            if (d < bestDiff) { bestDiff = d; idx = i; }
          });
        }
        if (idx >= 0) {
          if (typeof p.updateSettings === 'function') {
            p.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
          }
          p.setQualityFor('video', idx, true);
          return { ok: true, source: 'dashjs', chosen: { id: idx, height: list[idx].height } };
        }
      }
    } catch (_) {}

    // 7. Plyr
    try {
      for (const p of findPlyrInstances()) {
        const target = Number(wantH || qualityId);
        if (target > 0) {
          p.quality = target;
          return { ok: true, source: 'plyr', chosen: { height: target } };
        }
      }
    } catch (_) {}

    // 8. Multi-<source> HTML5 <video>
    try {
      for (const v of findVideos()) {
        const srcs = [...v.querySelectorAll('source')].filter((s) => (s.getAttribute('src') || s.src));
        if (srcs.length < 2) continue;
        let pick = srcs.find((s, i) => String(i) === String(qualityId) || `${parseSourceHeight(s)}p` === String(qualityId));
        if (!pick && wantH > 0) {
          pick = srcs.reduce((best, s) => {
            const sh = parseSourceHeight(s);
            if (!best) return s;
            return Math.abs(sh - wantH) < Math.abs(parseSourceHeight(best) - wantH) ? s : best;
          }, null);
        }
        if (pick) {
          const nextUrl = pick.src || pick.getAttribute('src');
          if (nextUrl && v.currentSrc !== nextUrl) {
            const t = Number.isFinite(v.currentTime) ? v.currentTime : 0;
            const wasPlaying = !v.paused && !v.ended;
            v.src = nextUrl;
            v.load();
            v.addEventListener('loadedmetadata', () => {
              try { v.currentTime = t; } catch (_) {}
              if (wasPlaying) v.play().catch(() => {});
            }, { once: true });
          }
          return { ok: true, source: 'html5-sources', chosen: { src: nextUrl, height: parseSourceHeight(pick) } };
        }
      }
    } catch (_) {}

    return null;
  }

  // Message bridge to ISOLATED world (content_bridge.js).
  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.__omnigrab_req__ !== true) return;
    const { reqId, action, qualityId, height, cmd, seconds } = event.data;
    const reply = (ok, value, error) => {
      window.postMessage({ __omnigrab_res__: true, reqId, ok, value, error }, '*');
    };

    try {
      if (action === 'PING') {
        return reply(true, { recorderMode, isEmbed: IS_EMBED, isVdoFrame: IS_VDO_FRAME });
      }
      if (action === 'VDO_CONTROL') {
        const frame = document.querySelector('iframe[src*="player.vdocipher.com"]');
        const api = frame ? getVdoApi(frame) : null;
        const vid = vdoCache && vdoCache.frame === frame && vdoCache.player ? vdoCache.player.video : null;
        if (!vid) return reply(false, null, 'VdoPlayer video proxy unavailable');
        if (cmd === 'play') {
          if (typeof vid.play === 'function') await withTimeout(Promise.resolve(vid.play()), 5000);
          return reply(true, { played: true });
        }
        if (cmd === 'pause') {
          if (typeof vid.pause === 'function') vid.pause();
          return reply(true, { paused: true });
        }
        if (cmd === 'seek') {
          vid.currentTime = Math.max(0, Number(seconds) || 0);
          return reply(true, { currentTime: vid.currentTime });
        }
        if (cmd === 'status') {
          return reply(true, {
            currentTime: Number.isFinite(vid.currentTime) ? vid.currentTime : 0,
            duration: Number.isFinite(vid.duration) ? vid.duration : 0,
            paused: Boolean(vid.paused),
            ended: Boolean(vid.ended),
            hasApi: Boolean(api),
          });
        }
        return reply(false, null, 'Unknown VDO_CONTROL cmd');
      }
      if (action === 'VDO_GET_QUALITIES') {
        const api = getVdoApi();
        if (api) {
          let ans = null;
          let raw = [];
          for (let attempt = 0; attempt < 8; attempt++) {
            try {
              ans = await withTimeout(api.getVideoQualities(), 2500);
              raw = JSON.parse(JSON.stringify((ans && ans.qualities) || []));
              if (raw.length > 0) break;
            } catch (_) {}
            await sleepMs(250);
          }
          let meta = null;
          try {
            if (typeof api.getMetaData === 'function') {
              meta = JSON.parse(JSON.stringify(await withTimeout(api.getMetaData(), 1200)));
            }
          } catch (_) {}
          if (raw.length > 0) {
            const qualities = normalizeQualities(raw);
            const active = qualities.find((q) => q.active);
            return reply(true, {
              source: 'vdocipher-api',
              adaptive: Boolean(ans && ans.adaptive),
              qualities,
              currentHeight: active ? active.height : 0,
              meta,
            });
          }
        }
        const generic = inspectGenericPlayers();
        if (generic) {
          const active = generic.qualities.find((q) => q.active);
          return reply(true, { ...generic, currentHeight: active ? active.height : 0 });
        }
        return reply(false, null, 'No player quality API available');
      }
      if (action === 'VDO_SET_QUALITY' || action === 'VDO_MAX_QUALITY') {
        const api = getVdoApi();
        if (api) {
          let raw = [];
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              const ans = await withTimeout(api.getVideoQualities(), 4000);
              raw = JSON.parse(JSON.stringify((ans && ans.qualities) || []));
              if (raw.length > 0) break;
            } catch (_) {}
            await sleepMs(250);
          }
          if (!raw.length) {
            const genFallback = setGenericPlayerQuality(qualityId, height);
            if (genFallback && genFallback.ok) return reply(true, genFallback);
            return reply(false, null, 'No qualities reported');
          }
          const score = (q) => Number(q.height) || Number(q.bitrate) || Number(q.bandwidth) || 0;
          let target = null;
          if (action === 'VDO_SET_QUALITY' && qualityId !== undefined && qualityId !== null && qualityId !== '') {
            target = raw.find((q) => String(q.id) === String(qualityId));
          }
          if (!target && action === 'VDO_SET_QUALITY' && Number(height) > 0) {
            const want = Number(height);
            target = raw.reduce((best, q) => {
              const qh = Number(q.height) || 0;
              if (!best) return q;
              const bh = Number(best.height) || 0;
              return Math.abs(qh - want) < Math.abs(bh - want) ? q : best;
            }, null);
          }
          if (!target) {
            target = raw.reduce((a, b) => (score(b) > score(a) ? b : a));
          }
          await withTimeout(api.setVideoQuality(target.id), 8000);
          return reply(true, { source: 'vdocipher-api', chosen: target, qualities: normalizeQualities(raw) });
        }
        const gen = setGenericPlayerQuality(qualityId, height);
        if (gen && gen.ok) return reply(true, gen);
        return reply(false, null, 'No player quality API available');
      }
      if (action === 'FIND_VIDEO_INFO') {
        const vids = findVideos();
        if (!vids.length) return reply(true, null);
        const v = vids.sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return (br.width * br.height) - (ar.width * ar.height);
        })[0];
        return reply(true, {
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
          paused: v.paused,
          ended: v.ended,
          readyState: v.readyState,
          videoWidth: v.videoWidth || 0,
          videoHeight: v.videoHeight || 0,
          src: v.currentSrc || v.src || '',
        });
      }
      reply(false, null, 'Unknown main action');
    } catch (err) {
      reply(false, null, String((err && err.message) || err));
    }
  });
})();

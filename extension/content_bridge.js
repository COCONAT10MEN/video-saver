(() => {
  'use strict';

  const IS_TOP = (() => {
    try { return window === window.top; } catch (_) { return false; }
  })();
  const IS_VDO_FRAME = location.hostname.toLowerCase().includes('vdocipher.com');
  const RECORDER_MODE = (() => {
    try {
      if (location.hash.includes('omnigrab-rec')) sessionStorage.setItem('omnigrab-rec', '1');
      return sessionStorage.getItem('omnigrab-rec') === '1';
    } catch (_) {
      return location.hash.includes('omnigrab-rec');
    }
  })();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const finite = (n) => (Number.isFinite(n) ? n : 0);

  // ---- Deep DOM helpers (pierces open shadow roots, skipping our own widget UI) ----
  function* deepElements(root = document) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const children = node.children || [];
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (el.id === 'omnigrab-widget-host' || el.id === 'vs-e2e-widget-host' || el.id === 'omnigrab-devtools-overlay' || el.id === 'vs-e2e-devtools-overlay') continue;
        yield el;
        stack.push(el);
        if (el.shadowRoot) stack.push(el.shadowRoot);
      }
    }
  }

  function findAllVideos() {
    const vids = [];
    for (const el of deepElements(document)) {
      if (el.tagName === 'VIDEO' && !el.classList.contains('hover-vid')) vids.push(el);
    }
    return vids;
  }

  function findBestVideo() {
    const vids = findAllVideos();
    if (!vids.length) return null;
    vids.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const scoreA = (ra.width * ra.height) + (a.readyState > 0 ? 50000 : 0) + (a.duration > 0 ? 50000 : 0);
      const scoreB = (rb.width * rb.height) + (b.readyState > 0 ? 50000 : 0) + (b.duration > 0 ? 50000 : 0);
      return scoreB - scoreA;
    });
    return vids[0];
  }

  function findVdoIframes() {
    return [...document.querySelectorAll('iframe[src*="player.vdocipher.com"]')];
  }

  function hasVdoIframe() {
    return findVdoIframes().length > 0;
  }

  // Assign stable per-element keys for highlight & multi-video targeting.
  const elByKey = new Map();
  let keySeq = 0;
  function getVideoKey(el) {
    if (!el.dataset.vsKey) {
      keySeq += 1;
      el.dataset.vsKey = `v-${IS_VDO_FRAME ? 'vdo' : (IS_TOP ? 'top' : 'sub')}-${keySeq}`;
    }
    elByKey.set(el.dataset.vsKey, el);
    return el.dataset.vsKey;
  }

  function findTitleForElement(anchor) {
    if (anchor) {
      const ar = anchor.getBoundingClientRect();
      const top = ar.top;
      let best = null;
      let bestGap = Infinity;
      for (const h of document.querySelectorAll('h1, h2, h3, h4, h5, [class*="title" i]')) {
        if (h.children.length > 3) continue;
        const txt = (h.innerText || '').trim().replace(/\s+/g, ' ');
        const r = h.getBoundingClientRect();
        if (txt.length < 2 || txt.length > 140 || !r.width || !r.height) continue;
        const gap = top - r.bottom;
        if (gap >= -14 && gap < 260 && gap < bestGap) {
          best = txt;
          bestGap = gap;
        }
      }
      if (best) return best;
      const aria = (anchor.getAttribute('aria-label') || anchor.getAttribute('title') || '').trim();
      const genericAria = /^(vdocipher|player|video|iframe|embed)([-_\s]*\d+)?$/i.test(aria);
      if (aria.length >= 2 && aria.length <= 140 && !genericAria) return aria;
    }
    const og = document.querySelector('meta[property="og:title"]');
    if (og && og.content && og.content.trim().length >= 2) return og.content.trim().slice(0, 120);
    const h1 = document.querySelector('h1');
    if (h1 && h1.innerText && h1.innerText.trim().length >= 2) {
      return h1.innerText.trim().replace(/\s+/g, ' ').slice(0, 120);
    }
    return (document.title || 'Video').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function getOgImage() {
    const m = document.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
    return m && m.content && m.content.startsWith('http') ? m.content : '';
  }

  function snapshotVideo(v) {
    try {
      if (!v || v.readyState < 2 || v.videoWidth < 32 || v.videoHeight < 32) return '';
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 135;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#09090b';
      ctx.fillRect(0, 0, 240, 135);
      const srcRatio = v.videoWidth / v.videoHeight;
      const dstRatio = 240 / 135;
      let sx = 0, sy = 0, sw = v.videoWidth, sh = v.videoHeight;
      if (srcRatio > dstRatio) {
        sw = Math.round(sh * dstRatio);
        sx = Math.round((v.videoWidth - sw) / 2);
      } else {
        sh = Math.round(sw / dstRatio);
        sy = Math.round((v.videoHeight - sh) / 2);
      }
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, 240, 135);
      // Widevine/EME DRM videos paint solid black to canvas without throwing — detect and return ''
      // so background.js falls back to visible-tab crop instead of displaying a black thumbnail.
      try {
        const sample = ctx.getImageData(24, 14, 192, 107).data;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < sample.length; i += 64) {
          sum += (sample[i] + sample[i + 1] + sample[i + 2]) / 3;
          count += 1;
        }
        if (count > 0 && (sum / count) < 2.5) return '';
      } catch (_) {}
      return canvas.toDataURL('image/jpeg', 0.72);
    } catch (_) {
      // Cross-origin / DRM-protected video taints canvas — caller falls back to tab crop.
      return '';
    }
  }

  function getElementRect(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) return null;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth) return null;
    return {
      x: Math.max(0, r.x),
      y: Math.max(0, r.y),
      width: Math.min(window.innerWidth - Math.max(0, r.x), r.width),
      height: Math.min(window.innerHeight - Math.max(0, r.y), r.height),
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    };
  }

  // ---- Bridge to content_main.js ----
  function callMain(action, payload = {}, timeout = 8500) {
    return new Promise((resolve) => {
      const reqId = Math.random().toString(36).slice(2) + Date.now();
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        resolve({ ok: false, error: 'main bridge timeout' });
      }, timeout);
      function onMsg(ev) {
        if (ev.source !== window || !ev.data || !ev.data.__omnigrab_res__ || ev.data.reqId !== reqId) return;
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve({ ok: Boolean(ev.data.ok), value: ev.data.value, error: ev.data.error });
      }
      window.addEventListener('message', onMsg);
      window.postMessage({ __omnigrab_req__: true, reqId, action, ...payload }, '*');
    });
  }

  // ---- Quality inspection & selection ----
  const qualityRe = /(\d{3,4})\s*p(?![a-z])/i;
  const notQualityControl = /full ?screen|pip|picture|volume|mute|speed|caption|subtitle|\bplay\b|pause|forward|rewind|seek|ملء|صوت|تشغيل|إيقاف/i;
  const parentOf = (e) => e.parentElement || (e.getRootNode && e.getRootNode().host) || null;
  const visibleEl = (e) => {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
  };
  const labelOf = (e) => [
    e.getAttribute('aria-label'),
    e.getAttribute('title'),
    e.getAttribute('data-tooltip'),
    e.getAttribute('data-title'),
    (e.textContent || '').trim(),
  ].filter(Boolean).join(' | ').slice(0, 80);
  const clickable = (e) => e.matches('button,[role="button"],[role="menuitem"],[role="menuitemradio"],[role="option"]')
    || getComputedStyle(e).cursor === 'pointer';
  const inControlBand = (r, vr) => r.width > 0 && r.height > 0 && r.top >= vr.top + vr.height * 0.65 && r.top <= vr.bottom + 8 && r.height < vr.height * 0.35;

  function press(e) {
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      e.dispatchEvent(new Ctor(type, { bubbles: true, composed: true, cancelable: true, view: window }));
    }
    e.click();
  }

  function qualityOptions() {
    const list = [];
    for (const e of deepElements()) {
      const text = (e.textContent || '').trim();
      if (text.length > 24 || !qualityRe.test(text) || !visibleEl(e)) continue;
      if ([...e.children].some((c) => qualityRe.test(c.textContent || ''))) continue;
      list.push(e);
    }
    return list;
  }

  async function getQualities() {
    const res = await callMain('VDO_GET_QUALITIES');
    if (res.ok && res.value && Array.isArray(res.value.qualities) && res.value.qualities.length) {
      return { ok: true, ...res.value };
    }
    return { ok: false, qualities: [] };
  }

  async function setQuality({ qualityId = null, height = 0, videoKey = '' } = {}) {
    // 1. Official VdoCipher / JS player API first (works without touching UI menus).
    const apiRes = await callMain('VDO_SET_QUALITY', { qualityId, height });
    if (apiRes.ok) return { ok: true, method: apiRes.value?.source || 'api', ...apiRes.value };

    // 2. Fallback: open the player's quality UI menu and click the matching resolution.
    const v = (videoKey && elByKey.get(videoKey)) || findBestVideo();
    if (!v) return { ok: false, error: 'No video found' };
    let options = qualityOptions();
    if (!options.length) {
      const vr = v.getBoundingClientRect();
      const all = [...deepElements()].filter((e) => visibleEl(e) && clickable(e));
      const named = all.filter((e) => /quality|resolution|\bhd\b|settings?|جودة|الجودة|إعدادات/i.test(labelOf(e)));
      const bar = all
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return inControlBand(r, vr) && r.x > vr.x + vr.width * 0.55 && r.width < vr.width * 0.2
            && !notQualityControl.test(labelOf(e)) && !/^\s*\d+(\.\d+)?\s*x\s*$/i.test(e.textContent || '');
        })
        .sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      const tried = new Set();
      for (const trigger of [...named, ...bar].slice(0, 8)) {
        if ([...tried].some((t) => t.contains(trigger) || trigger.contains(t))) continue;
        tried.add(trigger);
        press(trigger);
        await sleep(450);
        options = qualityOptions();
        if (!options.length) {
          const entry = [...deepElements()].find((e) => visibleEl(e) && e.children.length < 4
            && /^\s*(quality|resolution|الجودة|جودة)/i.test(e.textContent || ''));
          if (entry) {
            press(entry);
            await sleep(450);
            options = qualityOptions();
          }
        }
        if (options.length) break;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(120);
      }
    }
    if (!options.length) return { ok: false, error: 'Quality menu not found' };

    const listed = options.map((e) => ({
      el: e,
      text: (e.textContent || '').trim(),
      p: Number(qualityRe.exec(e.textContent)[1]),
    }));
    let pick = null;
    if (Number(height) > 0) {
      const want = Number(height);
      pick = listed.reduce((best, o) => (!best || Math.abs(o.p - want) < Math.abs(best.p - want) ? o : best), null);
    } else {
      const bestP = Math.max(...listed.map((o) => o.p));
      pick = listed.find((o) => o.p === bestP);
    }

    let target = pick.el;
    for (let e = pick.el; e; e = parentOf(e)) {
      if (clickable(e)) { target = e; break; }
      if (e.getBoundingClientRect().height > 80) break;
    }
    press(target);
    await sleep(300);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { ok: true, method: 'ui-menu', chosen: pick.text, height: pick.p };
  }

  // ---- DevTools-style live element highlighter ----
  let dtHighlight = null; // { el, box, label, raf, timer, onMove }
  function hideDevtoolsHighlight() {
    if (!dtHighlight) return;
    const prev = dtHighlight;
    dtHighlight = null;
    clearTimeout(prev.timer);
    if (prev.raf) cancelAnimationFrame(prev.raf);
    window.removeEventListener('scroll', prev.onMove, true);
    window.removeEventListener('resize', prev.onMove);
    prev.box.remove();
  }

  function showDevtoolsHighlight(videoKey, metaLabel = '') {
    let el = (videoKey && elByKey.get(videoKey)) || null;
    if (!el || !el.isConnected) {
      el = findBestVideo() || findVdoIframes()[0] || null;
    }
    if (!el) return { ok: false, error: 'Video not found on page' };

    const r0 = el.getBoundingClientRect();
    if (r0.top < 0 || r0.bottom > window.innerHeight || r0.left < 0 || r0.right > window.innerWidth) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' }); } catch (_) {}
    }

    if (dtHighlight && dtHighlight.el === el) {
      clearTimeout(dtHighlight.timer);
      dtHighlight.timer = setTimeout(hideDevtoolsHighlight, 12000);
      if (metaLabel) dtHighlight.label.textContent = metaLabel;
      dtHighlight.onMove();
      return { ok: true };
    }

    hideDevtoolsHighlight();

    const box = document.createElement('div');
    box.id = 'omnigrab-devtools-overlay';
    box.style.cssText = `
      position: fixed;
      pointer-events: none;
      z-index: 2147483590;
      background: rgba(59, 130, 246, 0.25);
      border: 2px solid #3b82f6;
      border-radius: 6px;
      box-shadow: 0 0 0 1px rgba(59,130,246,0.35), 0 0 18px rgba(59,130,246,0.28);
      box-sizing: border-box;
      transition: left .06s linear, top .06s linear, width .06s linear, height .06s linear;
    `;
    const label = document.createElement('div');
    label.style.cssText = `
      position: absolute;
      left: -2px;
      top: -26px;
      background: #18181b;
      color: #f4f4f5;
      border: 1px solid rgba(59,130,246,0.65);
      border-radius: 5px;
      padding: 2px 7px;
      font: 600 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
      white-space: nowrap;
      box-shadow: 0 4px 12px rgba(0,0,0,0.45);
    `;
    box.append(label);
    (document.body || document.documentElement).append(box);

    const update = () => {
      if (!el.isConnected) { hideDevtoolsHighlight(); return; }
      const r = el.getBoundingClientRect();
      box.style.left = `${Math.round(r.left)}px`;
      box.style.top = `${Math.round(r.top)}px`;
      box.style.width = `${Math.max(4, Math.round(r.width))}px`;
      box.style.height = `${Math.max(4, Math.round(r.height))}px`;
      // Place the monospace tag inside the top-left corner so it never covers titles above the video.
      label.style.top = '6px';
      label.style.left = '6px';
      if (!metaLabel) {
        const tag = el.tagName.toLowerCase() === 'iframe' ? 'player' : 'video';
        const w = el.videoWidth || Math.round(r.width);
        const h = el.videoHeight || Math.round(r.height);
        const dur = (el.tagName === 'VIDEO' && Number.isFinite(el.duration) && el.duration > 0) ? ` · ${fmtTime(el.duration)}` : '';
        label.textContent = `${tag} · ${w}×${h}${dur}`;
      } else {
        label.textContent = metaLabel;
      }
    };

    const state = {
      el, box, label, raf: 0, timer: 0,
      onMove: () => {
        if (!dtHighlight || state.raf) return;
        state.raf = requestAnimationFrame(() => {
          state.raf = 0;
          update();
        });
      },
    };
    dtHighlight = state;
    update();
    window.addEventListener('scroll', state.onMove, true);
    window.addEventListener('resize', state.onMove);
    state.timer = setTimeout(hideDevtoolsHighlight, 12000);
    return { ok: true };
  }

  function highlightVideo(videoKey) {
    const res = showDevtoolsHighlight(videoKey);
    if (res.ok) {
      let el = (videoKey && elByKey.get(videoKey)) || findBestVideo() || findVdoIframes()[0];
      if (el) {
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
      }
      setTimeout(hideDevtoolsHighlight, 2000);
    }
    return res;
  }

  // ---- Zero-extra-windows in-place recording (works on cross-origin iframes like VdoCipher!) ----
  let inPageRec = null;
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read recorded chunk'));
      reader.readAsDataURL(blob);
    });
  }

  function sendRuntime(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (r) => {
        if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
        resolve(r || { ok: false, error: 'No response' });
      });
    });
  }

  async function startInPageCurrentTabRecord({ title, qualityId, targetHeight, listen, onProgress, onDone, onError }) {
    if (inPageRec) return { ok: false, error: 'Already recording' };
    let stream;
    try {
      // Must run synchronously in the user's click gesture; preferCurrentTab keeps it in-place with zero extra tabs!
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser', frameRate: { ideal: 25, max: 30 } },
        audio: true,
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        systemAudio: 'exclude',
      });
    } catch (err) {
      const msg = err && err.name === 'NotAllowedError' ? 'Recording cancelled' : String((err && err.message) || err);
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }

    const origTitle = document.title;
    const cleanTitle = String(title || findTitleForElement(null) || 'Video').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim().slice(0, 80) || 'Video';

    // Prepare job + switch quality (e.g. 720p) + seek(0) + enterFocusLayout on BOTH host & iframe + PLAY!
    hideDevtoolsHighlight();
    const prep = await sendRuntime({
      type: 'PREPARE_IN_PAGE_RECORD',
      title: cleanTitle,
      url: location.href,
      qualityId,
      targetHeight,
    });
    const jobId = prep?.jobId || null;
    const videoFrameId = typeof prep?.videoFrameId === 'number' ? prep.videoFrameId : 0;

    // Ensure top frame is in focus layout even if background prep failed.
    enterFocusLayout();

    const chunks = [];
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      .find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) || '';
    let recorder;
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 3_500_000, audioBitsPerSecond: 160_000 } : undefined);
    } catch (err) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      exitFocusLayout();
      await sendRuntime({ type: 'FINISH_IN_PAGE_RECORD', videoFrameId, jobId, triggerStitch: false });
      const msg = String((err && err.message) || err);
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }

    let stopped = false;
    const stopAll = () => {
      if (stopped) return;
      stopped = true;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch (_) {}
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        stopAll();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);

    inPageRec = { recorder, stream, stop: stopAll, startedAt: Date.now(), jobId, videoFrameId };
    document.title = `● REC 0% — ${origTitle}`;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onerror = () => stopAll();
    stream.getVideoTracks()[0]?.addEventListener('ended', stopAll);

    // Poll cross-origin iframe video progress every 1.2 s for title progress + auto-stop on end!
    let retriedPlay = false;
    let sawAdvance = false;
    let lastTime = 0;
    const tick = setInterval(async () => {
      if (!inPageRec || stopped) { clearInterval(tick); return; }
      const elapsed = Math.floor((Date.now() - inPageRec.startedAt) / 1000);
      const retryPlay = !retriedPlay && elapsed >= 2;
      if (retryPlay) retriedPlay = true;

      const prog = await sendRuntime({
        type: 'POLL_TAB_VIDEO_PROGRESS',
        videoFrameId,
        jobId,
        retryPlay,
      });
      if (!inPageRec || stopped) return;

      const dur = Number(prog?.duration) || Number(prep?.duration) || 0;
      const cur = Number(prog?.currentTime) || 0;
      if (cur > lastTime + 0.1) sawAdvance = true;
      lastTime = cur;

      if (dur > 0) {
        const pct = Math.min(99, Math.round((cur / dur) * 100));
        document.title = `● REC ${pct}% (${fmtTime(cur)} / ${fmtTime(dur)}) — ${origTitle}`;
        if (onProgress) onProgress(`Recording · ${fmtTime(cur)} / ${fmtTime(dur)}`, cur / dur);
      } else {
        document.title = `● REC ${fmtTime(elapsed)} — ${origTitle}`;
        if (onProgress) onProgress(`Recording · ${fmtTime(elapsed)}`, 0.5);
      }

      // Auto-stop cleanly when video finishes (guard against triggering before seek(0) settles).
      if ((elapsed >= 2 || sawAdvance) && (prog?.ended || (dur > 3 && cur >= dur - 0.35))) {
        stopAll();
      }
    }, 1200);

    recorder.onstop = async () => {
      clearInterval(tick);
      window.removeEventListener('keydown', onKeyDown, true);
      document.title = origTitle;
      inPageRec = null;
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      exitFocusLayout();

      // Always restore iframe focus layout immediately.
      await sendRuntime({ type: 'FINISH_IN_PAGE_RECORD', videoFrameId, jobId, triggerStitch: false });

      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      if (blob.size < 1024) {
        if (onError) onError('Captured video was empty');
        return;
      }

      if (jobId) {
        try {
          if (onProgress) onProgress('Uploading...', 0.7);
          const CHUNK = 4 * 1024 * 1024;
          for (let off = 0, idx = 0; off < blob.size; off += CHUNK, idx++) {
            const slice = blob.slice(off, Math.min(blob.size, off + CHUNK));
            const base64 = await blobToBase64(slice);
            const up = await sendRuntime({
              type: 'UPLOAD_REC_CHUNK',
              jobId,
              partIndex: 0,
              append: idx > 0 ? 1 : 0,
              ext: 'webm',
              base64,
            });
            if (!up || !up.ok) throw new Error(up?.error || 'Upload failed');
          }
          if (onProgress) onProgress('Saving MP4...', 0.85);
          await sendRuntime({ type: 'FINISH_IN_PAGE_RECORD', videoFrameId, jobId, triggerStitch: true });

          // Poll until Companion finishes encoding final.mp4.
          const deadline = Date.now() + 90_000;
          while (Date.now() < deadline) {
            await sleep(700);
            const st = await sendRuntime({ type: 'GET_JOB_STATUS', jobId });
            const j = st?.job;
            if (!j) continue;
            if (j.status === 'done') {
              if (onDone) onDone('Saved final.mp4', j.outputPath || '');
              return;
            }
            if (j.status === 'error') {
              throw new Error(j.error || 'Encode failed');
            }
            if (onProgress && j.phase) {
              onProgress(j.phase, Math.max(0.85, Number(j.progress) || 0.85));
            }
          }
          if (onDone) onDone('Saved to OmniGrabRecordings', '');
          return;
        } catch (err) {
          if (onError) onError(String((err && err.message) || err));
          return;
        }
      }

      // Offline fallback: save directly in browser.
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${cleanTitle}.webm`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      if (onDone) onDone('Saved .webm', '');
    };

    try {
      recorder.start(1000);
    } catch (err) {
      stopAll();
      if (onError) onError(String((err && err.message) || err));
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, mode: 'in-page', jobId };
  }

  // ---- Focus Layout ----
  let focusState = null;
  function exitFocusLayout() {
    if (!focusState) return;
    focusState.style.remove();
    for (const [el, prev] of focusState.elements) {
      if (prev === null) el.removeAttribute('data-omnigrab-focus');
      else el.setAttribute('data-omnigrab-focus', prev);
    }
    for (const [el, old] of focusState.hidden) {
      el.style.setProperty('visibility', old[0], old[1]);
      el.style.setProperty('opacity', old[2], old[3]);
      el.style.setProperty('pointer-events', old[4], old[5]);
    }
    if (focusState.video && focusState.origControls !== undefined) {
      focusState.video.controls = focusState.origControls;
    }
    focusState = null;
  }

  function enterFocusLayout() {
    const vdoFrame = findVdoIframes()[0];
    const v = findBestVideo();
    const target = IS_VDO_FRAME ? v : (v || vdoFrame);
    if (!target) return { ok: false, error: 'No video or player frame to focus' };
    exitFocusLayout();

    const elements = new Map();
    for (let el = target; el; el = el.parentElement) {
      elements.set(el, el.getAttribute('data-omnigrab-focus'));
      el.setAttribute('data-omnigrab-focus', el === target ? 'target' : 'ancestor');
    }

    const style = document.createElement('style');
    style.textContent = [
      'html, body { overflow: hidden !important; background: #000 !important; cursor: none !important; }',
      '[data-omnigrab-focus="ancestor"] { transform: none !important; filter: none !important; perspective: none !important; overflow: visible !important; contain: none !important; clip-path: none !important; }',
      '[data-omnigrab-focus="target"] { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; z-index: 2147483000 !important; object-fit: contain !important; background: #000 !important; }',
      '[data-omnigrab-focus="ancestor"] > :not([data-omnigrab-focus]) { visibility: hidden !important; pointer-events: none !important; }',
      '#omnigrab-widget-host { display: none !important; }',
    ].join('\n');
    (document.head || document.documentElement).append(style);

    const hidden = new Map();
    let origControls;
    if (v) {
      origControls = v.controls;
      v.controls = false;
      const vr = v.getBoundingClientRect();
      const hideEl = (el) => {
        if (!el || el === v || el.contains(v) || el.tagName === 'CANVAS' || hidden.has(el)) return;
        hidden.set(el, [
          el.style.getPropertyValue('visibility'),
          el.style.getPropertyPriority('visibility'),
          el.style.getPropertyValue('opacity'),
          el.style.getPropertyPriority('opacity'),
          el.style.getPropertyValue('pointer-events'),
          el.style.getPropertyPriority('pointer-events'),
        ]);
        el.style.setProperty('visibility', 'hidden', 'important');
        el.style.setProperty('opacity', '0', 'important');
        el.style.setProperty('pointer-events', 'none', 'important');
      };
      for (const el of deepElements()) {
        if (el === v || el.contains(v)) continue;
        const r = el.getBoundingClientRect();
        if (vr.width > 0 && vr.height > 0 && inControlBand(r, vr)) {
          if (clickable(el) || (r.width >= vr.width * 0.5 && r.height <= 40)) {
            hideEl(el);
          }
        }
      }
    }

    focusState = { style, elements, hidden, video: v, origControls };
    return { ok: true, focused: target.tagName.toLowerCase() };
  }

  // ---- Multi-video frame status reporting ----
  function getFrameStatus() {
    const ogImg = getOgImage();
    const videos = [];

    for (const v of findAllVideos()) {
      const r = v.getBoundingClientRect();
      if (r.width < 80 && r.height < 60 && v.readyState === 0 && !v.currentSrc) continue;
      const src = v.currentSrc || v.src || '';
      const poster = (v.poster && v.poster.startsWith('http')) ? v.poster : ogImg;
      const snap = snapshotVideo(v);
      videos.push({
        videoKey: getVideoKey(v),
        title: findTitleForElement(v),
        duration: finite(v.duration),
        currentTime: finite(v.currentTime),
        paused: v.paused,
        ended: v.ended,
        readyState: v.readyState,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        src,
        isBlob: src.startsWith('blob:'),
        isVdoCipher: IS_VDO_FRAME,
        poster,
        thumbnail: snap || poster || '',
        rect: IS_TOP ? getElementRect(v) : null,
      });
    }

    // Also include VdoCipher iframes on the host page so rect/title are available even cross-origin.
    const vdoIframes = findVdoIframes();
    for (const frame of vdoIframes) {
      videos.push({
        videoKey: getVideoKey(frame),
        title: findTitleForElement(frame),
        duration: 0,
        currentTime: 0,
        paused: true,
        ended: false,
        readyState: 0,
        videoWidth: 0,
        videoHeight: 0,
        src: '',
        isBlob: false,
        isVdoCipher: true,
        isIframePlaceholder: true,
        poster: ogImg,
        thumbnail: ogImg || '',
        rect: IS_TOP ? getElementRect(frame) : null,
      });
    }

    const iframeRects = [];
    if (IS_TOP) {
      for (const iframe of document.querySelectorAll('iframe')) {
        const ir = iframe.getBoundingClientRect();
        if (ir.width < 180 || ir.height < 100) continue;
        const rect = getElementRect(iframe);
        if (!rect) continue;
        const src = iframe.getAttribute('src') || iframe.src || '';
        let origin = '';
        try { origin = new URL(src, location.href).origin; } catch (_) {}
        iframeRects.push({
          src: iframe.src || src,
          origin,
          rect,
          videoKey: getVideoKey(iframe),
          title: findTitleForElement(iframe),
        });
      }
    }

    const best = videos.find((x) => !x.isIframePlaceholder && x.duration > 0)
      || videos.find((x) => !x.isIframePlaceholder)
      || videos[0]
      || null;

    return {
      hasVideo: Boolean(best && !best.isIframePlaceholder),
      hasVdoIframe: vdoIframes.length > 0,
      isVdoFrame: IS_VDO_FRAME,
      isTop: IS_TOP,
      recorderMode: RECORDER_MODE,
      frameUrl: location.href,
      title: best ? best.title : findTitleForElement(null),
      duration: best ? best.duration : 0,
      currentTime: best ? best.currentTime : 0,
      paused: best ? best.paused : true,
      ended: best ? best.ended : false,
      readyState: best ? best.readyState : 0,
      videoWidth: best ? best.videoWidth : 0,
      videoHeight: best ? best.videoHeight : 0,
      src: best ? best.src : '',
      isBlob: best ? best.isBlob : false,
      isVdoCipher: IS_VDO_FRAME || vdoIframes.length > 0,
      poster: best ? best.poster : ogImg,
      thumbnail: best ? best.thumbnail : (ogImg || ''),
      videos,
      iframeRects,
    };
  }

  // ---- Commands from background.js / popup.js ----
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.omnigrab) return false;

    const run = async () => {
      switch (msg.action) {
        case 'GET_STATUS':
          return { ok: true, status: getFrameStatus() };
        case 'GET_STORAGE': {
          const readStore = (store) => {
            const out = {};
            try {
              for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                if (!k) continue;
                const v = store.getItem(k);
                if (typeof v === 'string' && v.length <= 100_000) out[k] = v;
              }
            } catch (_) {}
            return out;
          };
          return {
            ok: true,
            origin: location.origin,
            userAgent: navigator.userAgent,
            localStorage: readStore(window.localStorage),
            sessionStorage: readStore(window.sessionStorage),
          };
        }
        case 'GET_QUALITIES':
          return await getQualities();
        case 'VDO_CONTROL':
          return await callMain('VDO_CONTROL', { cmd: msg.cmd, seconds: msg.seconds });
        case 'SET_QUALITY':
          return await setQuality({ qualityId: msg.qualityId, height: msg.height, videoKey: msg.videoKey || '' });
        case 'MAX_QUALITY':
          return await setQuality({});
        case 'SET_OVERLAY_HIDDEN':
          if (dtHighlight && dtHighlight.box) {
            dtHighlight.box.style.visibility = msg.hidden ? 'hidden' : '';
          }
          return { ok: true };
        case 'HIGHLIGHT_VIDEO':
          return highlightVideo(msg.videoKey);
        case 'SNAPSHOT_VIDEO': {
          let el = (msg.videoKey && elByKey.get(msg.videoKey)) || findBestVideo();
          if (!el || el.tagName !== 'VIDEO') return { ok: false, error: 'No video element' };
          const dataUrl = snapshotVideo(el);
          return dataUrl ? { ok: true, dataUrl } : { ok: false, error: 'Canvas snapshot unavailable' };
        }
        case 'SHOW_DEVTOOLS_HIGHLIGHT':
          return showDevtoolsHighlight(msg.videoKey, msg.metaLabel || '');
        case 'HIDE_DEVTOOLS_HIGHLIGHT':
          hideDevtoolsHighlight();
          return { ok: true };
        case 'PLAY': {
          const v = findBestVideo();
          if (!v) return { ok: false, error: 'No video in frame' };
          try {
            await Promise.race([v.play(), sleep(6000)]);
          } catch (e) {
            return { ok: false, error: String(e.message || e) };
          }
          return { ok: true, status: getFrameStatus() };
        }
        case 'PAUSE': {
          const v = findBestVideo();
          if (!v) return { ok: false, error: 'No video in frame' };
          v.pause();
          return { ok: true, status: getFrameStatus() };
        }
        case 'SET_MUTED': {
          const v = findBestVideo();
          if (!v) return { ok: false, error: 'No video in frame' };
          v.muted = Boolean(msg.muted);
          return { ok: true, muted: v.muted };
        }
        case 'SEEK': {
          const v = findBestVideo();
          if (!v) return { ok: false, error: 'No video in frame' };
          const target = Math.max(0, Number(msg.seconds) || 0);
          const maxT = Number.isFinite(v.duration) && v.duration > 0 ? Math.min(target, Math.max(0, v.duration - 0.1)) : target;
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              v.removeEventListener('seeked', finish);
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(finish, 8000);
            v.addEventListener('seeked', finish, { once: true });
            try { v.currentTime = maxT; } catch (_) { finish(); }
          });
          return { ok: true, status: getFrameStatus() };
        }
        case 'ENTER_FOCUS_LAYOUT':
          return enterFocusLayout();
        case 'EXIT_FOCUS_LAYOUT':
          exitFocusLayout();
          return { ok: true };
        case 'WIDGET_REFRESH':
          if (widgetApi) widgetApi.refresh();
          return { ok: true };
        default:
          return { ok: false, error: 'Unknown action' };
      }
    };

    run().then(sendResponse).catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  });

  // ---- Floating widget (top frame only, Shadow DOM, obsidian + cobalt design) ----
  let widgetApi = null;
  function fmtBytes(b) {
    if (!b || b <= 0) return '';
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  }
  function fmtTime(s) {
    s = Math.max(0, Math.round(Number(s) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
  }

  function initWidget() {
    if (!IS_TOP || RECORDER_MODE || !document.body) return;
    if (document.getElementById('omnigrab-widget-host')) return;
    chrome.storage.local.get({ showFloatingWidget: true }, (prefs) => {
      if (!prefs.showFloatingWidget) return;
      mountWidget();
    });
  }

  function mountWidget() {
    if (document.getElementById('omnigrab-widget-host')) return;
    const host = document.createElement('div');
    host.id = 'omnigrab-widget-host';
    host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483600;display:none;pointer-events:auto;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; direction: ltr; text-align: left; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
      * { box-sizing: border-box; }
      .wrap { direction: ltr; text-align: left; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; color: #f4f4f5; }
      .fab {
        display: inline-flex; align-items: center; gap: 7px; height: 36px;
        background: rgba(17, 18, 20, 0.94); backdrop-filter: blur(14px);
        color: #f4f4f5; border: 1px solid rgba(255,255,255,0.14);
        border-radius: 999px; padding: 0 14px; font-size: 12.5px; font-weight: 600;
        cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.45);
        transition: background .12s, border-color .12s;
      }
      .fab:hover { background: #1f2228; border-color: rgba(255,255,255,0.24); }
      .count { background: #3b82f6; color: #fff; font-size: 10.5px; font-weight: 700; padding: 0 6px; border-radius: 99px; line-height: 17px; }
      .rec-dot { width: 7px; height: 7px; border-radius: 50%; background: #ef4444; animation: pulse 1.2s ease-in-out infinite; display: none; }
      .rec-dot.on { display: inline-block; }
      @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
      .panel {
        position: relative;
        direction: ltr; text-align: left;
        width: 344px; max-height: 460px;
        background: #111214; border: 1px solid rgba(255,255,255,0.1);
        border-radius: 14px; box-shadow: 0 20px 50px rgba(0,0,0,0.62);
        display: none; flex-direction: column; overflow: hidden;
      }
      .panel.open { display: flex; }
      .hdr {
        display: flex; align-items: center; justify-content: space-between;
        padding: 10px 12px; border-bottom: 1px solid rgba(255,255,255,0.08);
      }
      .hdr-left { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; }
      .hdr-count { font-size: 11px; color: #9ca3af; font-weight: 500; }
      .close {
        width: 24px; height: 24px; border: 0; background: none; color: #9ca3af;
        display: inline-flex; align-items: center; justify-content: center;
        cursor: pointer; border-radius: 6px;
      }
      .close:hover { background: rgba(255,255,255,0.08); color: #fff; }
      .cards { padding: 10px; display: flex; flex-direction: column; gap: 9px; overflow-y: auto; max-height: 360px; }
      .card {
        background: #191b1f; border: 1px solid rgba(255,255,255,0.08);
        box-shadow: inset 0 1px 0 rgba(255,255,255,0.05);
        border-radius: 11px; padding: 10px; display: flex; flex-direction: column; gap: 9px;
      }
      .card-top { display: flex; gap: 10px; align-items: flex-start; }
      .thumb {
        position: relative; width: 104px; height: 59px; flex-shrink: 0;
        border-radius: 7px; overflow: hidden; background: #09090b;
        border: 1px solid rgba(255,255,255,0.08);
        cursor: pointer;
      }
      .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .thumb img.empty { display: none; }
      .thumb video.hover-vid {
        position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;
        display: block; opacity: 0; z-index: 2; transition: opacity .18s ease;
      }
      .thumb.playing video.hover-vid { opacity: 1; }
      .thumb-prog {
        position: absolute; left: 0; right: 0; bottom: 0; height: 2px;
        background: rgba(255,255,255,0.2); z-index: 4; display: none;
      }
      .thumb.playing .thumb-prog { display: block; }
      .thumb-prog > i { display: block; height: 100%; width: 0%; background: #3b82f6; }
      .thumb-ph { position: absolute; inset: 0; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; color: #52525b; z-index: 0; }
      .dur {
        position: absolute; right: 4px; bottom: 4px; z-index: 5; pointer-events: none;
        background: rgba(0,0,0,0.84); color: #fff; font-size: 9.5px; font-weight: 600;
        padding: 1px 4px; border-radius: 4px; font-variant-numeric: tabular-nums;
      }
      .tag {
        position: absolute; left: 4px; top: 4px; z-index: 5; pointer-events: none;
        background: rgba(0,0,0,0.72); color: #e4e4e7; font-size: 9px; font-weight: 600;
        padding: 1px 4px; border-radius: 4px;
      }
      .cinfo { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }
      .ctitle {
        unicode-bidi: plaintext; text-align: start;
        font-size: 12px; font-weight: 600; color: #f4f4f5;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
        line-height: 1.3;
      }
      .cmeta { font-size: 11px; color: #9ca3af; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .pills { display: flex; flex-wrap: wrap; gap: 5px; }
      .pill {
        border: 1px solid rgba(255,255,255,0.08); background: #23262d; color: #d4d4d8;
        border-radius: 999px; padding: 3px 9px; font-size: 11px; font-weight: 500;
        cursor: pointer; font-variant-numeric: tabular-nums; transition: background .12s, color .12s, border-color .12s;
      }
      .pill:hover { background: #2d313a; color: #fff; }
      .pill.sel { background: #3b82f6; border-color: #3b82f6; color: #fff; font-weight: 600; }
      .pill.switching { opacity: 0.65; animation: pulse 0.9s ease-in-out infinite; }
      .acts { display: flex; gap: 7px; align-items: center; }
      .modal-wrap {
        position: absolute; inset: 0; z-index: 20;
        background: rgba(9, 10, 12, 0.95); backdrop-filter: blur(8px);
        display: none; flex-direction: column; padding: 11px; gap: 9px;
      }
      .modal-wrap.open { display: flex; }
      .modal-hdr { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; font-weight: 600; }
      .modal-media {
        width: 100%; aspect-ratio: 16 / 9; background: #000;
        border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,0.1);
        display: flex; align-items: center; justify-content: center;
      }
      .modal-media video, .modal-media img { width: 100%; height: 100%; object-fit: contain; display: block; }
      .modal-input {
        width: 100%; background: #191b1f; color: #f4f4f5;
        border: 1px solid rgba(255,255,255,0.14); border-radius: 7px;
        padding: 7px 9px; font-size: 12px; outline: none;
      }
      .modal-input:focus { border-color: #3b82f6; }
      .cta {
        flex: 1; height: 32px; border: 0; border-radius: 8px;
        background: #3b82f6; color: #fff; font-size: 12px; font-weight: 600;
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        cursor: pointer; transition: background .12s;
      }
      .cta:hover { background: #2563eb; }
      .prog { background: #191b1f; border-top: 1px solid rgba(255,255,255,0.08); padding: 9px 12px; display: none; }
      .prog.show { display: block; }
      .prog-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 11.5px; color: #e4e4e7; font-variant-numeric: tabular-nums; }
      .prog-right { display: inline-flex; align-items: center; gap: 7px; flex-shrink: 0; }
      .stop-btn {
        border: 1px solid rgba(255,255,255,0.16); background: #23262d; color: #f4f4f5;
        border-radius: 5px; padding: 2px 7px; font-size: 10.5px; font-weight: 500; cursor: pointer;
      }
      .stop-btn:hover { background: #2f343e; }
      .bar { height: 3px; background: rgba(255,255,255,0.1); border-radius: 99px; overflow: hidden; margin-top: 6px; }
      .bar i { display: block; height: 100%; width: 0%; background: #3b82f6; transition: width .3s; }
      .msg { padding: 0 12px 8px; font-size: 11px; color: #f8a5a8; display: none; }
      .msg.show { display: block; }
      .toast {
        display: none; align-items: center; gap: 8px;
        background: #191b1f; border: 1px solid rgba(34,197,94,0.45);
        border-radius: 10px; padding: 8px 11px; font-size: 12px; color: #f4f4f5;
        box-shadow: 0 12px 30px rgba(0,0,0,0.5);
      }
      .toast.show { display: flex; }
      .toast-btn {
        border: 1px solid rgba(255,255,255,0.14); background: #23262d; color: #f4f4f5;
        border-radius: 6px; padding: 3px 8px; font-size: 11px; font-weight: 500; cursor: pointer;
      }
      .toast-btn:hover { background: #2f343e; }
      .foot {
        padding: 7px 12px; border-top: 1px solid rgba(255,255,255,0.06);
        font-size: 10.5px; color: #71717a; display: flex; justify-content: space-between;
      }
    `;

    const dlSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
    const playSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
    const closeSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <div class="hdr">
        <div class="hdr-left"><span>Video Saver</span><span class="hdr-count" id="vs-count"></span></div>
        <button class="close" title="Close">${closeSvg}</button>
      </div>
      <div class="cards" id="vs-cards"></div>
      <div class="prog" id="vs-prog">
        <div class="prog-top">
          <span id="vs-phase">Saving</span>
          <span class="prog-right"><span id="vs-pct">0%</span><button class="stop-btn" id="vs-stop" title="Stop">Stop</button></span>
        </div>
        <div class="bar"><i id="vs-bar"></i></div>
      </div>
      <div class="msg" id="vs-msg"></div>
      <div class="foot"><span>by COCONAT10MEN</span><span id="vs-helper"></span></div>
      <div class="modal-wrap" id="vs-modal">
        <div class="modal-hdr">
          <span>Preview</span>
          <button class="close" id="vs-modal-close" title="Close">${closeSvg}</button>
        </div>
        <div class="modal-media" id="vs-modal-media"></div>
        <input class="modal-input" id="vs-modal-title" type="text" placeholder="Video name">
        <button class="cta" id="vs-modal-save" style="flex:0 0 34px">Save</button>
      </div>
    `;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.id = 'vs-toast';
    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.innerHTML = `<i class="rec-dot" id="vs-fab-dot"></i><span id="vs-fab-icon">${dlSvg}</span><span id="vs-fab-label">Save</span><span class="count" id="vs-fab-count" style="display:none"></span>`;
    wrap.append(toast, panel, fab);
    shadow.append(style, wrap);
    document.body.append(host);

    const $ = (id) => shadow.getElementById(id);
    const selectedQuality = new Map(); // item.id -> quality obj
    const customTitles = new Map();    // item.id -> edited title
    const switchingItems = new Set();  // item.id currently switching quality
    const hoverClipCache = new Map();  // item.id -> preview MP4 url
    let isOpen = false;
    let lastItemsJson = '';
    let lastCanAutoParallel = false;
    let lastCompanionOk = false;
    let lastDoneTaskId = '';
    let lastErrTaskKey = '';
    let sawRunningTaskId = '';
    let modalItem = null;
    let modalOpen = false;
    let modalFrameTimer = null;

    const clearModalTimer = () => {
      if (modalFrameTimer) { clearTimeout(modalFrameTimer); modalFrameTimer = null; }
    };

    const closeWidgetPreview = () => {
      modalOpen = false;
      clearModalTimer();
      const v = $('vs-modal-media').querySelector('video');
      if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {} }
      $('vs-modal').classList.remove('open');
      modalItem = null;
    };

    const attachHoverPreview = (thumb, item, imgEl, phEl, durEl) => {
      let intentTimer = null;
      let frameTimer = null;
      let vidEl = null;
      let active = false;
      let reelIdx = 0;
      let triedClip = false;
      const origSrc = item.thumbnail || '';

      const prog = document.createElement('div');
      prog.className = 'thumb-prog';
      const bar = document.createElement('i');
      prog.append(bar);
      thumb.append(prog);

      const showImg = (src) => {
        if (!src || !imgEl) return;
        imgEl.src = src;
        imgEl.classList.remove('empty');
        if (phEl) phEl.style.display = 'none';
      };

      const clearTimers = () => {
        if (intentTimer) { clearTimeout(intentTimer); intentTimer = null; }
        if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
      };

      const removeVideo = () => {
        if (vidEl) {
          try { vidEl.pause(); vidEl.removeAttribute('src'); vidEl.load(); } catch (_) {}
          vidEl.remove();
          vidEl = null;
        }
      };

      const stop = () => {
        active = false;
        triedClip = false;
        hideDevtoolsHighlight();
        clearTimers();
        thumb.classList.remove('playing');
        bar.style.width = '0%';
        removeVideo();
        if (imgEl) {
          if (origSrc) showImg(origSrc);
          else {
            imgEl.classList.add('empty');
            imgEl.removeAttribute('src');
            if (phEl) phEl.style.display = '';
          }
        }
      };

      const startFrameLoop = () => {
        if (!active) return;
        removeVideo();
        const reel = Array.isArray(item.hoverReel) ? item.hoverReel : [];
        if (item.isProtected && !item.isPlaying && reel.length >= 2) {
          thumb.classList.add('playing');
          const cycle = () => {
            if (!active) return;
            reelIdx = (reelIdx + 1) % reel.length;
            showImg(reel[reelIdx]);
            frameTimer = setTimeout(cycle, 450);
          };
          frameTimer = setTimeout(cycle, 450);
          return;
        }
        if (!item.videoKey && !item.rect && item.targetFrameId === undefined) return;
        const tick = () => {
          if (!active) return;
          chrome.runtime.sendMessage({
            type: 'GET_HOVER_PREVIEW',
            itemId: item.id,
            videoKey: item.videoKey || '',
            frameId: item.frameId ?? 0,
            targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
            isVdoCipher: Boolean(item.isVdoCipher),
            rect: item.rect || null,
            isProtected: Boolean(item.isProtected),
          }, (r) => {
            if (!active) return;
            if (!chrome.runtime.lastError && r && r.ok && r.dataUrl) {
              showImg(r.dataUrl);
              thumb.classList.add('playing');
              frameTimer = setTimeout(tick, r.fast ? 140 : 600);
            } else {
              frameTimer = setTimeout(tick, 600);
            }
          });
        };
        tick();
      };

      const mountVideo = (url, onFail) => {
        if (!active || !url) { if (onFail) onFail(); return; }
        removeVideo();
        const v = document.createElement('video');
        v.className = 'hover-vid';
        v.src = url;
        v.muted = true;
        v.playsInline = true;
        v.autoplay = true;
        v.loop = true;
        v.addEventListener('playing', () => { if (active) thumb.classList.add('playing'); });
        v.addEventListener('timeupdate', () => {
          if (v.duration > 0) bar.style.width = `${Math.min(100, (v.currentTime / v.duration) * 100)}%`;
        });
        v.addEventListener('error', () => {
          if (!active) return;
          removeVideo();
          if (onFail) onFail();
          else startFrameLoop();
        });
        thumb.append(v);
        vidEl = v;
        v.play().catch(() => {
          if (!active) return;
          removeVideo();
          if (onFail) onFail();
          else startFrameLoop();
        });
      };

      const startCompanionClip = (forceClip = false) => {
        if (!active || triedClip) { startFrameLoop(); return; }
        triedClip = true;
        const streamArg = item.stream || (item.previewUrl ? { url: item.previewUrl, type: 'direct', encrypted: false } : null);
        if (!streamArg || streamArg.encrypted) { startFrameLoop(); return; }
        chrome.runtime.sendMessage({
          type: 'GET_HOVER_PREVIEW',
          itemId: item.id,
          stream: streamArg,
          forceClip,
          videoKey: item.videoKey || '',
          frameId: item.frameId ?? 0,
          targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
          isVdoCipher: Boolean(item.isVdoCipher),
          rect: item.rect || null,
        }, (r) => {
          if (!active) return;
          if (chrome.runtime.lastError || !r || !r.ok) { startFrameLoop(); return; }
          if (r.duration > 0 && !item.duration && durEl) {
            item.duration = r.duration;
            durEl.textContent = fmtTime(r.duration);
            durEl.style.display = '';
          }
          if (r.kind === 'video' && r.url) {
            hoverClipCache.set(item.id, r.url);
            mountVideo(r.url, () => startFrameLoop());
          } else if (r.kind === 'frame' && r.dataUrl) {
            showImg(r.dataUrl);
            thumb.classList.add('playing');
            startFrameLoop();
          } else {
            startFrameLoop();
          }
        });
      };

      thumb.addEventListener('mouseenter', () => {
        if (intentTimer) clearTimeout(intentTimer);
        active = true;
        triedClip = false;
        const metaTxt = [
          item.isProtected ? 'player' : 'video',
          (selectedQuality.get(item.id) || item.defaultQuality)?.label || '',
          item.duration > 0 ? fmtTime(item.duration) : '',
        ].filter(Boolean).join(' · ');
        showDevtoolsHighlight(item.videoKey, metaTxt);
        intentTimer = setTimeout(() => {
          if (!active) return;
          if (item.previewUrl) { mountVideo(item.previewUrl, () => startCompanionClip(true)); return; }
          const cached = hoverClipCache.get(item.id);
          if (cached) { mountVideo(cached, () => startFrameLoop()); return; }
          if (item.stream && !item.stream.encrypted && (item.stream.type === 'hls' || item.stream.type === 'dash')) {
            startCompanionClip(false);
            return;
          }
          startFrameLoop();
        }, 160);
      });
      thumb.addEventListener('mouseleave', stop);
    };

    const triggerWidgetAction = (item, chosen, canAutoParallel) => {
      showMsg('');
      const title = customTitles.get(item.id) || item.title;
      const sections = 'auto';
      const isRec = item.mode === 'record' || item.isProtected;
      const runInPage = () => {
        isOpen = false;
        panel.classList.remove('open');
        startInPageCurrentTabRecord({
          title,
          qualityId: chosen?.id,
          targetHeight: chosen?.height || 0,
          listen: false,
          onProgress: (phase, frac) => {
            $('vs-prog').classList.add('show');
            $('vs-phase').textContent = phase;
            $('vs-pct').textContent = `${Math.round(frac * 100)}%`;
            $('vs-bar').style.width = `${Math.round(frac * 100)}%`;
            $('vs-fab-dot').classList.add('on');
            $('vs-fab-icon').style.display = 'none';
            $('vs-fab-label').textContent = 'Stop';
          },
          onDone: (msg, outputPath) => {
            $('vs-prog').classList.remove('show');
            $('vs-fab-dot').classList.remove('on');
            $('vs-fab-icon').style.display = 'inline-flex';
            $('vs-fab-label').textContent = 'Save';
            showDoneToast(msg || 'Saved final.mp4', outputPath || '');
          },
          onError: (err) => {
            $('vs-prog').classList.remove('show');
            $('vs-fab-dot').classList.remove('on');
            $('vs-fab-icon').style.display = 'inline-flex';
            $('vs-fab-label').textContent = 'Save';
            isOpen = true;
            panel.classList.add('open');
            showMsg(err);
          },
        });
      };
      if (isRec && !canAutoParallel && !(lastCompanionOk && (item.duration || 0) >= 30)) {
        runInPage();
        return;
      }
      chrome.runtime.sendMessage({
        type: isRec ? 'START_PARALLEL_RECORD' : 'DOWNLOAD_STREAM',
        stream: item.stream || undefined,
        variantUrl: chosen?.url || undefined,
        qualityId: chosen?.id,
        targetHeight: chosen?.height || 0,
        title,
        sections,
      }, (r) => {
        if (r && r.needsDisplayMedia) {
          runInPage();
          return;
        }
        if (r && !r.ok) showMsg(r.error || 'Could not start');
        refresh();
      });
    };

    const openWidgetPreview = (item) => {
      clearModalTimer();
      modalItem = item;
      modalOpen = true;
      const media = $('vs-modal-media');
      media.innerHTML = '';

      const showLiveFrames = () => {
        if (!modalOpen || modalItem?.id !== item.id) return;
        clearModalTimer();
        let img = media.querySelector('img');
        if (!img) {
          media.innerHTML = '';
          if (item.thumbnail) {
            img = document.createElement('img');
            img.src = item.thumbnail;
            media.append(img);
          } else {
            media.innerHTML = '<div style="color:#9ca3af;font-size:11.5px">Loading preview…</div>';
          }
        }
        if (!item.videoKey && !item.rect && item.targetFrameId === undefined) return;
        const tick = () => {
          if (!modalOpen || modalItem?.id !== item.id) return;
          chrome.runtime.sendMessage({
            type: 'GET_HOVER_PREVIEW',
            itemId: item.id,
            videoKey: item.videoKey || '',
            frameId: item.frameId ?? 0,
            targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
            isVdoCipher: Boolean(item.isVdoCipher),
            rect: item.rect || null,
            isProtected: Boolean(item.isProtected),
          }, (r) => {
            if (!modalOpen || modalItem?.id !== item.id) return;
            if (!chrome.runtime.lastError && r && r.ok && r.dataUrl) {
              let curImg = media.querySelector('img');
              if (!curImg) {
                media.innerHTML = '';
                curImg = document.createElement('img');
                media.append(curImg);
              }
              curImg.src = r.dataUrl;
              modalFrameTimer = setTimeout(tick, r.fast ? 150 : 650);
            } else {
              modalFrameTimer = setTimeout(tick, 650);
            }
          });
        };
        tick();
      };

      const mountModalVideo = (url, loop = false, onFail = null) => {
        media.innerHTML = '';
        const v = document.createElement('video');
        v.src = url;
        v.controls = true;
        v.muted = true;
        v.playsInline = true;
        v.autoplay = true;
        v.loop = loop;
        v.addEventListener('error', () => {
          if (!modalOpen || modalItem?.id !== item.id) return;
          if (onFail) onFail();
          else showLiveFrames();
        });
        media.append(v);
        v.play().catch(() => {
          if (!modalOpen || modalItem?.id !== item.id) return;
          if (onFail) onFail();
          else showLiveFrames();
        });
      };

      const requestModalClip = (forceClip = false) => {
        const streamArg = item.stream || (item.previewUrl ? { url: item.previewUrl, type: 'direct', encrypted: false } : null);
        if (!streamArg || streamArg.encrypted) { showLiveFrames(); return; }
        chrome.runtime.sendMessage({
          type: 'GET_HOVER_PREVIEW',
          itemId: item.id,
          stream: streamArg,
          forceClip,
        }, (r) => {
          if (!modalOpen || modalItem?.id !== item.id) return;
          if (!chrome.runtime.lastError && r && r.ok && r.kind === 'video' && r.url) {
            hoverClipCache.set(item.id, r.url);
            mountModalVideo(r.url, true, showLiveFrames);
          } else {
            showLiveFrames();
          }
        });
      };

      if (item.previewUrl) {
        mountModalVideo(item.previewUrl, false, () => requestModalClip(true));
      } else if (hoverClipCache.get(item.id)) {
        mountModalVideo(hoverClipCache.get(item.id), true, showLiveFrames);
      } else if (item.stream && !item.stream.encrypted && (item.stream.type === 'hls' || item.stream.type === 'dash')) {
        if (item.thumbnail) {
          const img = document.createElement('img');
          img.src = item.thumbnail;
          media.append(img);
        } else {
          media.innerHTML = '<div style="color:#9ca3af;font-size:11.5px">Loading preview…</div>';
        }
        requestModalClip(false);
      } else {
        showLiveFrames();
      }

      const chosen = selectedQuality.get(item.id) || item.defaultQuality;
      const qLabel = chosen?.label ? ` ${chosen.label}` : '';
      $('vs-modal-title').value = customTitles.get(item.id) || item.title || '';
      $('vs-modal-save').textContent = (item.mode === 'record' || item.isProtected) ? `Record${qLabel}` : `Download${qLabel}`;
      $('vs-modal').classList.add('open');
    };

    $('vs-modal-close').onclick = closeWidgetPreview;
    $('vs-modal-title').addEventListener('input', (e) => {
      if (modalItem) customTitles.set(modalItem.id, e.target.value);
    });
    $('vs-modal-save').onclick = () => {
      if (!modalItem) return;
      const item = modalItem;
      const t = $('vs-modal-title').value.trim() || item.title;
      customTitles.set(item.id, t);
      const chosen = selectedQuality.get(item.id) || item.defaultQuality || null;
      closeWidgetPreview();
      triggerWidgetAction(item, chosen, lastCanAutoParallel);
    };

    const showDoneToast = (text, outputPath) => {
      toast.innerHTML = '';
      toast.append(Object.assign(document.createElement('span'), { textContent: text }));
      if (outputPath) {
        const playBtn = document.createElement('button');
        playBtn.className = 'toast-btn';
        playBtn.textContent = 'Play';
        playBtn.onclick = () => chrome.runtime.sendMessage({ type: 'PLAY_FILE', path: outputPath });
        const folderBtn = document.createElement('button');
        folderBtn.className = 'toast-btn';
        folderBtn.textContent = 'Open folder';
        folderBtn.onclick = () => chrome.runtime.sendMessage({ type: 'OPEN_FOLDER', path: outputPath });
        toast.append(playBtn, folderBtn);
      }
      const x = document.createElement('button');
      x.className = 'toast-btn';
      x.textContent = '×';
      x.onclick = () => toast.classList.remove('show');
      toast.append(x);
      toast.classList.add('show');
      isOpen = true;
      panel.classList.add('open');
      $('vs-prog').classList.remove('show');
    };

    const showMsg = (txt) => {
      const el = $('vs-msg');
      el.textContent = txt || '';
      el.classList.toggle('show', Boolean(txt));
    };

    const renderCards = (items, canAutoParallel = false) => {
      lastCanAutoParallel = Boolean(canAutoParallel);
      const box = $('vs-cards');
      box.innerHTML = '';
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'card';
        card.addEventListener('mouseenter', () => {
          const metaTxt = [
            item.isProtected ? 'player' : 'video',
            (selectedQuality.get(item.id) || item.defaultQuality)?.label || '',
            item.duration > 0 ? fmtTime(item.duration) : '',
          ].filter(Boolean).join(' · ');
          showDevtoolsHighlight(item.videoKey, metaTxt);
        });
        card.addEventListener('mouseleave', () => hideDevtoolsHighlight());

        const quals = item.qualities || [];
        let chosen = selectedQuality.get(item.id);
        if (quals.length) {
          if (chosen) {
            const reconciled = quals.find((q) => String(q.id) === String(chosen.id))
              || (chosen.height > 0 && quals.find((q) => q.height === chosen.height))
              || quals.find((q) => q.label === chosen.label)
              || null;
            chosen = reconciled || item.defaultQuality || quals[0];
          } else {
            chosen = item.defaultQuality || quals[0];
          }
          selectedQuality.set(item.id, chosen);
        }

        const top = document.createElement('div');
        top.className = 'card-top';
        const thumb = document.createElement('div');
        thumb.className = 'thumb';
        thumb.title = 'Hover to preview · Click to expand';
        const phEl = document.createElement('div');
        phEl.className = 'thumb-ph';
        phEl.innerHTML = playSvg;
        const imgEl = document.createElement('img');
        imgEl.className = 'thumb-img' + (item.thumbnail ? '' : ' empty');
        if (item.thumbnail) {
          imgEl.src = item.thumbnail;
          phEl.style.display = 'none';
        }
        imgEl.onerror = () => {
          imgEl.classList.add('empty');
          phEl.style.display = '';
        };
        thumb.append(phEl, imgEl);
        if (item.isProtected) {
          thumb.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'Protected' }));
        } else if (chosen && chosen.height >= 720) {
          thumb.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'HD' }));
        }
        const durEl = document.createElement('span');
        durEl.className = 'dur';
        if (item.duration > 0) {
          durEl.textContent = fmtTime(item.duration);
        } else {
          durEl.style.display = 'none';
        }
        thumb.append(durEl);
        attachHoverPreview(thumb, item, imgEl, phEl, durEl);
        thumb.onclick = () => openWidgetPreview(item);

        const info = document.createElement('div');
        info.className = 'cinfo';
        const titleEl = document.createElement('div');
        titleEl.className = 'ctitle';
        titleEl.textContent = customTitles.get(item.id) || item.title;
        const metaEl = document.createElement('div');
        metaEl.className = 'cmeta';
        const sizeLabel = chosen?.sizeBytes ? fmtBytes(chosen.sizeBytes) : (item.size ? fmtBytes(item.size) : '');
        metaEl.textContent = [item.host || location.hostname, sizeLabel].filter(Boolean).join(' · ');
        info.append(titleEl, metaEl);
        top.append(thumb, info);
        card.append(top);

        // Quality pills
        if (quals.length > 0) {
          const pills = document.createElement('div');
          pills.className = 'pills';
          const isSwitching = switchingItems.has(item.id);
          for (const q of quals) {
            const isSel = Boolean(chosen && String(chosen.id) === String(q.id));
            const p = document.createElement('button');
            p.className = 'pill' + (isSel ? ' sel' : '') + (isSel && isSwitching ? ' switching' : '');
            p.textContent = q.label;
            p.onclick = () => {
              selectedQuality.set(item.id, q);
              const shouldSwitchLive = item.mode === 'record' || item.isProtected || Boolean(item.videoKey);
              if (shouldSwitchLive) {
                switchingItems.add(item.id);
                renderCards(items, lastCanAutoParallel);
                chrome.runtime.sendMessage({
                  type: 'SWITCH_QUALITY',
                  frameId: item.frameId ?? 0,
                  targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
                  qualitiesFrameId: item.qualitiesFrameId,
                  isVdoCipher: Boolean(item.isVdoCipher),
                  videoKey: item.videoKey || '',
                  qualityId: q.id,
                  height: q.height || 0,
                }, () => {
                  switchingItems.delete(item.id);
                  renderCards(items, lastCanAutoParallel);
                });
              } else {
                renderCards(items, lastCanAutoParallel);
              }
            };
            pills.append(p);
          }
          card.append(pills);
        }

        // Actions
        const acts = document.createElement('div');
        acts.className = 'acts';
        const cta = document.createElement('button');
        cta.className = 'cta';
        const qTxt = chosen?.label ? ` ${chosen.label}` : '';
        cta.innerHTML = `${dlSvg}<span>${(item.mode === 'record' || item.isProtected) ? `Record${qTxt}` : `Download${qTxt}`}</span>`;
        cta.onclick = () => triggerWidgetAction(item, chosen, lastCanAutoParallel);
        acts.append(cta);
        card.append(acts);
        box.append(card);
      }
    };

    const refresh = () => {
      chrome.runtime.sendMessage({ type: 'GET_TAB_STATE' }, (resp) => {
        if (chrome.runtime.lastError || !resp) return;
        const { mediaItems = [], activeTask = null, companion = null, canAutoParallel = false } = resp;
        lastCompanionOk = Boolean(companion?.ok);
        const shouldShow = mediaItems.length > 0 || Boolean(activeTask) || Boolean(inPageRec);
        host.style.display = shouldShow ? 'block' : 'none';
        if (!shouldShow) return;

        $('vs-count').textContent = mediaItems.length ? `${mediaItems.length} video${mediaItems.length > 1 ? 's' : ''}` : '';
        $('vs-helper').textContent = companion?.ok ? 'Helper ready' : '';

        const fc = $('vs-fab-count');
        if (mediaItems.length > 1) {
          fc.style.display = 'inline-block';
          fc.textContent = String(mediaItems.length);
        } else {
          fc.style.display = 'none';
        }

        if (isOpen) {
          const sig = JSON.stringify([canAutoParallel, mediaItems.map((m) => [m.id, m.title, m.duration, Boolean(m.thumbnail), (m.thumbnail || '').slice(-16), (m.qualities || []).map((q) => q.label)])]);
          if (sig !== lastItemsJson) {
            lastItemsJson = sig;
            renderCards(mediaItems, canAutoParallel);
            if (mediaItems.some((m) => !m.thumbnail)) {
              setTimeout(() => { if (isOpen) refresh(); }, 500);
            }
          }
        }

        const prog = $('vs-prog');
        const fdot = $('vs-fab-dot');
        const isRunning = activeTask && ['checking', 'downloading', 'preparing', 'recording', 'uploading', 'aligning', 'encoding'].includes(activeTask.status);
        const isRec = activeTask && ['recording', 'preparing'].includes(activeTask.status);
        const pct = Math.round((activeTask?.progress || 0) * 100);
        if (isRunning) {
          if (activeTask?.id) sawRunningTaskId = activeTask.id;
          prog.classList.add('show');
          $('vs-phase').textContent = activeTask.phase || activeTask.status;
          $('vs-pct').textContent = `${pct}%`;
          $('vs-bar').style.width = `${pct}%`;
          fdot.classList.toggle('on', isRec);
          $('vs-fab-icon').style.display = isRec ? 'none' : 'inline-flex';
          $('vs-fab-label').textContent = `${pct}%`;
        } else {
          prog.classList.remove('show');
          fdot.classList.remove('on');
          $('vs-fab-icon').style.display = 'inline-flex';
          $('vs-fab-label').textContent = 'Save';
          if (activeTask && activeTask.status === 'done' && activeTask.id && activeTask.id === sawRunningTaskId && activeTask.id !== lastDoneTaskId) {
            lastDoneTaskId = activeTask.id;
            showDoneToast('Saved final.mp4', activeTask.outputPath || '');
          } else if (activeTask && activeTask.status === 'error' && activeTask.id === sawRunningTaskId && activeTask.error) {
            const errKey = `${activeTask.id}:${activeTask.error}`;
            if (errKey !== lastErrTaskKey) {
              lastErrTaskKey = errKey;
              showMsg(activeTask.error);
            }
          }
        }
      });
    };

    fab.onclick = () => {
      if (inPageRec) {
        inPageRec.stop();
        return;
      }
      isOpen = !isOpen;
      panel.classList.toggle('open', isOpen);
      if (isOpen) {
        lastItemsJson = '';
        refresh();
      } else {
        closeWidgetPreview();
        hideDevtoolsHighlight();
      }
    };
    $('vs-stop').onclick = () => {
      if (inPageRec) {
        inPageRec.stop();
        return;
      }
      chrome.runtime.sendMessage({ type: 'STOP_TASK' }, () => refresh());
    };
    shadow.querySelector('.close').onclick = () => {
      isOpen = false;
      closeWidgetPreview();
      panel.classList.remove('open');
      hideDevtoolsHighlight();
    };

    widgetApi = { refresh };
    refresh();
    setInterval(refresh, 3000);
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.showFloatingWidget) {
      const host = document.getElementById('omnigrab-widget-host');
      if (changes.showFloatingWidget.newValue) {
        if (!host) mountWidget();
        else host.style.display = '';
      } else if (host) {
        host.remove();
        widgetApi = null;
      }
    }
  });

  initWidget();
})();

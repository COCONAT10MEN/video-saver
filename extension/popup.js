'use strict';

const $ = (id) => document.getElementById(id);
let activeTab = null;
let tabState = null;
let lastSig = '';
const selectedQuality = new Map(); // itemId -> qualityObj
const customTitles = new Map();    // itemId -> editedTitle
const hoverClipCache = new Map();  // itemId -> preview MP4 URL
const switchingItems = new Set();  // itemId currently switching resolution
let modalItem = null;
let modalOpen = false;
let modalFrameTimer = null;

function clearModalTimer() {
  if (modalFrameTimer) {
    clearTimeout(modalFrameTimer);
    modalFrameTimer = null;
  }
}

function attachHoverPreview(thumb, item, imgEl, phEl, durEl) {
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
        tabId: activeTab?.id,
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
    v.addEventListener('playing', () => {
      if (active) thumb.classList.add('playing');
    });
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
      tabId: activeTab?.id,
      videoKey: item.videoKey || '',
      frameId: item.frameId ?? 0,
      targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
      isVdoCipher: Boolean(item.isVdoCipher),
      rect: item.rect || null,
    }, (r) => {
      if (!active) return;
      if (chrome.runtime.lastError || !r || !r.ok) {
        startFrameLoop();
        return;
      }
      if (r.duration > 0 && !item.duration && durEl) {
        item.duration = r.duration;
        durEl.textContent = fmtTime(r.duration);
        durEl.hidden = false;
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
    intentTimer = setTimeout(() => {
      if (!active) return;
      // 1. Direct MP4/WebM URL -> live muted looping <video> (fallback to Companion clip -> frames).
      if (item.previewUrl) {
        mountVideo(item.previewUrl, () => startCompanionClip(true));
        return;
      }
      // 2. Cached HLS/DASH preview clip -> live muted looping <video> (fallback to frames).
      const cached = hoverClipCache.get(item.id);
      if (cached) {
        mountVideo(cached, () => startFrameLoop());
        return;
      }
      // 3. Unencrypted HLS/DASH -> ask Companion for 5 s muted MP4 clip (fallback to frames).
      if (item.stream && !item.stream.encrypted && (item.stream.type === 'hls' || item.stream.type === 'dash')) {
        startCompanionClip(false);
        return;
      }
      // 4. DOM / Protected / VdoCipher / iframe frame loop.
      startFrameLoop();
    }, 160);
  });

  thumb.addEventListener('mouseleave', stop);
}

const ICON_DL = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
const ICON_PLAY = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const ICON_PLAY_SM = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const ICON_LOCATE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';
const ICON_PLUS = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
const ICON_FOLDER = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_TRASH = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m6 6 1 14h10l1-14"/></svg>';
const ICON_VIDEO_EMPTY = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="15" height="14" rx="2"/><path d="m17 10 5-3v10l-5-3z"/></svg>';

function fmtTime(s) {
  s = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtBytes(b) {
  if (!b || b <= 0) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function showMsg(txt, isErr = false) {
  const el = $('status-msg');
  if (!txt) {
    el.className = 'msg';
    el.textContent = '';
    return;
  }
  el.textContent = txt;
  el.className = `msg show ${isErr ? 'err' : ''}`;
}

// View tabs
for (const btn of document.querySelectorAll('.seg-btn')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`pane-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'downloads') refreshHistory();
  });
}

// Preview modal
function openPreview(item) {
  clearModalTimer();
  modalItem = item;
  modalOpen = true;
  const media = $('modal-media');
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
        media.innerHTML = `<div style="color:#6b7280;font-size:12px">Loading preview…</div>`;
      }
    }
    if (!item.videoKey && !item.rect && item.targetFrameId === undefined) return;
    const tick = () => {
      if (!modalOpen || modalItem?.id !== item.id) return;
      chrome.runtime.sendMessage({
        type: 'GET_HOVER_PREVIEW',
        itemId: item.id,
        tabId: activeTab?.id,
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
      tabId: activeTab?.id,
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
      media.innerHTML = `<div style="color:#6b7280;font-size:12px">Loading preview…</div>`;
    }
    requestModalClip(false);
  } else {
    showLiveFrames();
  }

  $('modal-title-input').value = customTitles.get(item.id) || item.title || '';
  const chosen = selectedQuality.get(item.id) || item.defaultQuality;
  const qLabel = chosen?.label ? ` ${chosen.label}` : '';
  $('modal-save-btn').textContent = (item.mode === 'record' || item.isProtected) ? `Record${qLabel}` : `Download${qLabel}`;
  $('preview-modal').classList.add('open');
  $('modal-title-input').focus();
}

function closePreview() {
  modalOpen = false;
  clearModalTimer();
  const v = $('modal-media').querySelector('video');
  if (v) { v.pause(); v.src = ''; }
  $('preview-modal').classList.remove('open');
  modalItem = null;
}

$('modal-close').addEventListener('click', closePreview);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('preview-modal').classList.contains('open')) closePreview();
});
$('modal-title-input').addEventListener('input', (e) => {
  if (modalItem) customTitles.set(modalItem.id, e.target.value);
});
$('modal-save-btn').addEventListener('click', () => {
  if (!modalItem) return;
  const item = modalItem;
  const title = $('modal-title-input').value.trim() || item.title;
  customTitles.set(item.id, title);
  closePreview();
  triggerItemAction(item);
});

// Synchronous gesture capture when recording 1 tab
function requestGestureStreamIdIfNeeded(isRecord, sectionsPref, callback) {
  const needsOneTab = isRecord && (sectionsPref === '1' || (sectionsPref === 'auto' && !tabState?.companion?.ok));
  if (!needsOneTab || !activeTab?.id) return callback(null);
  try {
    chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) return callback(null);
      callback(streamId);
    });
  } catch (_) {
    callback(null);
  }
}

function showHighlightFor(item) {
  if (!activeTab?.id || !item) return;
  const chosen = selectedQuality.get(item.id) || item.defaultQuality;
  const metaLabel = [
    item.isProtected ? 'player' : 'video',
    chosen?.label || '',
    item.duration > 0 ? fmtTime(item.duration) : '',
  ].filter(Boolean).join(' · ');
  chrome.runtime.sendMessage({
    type: 'SHOW_DEVTOOLS_HIGHLIGHT',
    tabId: activeTab.id,
    frameId: item.frameId ?? 0,
    videoKey: item.videoKey || '',
    metaLabel,
  });
}

function hideHighlight() {
  if (!activeTab?.id) return;
  chrome.runtime.sendMessage({ type: 'HIDE_DEVTOOLS_HIGHLIGHT', tabId: activeTab.id });
}

window.addEventListener('pagehide', hideHighlight);
window.addEventListener('unload', hideHighlight);

function triggerItemAction(item) {
  hideHighlight();
  showMsg('');
  const chosen = selectedQuality.get(item.id) || item.defaultQuality || null;
  const title = customTitles.get(item.id) || item.title || activeTab?.title || 'Video';
  const canAutoParallel = Boolean(tabState?.canAutoParallel);
  const sections = 'auto';
  const isRec = item.mode === 'record' || item.isProtected;

  requestGestureStreamIdIfNeeded(isRec, sections, (streamId) => {
    chrome.runtime.sendMessage({
      type: isRec ? 'START_PARALLEL_RECORD' : 'DOWNLOAD_STREAM',
      tabId: activeTab?.id,
      stream: item.stream || undefined,
      variantUrl: chosen?.url || undefined,
      qualityId: chosen?.id,
      targetHeight: chosen?.height || 0,
      title,
      sections,
      streamId,
    }, (r) => {
      if (r && r.needsDisplayMedia) {
        showMsg('Click the floating Save button on the page to record this tab.');
      } else if (r && !r.ok) {
        showMsg(r.error || 'Could not start', true);
      }
      refreshState();
    });
  });
}

function renderProgress(activeTask) {
  const isRunning = activeTask && ['checking', 'downloading', 'preparing', 'recording', 'uploading', 'aligning', 'encoding'].includes(activeTask.status);
  const isRec = activeTask && ['recording', 'preparing'].includes(activeTask.status);
  const pct = Math.round((activeTask?.progress || 0) * 100);

  $('save-prog').classList.toggle('show', Boolean(isRunning));
  $('dl-active').classList.toggle('show', Boolean(isRunning));

  if (isRunning) {
    $('save-phase').textContent = activeTask.phase || activeTask.status;
    $('save-pct').textContent = `${pct}%`;
    $('save-bar').style.width = `${pct}%`;
    $('save-dot').hidden = !isRec;
    $('save-sub').textContent = activeTask.title || '';

    $('dl-title').textContent = activeTask.title || 'Saving';
    $('dl-phase').textContent = activeTask.phase || activeTask.status;
    $('dl-pct').textContent = `${pct}%`;
    $('dl-bar').style.width = `${pct}%`;
    $('dl-dot').hidden = !isRec;
  }
}

function renderCards(items) {
  const container = $('cards-container');
  container.innerHTML = '';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '10px';

  if (!items.length) {
    container.innerHTML = `<div class="empty">${ICON_VIDEO_EMPTY}<div>No video detected on this page</div><div style="font-size:11px;color:#6b7280">Play a video or refresh the tab</div></div>`;
    return;
  }

  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'card';
    card.addEventListener('mouseenter', () => showHighlightFor(item));
    card.addEventListener('mouseleave', hideHighlight);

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

    // Visual row: thumbnail + title + source + locate button
    const top = document.createElement('div');
    top.className = 'card-top';

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    thumb.title = 'Hover to preview · Click to expand';
    const phEl = document.createElement('div');
    phEl.className = 'thumb-ph';
    phEl.innerHTML = ICON_PLAY;
    const thumbImg = document.createElement('img');
    thumbImg.className = 'thumb-img' + (item.thumbnail ? '' : ' empty');
    if (item.thumbnail) {
      thumbImg.src = item.thumbnail;
      phEl.style.display = 'none';
    }
    thumbImg.onerror = () => {
      thumbImg.classList.add('empty');
      phEl.style.display = '';
    };
    thumb.append(phEl, thumbImg);
    const hover = document.createElement('div');
    hover.className = 'thumb-hover';
    hover.innerHTML = ICON_PLAY;
    thumb.append(hover);

    if (item.isProtected) {
      thumb.append(Object.assign(document.createElement('span'), { className: 'corner-badge', textContent: 'Protected' }));
    } else if (chosen && chosen.height >= 720) {
      thumb.append(Object.assign(document.createElement('span'), { className: 'corner-badge hd', textContent: 'HD' }));
    }
    const durBadge = document.createElement('span');
    durBadge.className = 'dur-badge';
    if (item.duration > 0) {
      durBadge.textContent = fmtTime(item.duration);
    } else {
      durBadge.hidden = true;
    }
    thumb.append(durBadge);
    attachHoverPreview(thumb, item, thumbImg, phEl, durBadge);
    thumb.onclick = () => openPreview(item);

    const info = document.createElement('div');
    info.className = 'card-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'card-title-row';
    const titleEl = document.createElement('div');
    titleEl.className = 'card-title';
    titleEl.textContent = customTitles.get(item.id) || item.title;
    titleRow.append(titleEl);

    if (item.videoKey) {
      const locBtn = document.createElement('button');
      locBtn.className = 'btn-icon tiny';
      locBtn.title = 'Show on page';
      locBtn.innerHTML = ICON_LOCATE;
      locBtn.onclick = () => chrome.runtime.sendMessage({
        type: 'HIGHLIGHT_VIDEO',
        tabId: activeTab?.id,
        frameId: item.frameId ?? 0,
        videoKey: item.videoKey,
      });
      titleRow.append(locBtn);
    }

    const srcRow = document.createElement('div');
    srcRow.className = 'source-row';
    if (item.favicon) {
      const fav = document.createElement('img');
      fav.className = 'favicon';
      fav.src = item.favicon;
      fav.onerror = () => fav.remove();
      srcRow.append(fav);
    }
    srcRow.append(Object.assign(document.createElement('span'), { className: 'host', textContent: item.host || 'Page video' }));

    const sizeTxt = chosen?.sizeBytes ? `~${fmtBytes(chosen.sizeBytes)}` : (item.size ? fmtBytes(item.size) : '');
    const fmtTxt = item.mode === 'record' ? 'MP4' : (item.stream?.type === 'direct' ? (item.stream.ext || 'MP4').toUpperCase() : 'MP4');
    const sizeRow = document.createElement('div');
    sizeRow.className = 'size-row';
    sizeRow.textContent = [fmtTxt, sizeTxt].filter(Boolean).join(' · ');

    info.append(titleRow, srcRow, sizeRow);
    top.append(thumb, info);
    card.append(top);

    // Quality Pills
    if (quals.length > 0) {
      const pills = document.createElement('div');
      pills.className = 'pills';
      const isSwitching = switchingItems.has(item.id);
      for (const q of quals) {
        const isSel = Boolean(chosen && String(chosen.id) === String(q.id));
        const p = document.createElement('button');
        p.className = 'pill' + (isSel ? ' selected' : '') + (isSel && isSwitching ? ' switching' : '');
        p.textContent = q.label;
        p.onclick = () => {
          selectedQuality.set(item.id, q);
          const shouldSwitchLive = item.mode === 'record' || item.isProtected || Boolean(item.videoKey);
          if (shouldSwitchLive && activeTab?.id) {
            switchingItems.add(item.id);
            renderCards(items);
            chrome.runtime.sendMessage({
              type: 'SWITCH_QUALITY',
              tabId: activeTab.id,
              frameId: item.frameId ?? 0,
              targetFrameId: item.targetFrameId ?? item.frameId ?? 0,
              qualitiesFrameId: item.qualitiesFrameId,
              isVdoCipher: Boolean(item.isVdoCipher),
              videoKey: item.videoKey || '',
              qualityId: q.id,
              height: q.height || 0,
            }, () => {
              switchingItems.delete(item.id);
              renderCards(items);
            });
          } else {
            renderCards(items);
          }
        };
        pills.append(p);
      }
      card.append(pills);
    }

    // Action Row
    const actRow = document.createElement('div');
    actRow.className = 'act-row';
    const isRec = item.mode === 'record' || item.isProtected;

    const cta = document.createElement('button');
    cta.className = 'btn-cta';
    const qLabel = chosen?.label ? ` ${chosen.label}` : '';
    cta.innerHTML = `${ICON_DL}<span>${isRec ? `Record${qLabel}` : `Download${qLabel}`}</span>`;
    cta.onclick = () => triggerItemAction(item);
    actRow.append(cta);

    const qBtn = document.createElement('button');
    qBtn.className = 'btn-icon tall';
    qBtn.title = 'Add to queue';
    qBtn.innerHTML = ICON_PLUS;
    qBtn.onclick = () => {
      chrome.runtime.sendMessage({
        type: 'ADD_TO_QUEUE',
        title: customTitles.get(item.id) || item.title,
        url: activeTab?.url,
        sections: 'auto',
        qualityId: chosen?.id,
        targetHeight: chosen?.height || 0,
      }, () => {
        showMsg('Added to queue');
        refreshState();
      });
    };
    actRow.append(qBtn);

    card.append(actRow);
    container.append(card);
  }
}

function renderState(state) {
  tabState = state;
  const { companion, mediaItems = [], activeTask, queue = [] } = state;

  const helperOn = Boolean(companion?.ok);
  $('helper-dot').classList.toggle('on', helperOn);
  $('helper-label').textContent = helperOn ? 'Ready' : 'Offline';

  $('hdr-count').textContent = mediaItems.length ? `${mediaItems.length} video${mediaItems.length > 1 ? 's' : ''}` : '';

  const badgeCount = queue.length + (activeTask && ['recording', 'downloading', 'encoding', 'aligning'].includes(activeTask.status) ? 1 : 0);
  $('dl-count').hidden = badgeCount === 0;
  $('dl-count').textContent = String(badgeCount);

  renderProgress(activeTask);

  const sig = JSON.stringify(mediaItems.map((m) => [m.id, m.title, m.duration, Boolean(m.thumbnail), (m.thumbnail || '').slice(-16), (m.qualities || []).map((q) => q.label)]));
  if (sig !== lastSig) {
    lastSig = sig;
    renderCards(mediaItems);
  }

  // Queue list
  const qwrap = $('queue-wrap');
  const qlist = $('queue-list');
  qwrap.style.display = queue.length ? 'flex' : 'none';
  qlist.innerHTML = '';
  for (const item of queue) {
    const el = document.createElement('div');
    el.className = 'item';
    const qNote = item.targetHeight ? `${item.targetHeight}p · ` : '';
    el.innerHTML = `<div class="item-main"><div class="item-title">${item.title}</div><div class="item-sub">${qNote}${item.status}</div></div>`;
    const rm = document.createElement('button');
    rm.className = 'btn-icon';
    rm.title = 'Remove';
    rm.innerHTML = ICON_TRASH;
    rm.onclick = () => chrome.runtime.sendMessage({ type: 'REMOVE_QUEUE_ITEM', id: item.id }, () => refreshState());
    el.append(rm);
    qlist.append(el);
  }
}

function refreshState() {
  if (!activeTab) return;
  chrome.runtime.sendMessage({ type: 'GET_TAB_STATE', tabId: activeTab.id }, (resp) => {
    if (chrome.runtime.lastError || !resp) return;
    renderState(resp);
  });
}

function refreshHistory() {
  chrome.runtime.sendMessage({ type: 'GET_COMPANION_HISTORY' }, (resp) => {
    const hlist = $('history-list');
    hlist.innerHTML = '';
    if (!resp || !resp.ok) {
      hlist.innerHTML = '<div class="empty">Helper offline</div>';
      return;
    }
    const items = [
      ...(resp.jobs || []).map((j) => ({ ...j })),
      ...(resp.downloads || []).map((d) => ({ ...d })),
    ].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 15);

    if (!items.length) {
      hlist.innerHTML = '<div class="empty">No downloads yet</div>';
      return;
    }
    for (const item of items) {
      const el = document.createElement('div');
      el.className = 'item';
      const subParts = [];
      if (item.status === 'done') {
        subParts.push('<i class="done-dot"></i>');
        if (item.fileSize) subParts.push(fmtBytes(item.fileSize));
        if (item.report?.seconds) subParts.push(fmtTime(item.report.seconds));
        if (subParts.length === 1) subParts.push('Saved');
      } else {
        subParts.push(item.phase || item.error || item.status);
      }
      el.innerHTML = `<div class="item-main"><div class="item-title">${item.title}</div><div class="item-sub">${subParts.join(' ')}</div></div>`;
      if (item.status === 'done' && item.outputPath) {
        const acts = document.createElement('div');
        acts.className = 'item-acts';
        const play = document.createElement('button');
        play.className = 'btn-icon';
        play.title = 'Play';
        play.innerHTML = ICON_PLAY_SM;
        play.onclick = () => chrome.runtime.sendMessage({ type: 'PLAY_FILE', path: item.outputPath });
        const open = document.createElement('button');
        open.className = 'btn-icon';
        open.title = 'Open folder';
        open.innerHTML = ICON_FOLDER;
        open.onclick = () => chrome.runtime.sendMessage({ type: 'OPEN_FOLDER', path: item.outputPath });
        acts.append(play, open);
        el.append(acts);
      }
      hlist.append(el);
    }
  });
}

$('btn-stop').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'STOP_TASK' }, () => refreshState()));
$('btn-stop-inline').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'STOP_TASK' }, () => refreshState()));
$('btn-clear-q').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'CLEAR_FINISHED_QUEUE' }, () => refreshState()));
$('btn-open-root').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'OPEN_FOLDER', path: '' }));
const openAppBtn = $('btn-open-app');
if (openAppBtn) {
  openAppBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'http://127.0.0.1:8782/ui/' });
  });
}

$('pref-widget').addEventListener('change', (e) => {
  chrome.storage.local.set({ showFloatingWidget: e.target.checked });
});
chrome.storage.local.get({ showFloatingWidget: true }, (p) => {
  $('pref-widget').checked = Boolean(p.showFloatingWidget);
});

const forcedTabId = Number(new URLSearchParams(location.search).get('tabId')) || 0;
if (forcedTabId) {
  chrome.tabs.get(forcedTabId, (t) => {
    activeTab = t || null;
    refreshState();
    setInterval(refreshState, 2200);
  });
} else {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    activeTab = tabs[0] || null;
    refreshState();
    setInterval(refreshState, 2200);
  });
}

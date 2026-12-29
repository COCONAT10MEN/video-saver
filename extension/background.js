/* Video Saver — Background Service Worker
 * by COCONAT10MEN
 * - Direct/HLS/DASH stream sniffing with master playlist variant parsing & deduplication
 * - Multi-video discovery with VdoCipher & JS player quality lists
 * - Real thumbnails (DOM snapshot, visible-tab crop, Companion FFmpeg /thumbnail)
 * - Automatic recording & parallel multi-section stitching fallback honoring chosen resolution
 */
'use strict';

const COMPANION = 'http://127.0.0.1:8782';
const DEFAULT_OVERLAP = 8.0;
const MAX_STREAMS_PER_TAB = 30;

const tabStreams = new Map();     // tabId -> Map(url -> streamInfo)
const childUrls = new Map();      // tabId -> Set(variant child URLs to hide from top-level list)
const reqHeaders = new Map();     // requestId -> { Referer, Origin, User-Agent, ... }
const thumbCache = new Map();     // cacheKey -> { ts, dataUrl }
let companionStatus = { ok: false, checkedAt: 0 };
const activeRecordings = new Map();
let currentTask = null;
let autoParallelCache = { ok: false, checkedAt: 0 };

async function probeAutoParallel(tabId) {
  if (Date.now() - autoParallelCache.checkedAt < 25_000) return autoParallelCache.ok;
  // Background multi-tab capture requires an allowlisted extension ID, NOT just activeTab
  // on the current tab. Probe a DIFFERENT http(s) tab so activeTab never causes a false positive.
  try {
    const tabs = await chrome.tabs.query({});
    const other = tabs.find((t) => t.id && t.id !== tabId && /^https?:\/\//i.test(t.url || ''));
    if (!other) {
      autoParallelCache = { ok: false, checkedAt: Date.now() };
      return false;
    }
    const id = await getStreamIdForTab(other.id);
    autoParallelCache = { ok: Boolean(id), checkedAt: Date.now() };
    return autoParallelCache.ok;
  } catch (_) {
    autoParallelCache = { ok: false, checkedAt: Date.now() };
    return false;
  }
}

async function fetchCompanion(path, options = {}, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${COMPANION}${path}`, {
      ...options,
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-OmniGrab-Ext': '1.1.0',
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Companion HTTP ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function checkCompanion(force = false) {
  if (!force && Date.now() - companionStatus.checkedAt < 4000) return companionStatus;
  try {
    const data = await fetchCompanion('/health', { method: 'GET' }, 1800);
    companionStatus = { ...data, ok: Boolean(data.ok), checkedAt: Date.now() };
  } catch (err) {
    companionStatus = { ok: false, error: err.message, checkedAt: Date.now() };
  }
  return companionStatus;
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message: String(message || '').slice(0, 200),
    });
  } catch (_) {}
}

// ---- Stream classification & manifest variant parsing ----
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)(\?|$)/i;
const HLS_RE = /\.m3u8(\?|$)/i;
const DASH_RE = /\.mpd(\?|$)/i;
const SKIP_RE = /\.(ts|m4s|key|vtt|srt|png|jpg|jpeg|webp|gif|svg|css|js|woff2?|json)(\?|$)/i;
const DRM_CDN_RE = /(vdocipher\.com|vdostream|widevine|fairplay|playready|license|drm-?proxy)/i;
const SEGMENT_URL_RE = /(\/seg[-_]|\/chunk[-_]|\/frag[-_]|\/init\.mp4|[_-]audio\.mp4|videoplayback|bytestart=|range=)/i;

function classifyStream(url, contentType = '', contentLength = 0, reqType = '', statusCode = 200, hasContentRange = false) {
  const ct = String(contentType || '').toLowerCase();
  if (SKIP_RE.test(url)) return null;
  if (ct.startsWith('audio/')) return null;

  // Never list encrypted DRM CDN sub-segments (e.g. cdn03.vdocipher.com video/audio MP4 tracks)
  // as separate downloadable direct MP4s; they belong to the Protected player card.
  if (DRM_CDN_RE.test(url)) return null;

  if (HLS_RE.test(url) || ct.includes('mpegurl') || ct.includes('x-mpegurl')) {
    return { type: 'hls', ext: 'mp4' };
  }
  if (DASH_RE.test(url) || ct.includes('dash+xml')) {
    return { type: 'dash', ext: 'mp4' };
  }
  if (VIDEO_EXT_RE.test(url) || ct.startsWith('video/')) {
    // Ignore MSE/DASH XHR byte-range chunks (206 Partial Content via XHR/fetch) and segment URLs.
    if ((reqType === 'xmlhttprequest' || reqType === 'other') && (statusCode === 206 || hasContentRange)) {
      return null;
    }
    if (SEGMENT_URL_RE.test(url)) return null;
    if (contentLength > 0 && contentLength < 50_000) return null;
    const ext = (url.match(VIDEO_EXT_RE) || [])[1]?.toLowerCase() || (ct.includes('webm') ? 'webm' : 'mp4');
    return { type: 'direct', ext };
  }
  return null;
}

function updateBadge(tabId) {
  const map = tabStreams.get(tabId);
  const hidden = childUrls.get(tabId) || new Set();
  const count = map ? [...map.keys()].filter((u) => !hidden.has(u)).length : 0;
  try {
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#3b82f6' });
  } catch (_) {}
}

function resolveUrl(base, ref) {
  try { return new URL(ref, base).toString(); } catch (_) { return ref; }
}

function parseHlsMaster(baseUrl, text) {
  const hasSeparateAudio = /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text);
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bw = Number((line.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
    const resM = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const width = resM ? Number(resM[1]) : 0;
    const height = resM ? Number(resM[2]) : 0;
    let nextUrl = '';
    for (let j = i + 1; j < lines.length; j++) {
      const nl = lines[j].trim();
      if (!nl || nl.startsWith('#')) continue;
      nextUrl = resolveUrl(baseUrl, nl);
      break;
    }
    if (nextUrl) {
      variants.push({
        id: height > 0 ? `${height}p` : `${bw}`,
        height,
        width,
        bandwidth: bw,
        label: height > 0 ? `${height}p` : (bw ? `${Math.round(bw / 1000)}k` : 'Stream'),
        url: hasSeparateAudio ? baseUrl : nextUrl,
        childUrl: nextUrl,
        hasSeparateAudio,
      });
    }
  }
  const byHeight = new Map();
  for (const v of variants) {
    const key = v.height > 0 ? v.height : (v.childUrl || v.url);
    const prev = byHeight.get(key);
    if (!prev || v.bandwidth > prev.bandwidth) byHeight.set(key, v);
  }
  return [...byHeight.values()].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
}

function parseDashManifest(baseUrl, text) {
  const reps = [];
  const re = /<Representation\b([^>]+)>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const attrs = m[1];
    const height = Number((attrs.match(/\bheight="(\d+)"/i) || [])[1] || 0);
    const width = Number((attrs.match(/\bwidth="(\d+)"/i) || [])[1] || 0);
    const bw = Number((attrs.match(/\bbandwidth="(\d+)"/i) || [])[1] || 0);
    if (height > 0) {
      reps.push({
        id: `${height}p`,
        height,
        width,
        bandwidth: bw,
        label: `${height}p`,
        url: baseUrl,
      });
    }
  }
  const byHeight = new Map();
  for (const r of reps) {
    const prev = byHeight.get(r.height);
    if (!prev || r.bandwidth > prev.bandwidth) byHeight.set(r.height, r);
  }
  return [...byHeight.values()].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
}

async function inspectManifest(tabId, stream) {
  if (stream.inspected || (stream.type !== 'hls' && stream.type !== 'dash')) return;
  stream.inspected = true;
  try {
    const res = await fetch(stream.url, { credentials: 'include' });
    if (!res.ok) return;
    const text = (await res.text()).slice(0, 250_000);
    if (stream.type === 'hls') {
      const upper = text.toUpperCase();
      if (upper.includes('#EXT-X-KEY:') && !upper.includes('METHOD=NONE')) {
        if (upper.includes('SAMPLE-AES') || upper.includes('FAIRPLAY') || upper.includes('WIDEVINE') || upper.includes('SKD://')) {
          stream.encrypted = true;
          stream.drmReason = 'DRM-protected stream';
        }
      }
      const variants = parseHlsMaster(stream.url, text);
      if (variants.length > 0) {
        stream.isMaster = true;
        stream.qualities = variants;
        stream.quality = variants[0].label;
        let hidden = childUrls.get(tabId);
        if (!hidden) {
          hidden = new Set();
          childUrls.set(tabId, hidden);
        }
        for (const v of variants) {
          if (v.childUrl) hidden.add(v.childUrl);
          if (v.url && v.url !== stream.url) hidden.add(v.url);
        }
      }
    } else if (stream.type === 'dash') {
      if (text.includes('ContentProtection') || text.includes('cenc:default_KID')) {
        stream.encrypted = true;
        stream.drmReason = 'DRM-protected stream';
      }
      const reps = parseDashManifest(stream.url, text);
      if (reps.length > 0) {
        stream.qualities = reps;
        stream.quality = reps[0].label;
      }
    }
    const map = tabStreams.get(tabId);
    if (map && map.has(stream.url)) map.set(stream.url, stream);
    updateBadge(tabId);
  } catch (_) {}
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !details.requestHeaders) return;
    const hdrs = {};
    for (const h of details.requestHeaders) {
      const n = (h.name || '').toLowerCase();
      if (n === 'referer' || n === 'origin' || n === 'user-agent' || n === 'authorization') {
        hdrs[h.name] = h.value;
      }
    }
    reqHeaders.set(details.requestId, hdrs);
    if (reqHeaders.size > 500) reqHeaders.delete(reqHeaders.keys().next().value);
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || !details.url.startsWith('http')) return;
    const headers = details.responseHeaders || [];
    const ct = (headers.find((h) => h.name.toLowerCase() === 'content-type') || {}).value || '';
    const cl = Number((headers.find((h) => h.name.toLowerCase() === 'content-length') || {}).value || 0);
    const hasCR = headers.some((h) => h.name.toLowerCase() === 'content-range');
    const kind = classifyStream(details.url, ct, cl, details.type, details.statusCode, hasCR);
    if (!kind) {
      reqHeaders.delete(details.requestId);
      return;
    }

    let map = tabStreams.get(tabIdOrZero(details.tabId));
    if (!map) {
      map = new Map();
      tabStreams.set(details.tabId, map);
    }
    if (!map.has(details.url)) {
      if (map.size >= MAX_STREAMS_PER_TAB) map.delete(map.keys().next().value);
      const stream = {
        url: details.url,
        type: kind.type,
        ext: kind.ext,
        contentType: ct,
        size: cl,
        encrypted: false,
        quality: '',
        qualities: [],
        headers: reqHeaders.get(details.requestId) || {},
        discoveredAt: Date.now(),
      };
      map.set(details.url, stream);
      updateBadge(details.tabId);
      inspectManifest(details.tabId, stream);
    }
    reqHeaders.delete(details.requestId);
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] },
  ['responseHeaders']
);

function tabIdOrZero(id) { return id; }

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
  childUrls.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && !changeInfo.url.includes('#omnigrab-rec') && changeInfo.status === 'loading') {
    tabStreams.delete(tabId);
    childUrls.delete(tabId);
    updateBadge(tabId);
  }
});

// ---- Frame helpers ----
function sendFrame(tabId, action, extra = {}, frameId = undefined) {
  return new Promise((resolve) => {
    const opts = typeof frameId === 'number' ? { frameId } : undefined;
    chrome.tabs.sendMessage(tabId, { omnigrab: true, action, ...extra }, opts, (r) => {
      if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
      resolve(r || { ok: false, error: 'No response' });
    });
  });
}

async function queryAllFramesStatus(tabId) {
  try {
    const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
    let results = [];
    if (frames && frames.length) {
      results = await Promise.all(frames.map((f) => new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, { omnigrab: true, action: 'GET_STATUS' }, { frameId: f.frameId }, (r) => {
          if (chrome.runtime.lastError || !r || !r.ok) return resolve(null);
          resolve({ ...r.status, frameId: f.frameId });
        });
      })));
    } else {
      const top = await sendFrame(tabId, 'GET_STATUS', {}, 0);
      if (top && top.ok) results.push({ ...top.status, frameId: 0 });
    }
    return results.filter(Boolean);
  } catch (_) {
    return [];
  }
}

async function queryTabVideo(tabId) {
  const results = await queryAllFramesStatus(tabId);
  const topFrame = results.find((r) => r.isTop) || results[0] || null;
  const withVideo = results
    .filter((r) => r.hasVideo && (r.duration > 0 || r.videoWidth > 0))
    .sort((a, b) => (b.duration || 0) - (a.duration || 0) || (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
  const best = withVideo[0] || results.find((r) => r.hasVideo) || topFrame;
  if (!best) return null;
  return {
    ...best,
    title: (topFrame && topFrame.title) || best.title || 'Video',
    hasVdoIframe: results.some((r) => r.hasVdoIframe || r.isVdoFrame),
    isVdoCipher: results.some((r) => r.isVdoCipher),
    videoFrameId: best.frameId ?? 0,
    _allFrames: results,
  };
}

async function getCookieHeader(url) {
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (_) {
    return '';
  }
}

// ---- Offscreen lifecycle ----
async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing && existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Capture tab video/audio streams and crop video preview thumbnails.',
  });
}

// ---- Thumbnail helpers (rate-limited visible tab crop + hover reel + Companion FFmpeg) ----
const hoverReels = new Map(); // cacheKey -> [dataUrl, ...]
let lastVisibleCaptureMs = 0;

async function captureCroppedThumbnail(tab, cacheKey, rect, bypassCache = false) {
  if (!tab || !rect || !tab.active) return '';
  const now = Date.now();
  const cached = thumbCache.get(cacheKey);
  if (!bypassCache && cached && now - cached.ts < 12_000) return cached.dataUrl;

  // Respect Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2/sec) so calls never get throttled.
  const waitMs = 560 - (now - lastVisibleCaptureMs);
  if (waitMs > 0) {
    if (!bypassCache && cached) return cached.dataUrl;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastVisibleCaptureMs = Date.now();

  try {
    await sendFrame(tab.id, 'SET_OVERLAY_HIDDEN', { hidden: true }, 0).catch(() => {});
    const dataUrl = await new Promise((resolve) => {
      chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 75 }, (u) => {
        sendFrame(tab.id, 'SET_OVERLAY_HIDDEN', { hidden: false }, 0).catch(() => {});
        if (chrome.runtime.lastError || !u) return resolve('');
        resolve(u);
      });
    });
    if (!dataUrl) return cached ? cached.dataUrl : '';
    await ensureOffscreen();
    const cropped = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'CROP_THUMBNAIL', dataUrl, rect }, (r) => {
        if (chrome.runtime.lastError || !r || !r.ok) return resolve({ dataUrl: '', isBlack: true });
        resolve(r);
      });
    });
    if (cropped && cropped.dataUrl && !cropped.isBlack) {
      thumbCache.set(cacheKey, { ts: Date.now(), dataUrl: cropped.dataUrl });
      const reel = hoverReels.get(cacheKey) || [];
      if (reel[reel.length - 1] !== cropped.dataUrl) {
        reel.push(cropped.dataUrl);
        if (reel.length > 6) reel.shift();
        hoverReels.set(cacheKey, reel);
      }
      return cropped.dataUrl;
    }
    return cached ? cached.dataUrl : '';
  } catch (_) {
    return cached ? cached.dataUrl : '';
  }
}

async function fetchStreamThumbnail(stream) {
  const comp = await checkCompanion();
  if (!comp.ok || !stream?.url || stream.encrypted) return { dataUrl: '', duration: 0 };
  const cacheKey = `st:${stream.url}`;
  const now = Date.now();
  const cached = thumbCache.get(cacheKey);
  if (cached && now - cached.ts < 600_000) return { dataUrl: cached.dataUrl, duration: cached.duration || 0 };
  try {
    const cookies = await getCookieHeader(stream.url);
    const res = await fetchCompanion('/thumbnail', {
      method: 'POST',
      body: JSON.stringify({ url: stream.url, headers: stream.headers || {}, cookies }),
    }, 6500);
    if (res && res.ok && res.dataUrl) {
      const dur = Number(res.duration) || 0;
      thumbCache.set(cacheKey, { ts: now, dataUrl: res.dataUrl, duration: dur });
      return { dataUrl: res.dataUrl, duration: dur };
    }
  } catch (_) {}
  return { dataUrl: '', duration: 0 };
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

// ---- Unified Media Card Builder ----
async function buildMediaItems(tab) {
  if (!tab?.id) return { video: null, streams: [], mediaItems: [] };
  const frames = await queryAllFramesStatus(tab.id);
  const topFrame = frames.find((f) => f.isTop) || frames[0] || null;
  const tabHost = hostOf(tab.url || '');
  const favicon = tab.favIconUrl || '';

  const hidden = childUrls.get(tab.id) || new Set();
  const rawStreams = tabStreams.has(tab.id)
    ? [...tabStreams.get(tab.id).values()]
      .filter((s) => !hidden.has(s.url))
      .sort((a, b) => (a.encrypted - b.encrypted) || ((b.isMaster ? 1 : 0) - (a.isMaster ? 1 : 0)) || (b.discoveredAt - a.discoveredAt))
    : [];

  // Query player API qualities (VdoCipher / YouTube / jwplayer / hls.js / video.js / Shaka / dash.js / Plyr / multi-source)
  // on host page AND every video subframe.
  const hasVdo = frames.some((f) => f.hasVdoIframe || f.isVdoFrame);
  const qualitiesByFrame = new Map();
  const framesToQuery = new Set();
  if (hasVdo || frames.some((f) => f.hasVideo || f.hasVdoIframe || f.isVdoFrame)) {
    framesToQuery.add(0);
  }
  for (const f of frames) {
    if (f.frameId !== 0 && (f.hasVideo || f.hasVdoIframe || f.isVdoFrame)) {
      framesToQuery.add(f.frameId);
    }
  }
  await Promise.all([...framesToQuery].map(async (fid) => {
    const qRes = await sendFrame(tab.id, 'GET_QUALITIES', {}, fid);
    if (qRes && qRes.ok && Array.isArray(qRes.qualities) && qRes.qualities.length) {
      qualitiesByFrame.set(fid, { qualities: qRes.qualities, source: qRes.source || 'player-api' });
    }
  }));

  const frameById = new Map(frames.map((f) => [f.frameId, f]));
  const iframeRects = (topFrame && Array.isArray(topFrame.iframeRects)) ? topFrame.iframeRects : [];
  const matchIframeForFrame = (frameInfo) => {
    if (!frameInfo || frameInfo.frameId === 0 || !iframeRects.length) return null;
    const fUrl = frameInfo.frameUrl || '';
    const exact = iframeRects.find((ir) => ir.src && fUrl && (ir.src === fUrl || fUrl.startsWith(ir.src) || ir.src.startsWith(fUrl)));
    if (exact) return exact;
    let fOrigin = '';
    try { fOrigin = new URL(fUrl).origin; } catch (_) {}
    if (fOrigin) {
      const sameOrig = iframeRects.find((ir) => ir.origin && ir.origin === fOrigin);
      if (sameOrig) return sameOrig;
    }
    // Largest visible iframe fallback
    return [...iframeRects].sort((a, b) => ((b.rect?.width || 0) * (b.rect?.height || 0)) - ((a.rect?.width || 0) * (a.rect?.height || 0)))[0] || null;
  };
  const isGenericTitle = (t) => !t || /^(vdocipher|player|video|iframe|embed|untitled)([-_\s]*\d+)?$/i.test(String(t).trim());

  // Pick best real DOM video (including inside cross-origin VdoCipher / HLS.js iframes).
  const domVideos = [];
  const iframePlaceholders = [];
  for (const f of frames) {
    for (const v of (f.videos || [])) {
      if (v.isIframePlaceholder) iframePlaceholders.push({ ...v, frameId: f.frameId });
      else domVideos.push({ ...v, frameId: f.frameId });
    }
  }

  const items = [];
  const durationRef = domVideos.find((v) => v.duration > 0)?.duration || 0;
  const hasEncryptedManifest = rawStreams.some((s) => s.encrypted);

  // 1. Add grouped clean network streams ONLY when they are NOT part of a VdoCipher/DRM player.
  const cleanStreams = (hasVdo || hasEncryptedManifest) ? [] : rawStreams.filter((s) => !s.encrypted);
  for (const s of cleanStreams) {
    const domMatch = domVideos.find((v) => v.src && v.src === s.url) || (domVideos.length === 1 ? domVideos[0] : null);
    const matchedIframe = domMatch && domMatch.frameId !== 0 ? matchIframeForFrame(frameById.get(domMatch.frameId)) : null;
    const streamRect = domMatch?.rect || matchedIframe?.rect || null;

    let quals = [];
    let qualitiesFrameId;
    if (s.qualities && s.qualities.length) {
      quals = s.qualities.map((q) => ({
        ...q,
        sizeBytes: (durationRef > 0 && q.bandwidth > 0) ? Math.round(durationRef * q.bandwidth / 8) : 0,
      }));
    } else if (s.quality) {
      quals = [{ id: s.quality, label: s.quality, height: parseInt(s.quality, 10) || 0, url: s.url, sizeBytes: s.size || 0 }];
    } else if (domMatch && qualitiesByFrame.has(domMatch.frameId)) {
      const fq = qualitiesByFrame.get(domMatch.frameId);
      qualitiesFrameId = domMatch.frameId;
      quals = fq.qualities.map((q) => ({ ...q, url: s.url, sizeBytes: q.sizeBytes || s.size || 0 }));
    } else if (domMatch?.videoHeight > 0) {
      quals = [{ id: `${domMatch.videoHeight}p`, label: `${domMatch.videoHeight}p`, height: domMatch.videoHeight, url: s.url, sizeBytes: s.size || 0 }];
    } else {
      quals = [{ id: 'best', label: s.type === 'direct' ? (s.ext || 'MP4').toUpperCase() : 'Best', height: 0, url: s.url, sizeBytes: s.size || 0 }];
    }

    let thumb = domMatch?.thumbnail || topFrame?.poster || '';
    let probedDur = 0;
    if (!thumb || !(domMatch?.duration || durationRef)) {
      const th = await fetchStreamThumbnail(s);
      if (!thumb && th.dataUrl) thumb = th.dataUrl;
      if (th.duration > 0) probedDur = th.duration;
    }
    if (!thumb && streamRect) {
      thumb = await captureCroppedThumbnail(tab, `${tab.id}:st:${s.url}`, streamRect, false);
    }

    const sTitle = (!isGenericTitle(domMatch?.title) && domMatch?.title)
      || (!isGenericTitle(matchedIframe?.title) && matchedIframe?.title)
      || (topFrame && topFrame.title) || tab.title || 'Video';

    items.push({
      id: `stream:${s.url}`,
      title: sTitle,
      host: hostOf(s.url) || tabHost,
      favicon,
      duration: domMatch?.duration || durationRef || probedDur || 0,
      thumbnail: thumb,
      isProtected: false,
      mode: s.type === 'direct' ? 'direct' : 'stream',
      size: s.size || 0,
      qualities: quals,
      qualitiesFrameId,
      defaultQuality: quals[0] || null,
      videoKey: matchedIframe?.videoKey || domMatch?.videoKey || '',
      frameId: matchedIframe ? 0 : (domMatch?.frameId ?? 0),
      targetFrameId: domMatch?.frameId ?? 0,
      rect: streamRect,
      previewUrl: s.type === 'direct' ? s.url : '',
      stream: s,
    });
  }

  // 2. Add DOM / protected players (avoid duplicating a direct stream already listed).
  const coveredUrls = new Set(cleanStreams.map((s) => s.url));
  const vdoPlaceholder = iframePlaceholders[0] || null;
  for (const v of domVideos) {
    if (v.src && coveredUrls.has(v.src)) continue;
    const isProtected = Boolean(v.isVdoCipher || v.isBlob || hasVdo || hasEncryptedManifest);
    if (!isProtected && cleanStreams.length > 0 && domVideos.length === 1) continue;

    let qEntry = qualitiesByFrame.get(v.frameId) || null;
    let qualitiesFrameId = qEntry ? v.frameId : undefined;
    if (!qEntry && (v.isVdoCipher || domVideos.length === 1) && qualitiesByFrame.has(0)) {
      qEntry = qualitiesByFrame.get(0);
      qualitiesFrameId = 0;
    }

    let quals = [];
    if (qEntry && qEntry.qualities.length > 0) {
      quals = qEntry.qualities.map((q) => ({
        ...q,
        sizeBytes: (v.duration > 0 && q.bitrate > 0) ? Math.round(v.duration * q.bitrate / 8) : 0,
      }));
    } else if (v.videoHeight > 0) {
      quals = [{ id: `${v.videoHeight}p`, label: `${v.videoHeight}p`, height: v.videoHeight, width: v.videoWidth, active: true }];
    }

    const matchedIframe = (v.frameId !== 0 && !v.rect)
      ? (v.isVdoCipher && vdoPlaceholder ? vdoPlaceholder : matchIframeForFrame(frameById.get(v.frameId)))
      : null;

    const rect = v.rect || matchedIframe?.rect || (v.isVdoCipher && vdoPlaceholder?.rect) || null;
    const highlightVideoKey = (v.isVdoCipher && vdoPlaceholder?.videoKey) || matchedIframe?.videoKey || v.videoKey;
    const cacheKey = `${tab.id}:${highlightVideoKey || 'main'}`;
    let thumb = v.thumbnail || matchedIframe?.thumbnail || (v.isVdoCipher && vdoPlaceholder?.thumbnail) || '';
    if (!thumb && rect) {
      thumb = await captureCroppedThumbnail(tab, cacheKey, rect, false);
    }

    const vTitle = (v.isVdoCipher && topFrame?.title)
      || (!isGenericTitle(v.title) ? v.title : '')
      || (!isGenericTitle(matchedIframe?.title) ? matchedIframe?.title : '')
      || topFrame?.title || tab.title || 'Video';

    items.push({
      id: `dom:${v.frameId}:${v.videoKey}`,
      title: vTitle,
      host: tabHost,
      favicon,
      duration: v.duration || 0,
      thumbnail: thumb,
      hoverReel: hoverReels.get(cacheKey) || [],
      isProtected,
      isVdoCipher: Boolean(v.isVdoCipher),
      isPlaying: !v.paused && !v.ended,
      mode: 'record',
      qualities: quals,
      qualitiesSource: qEntry?.source || '',
      qualitiesFrameId,
      defaultQuality: quals[0] || null,
      videoKey: highlightVideoKey,
      frameId: (v.isVdoCipher && vdoPlaceholder) || matchedIframe ? 0 : v.frameId,
      targetFrameId: v.frameId,
      rect,
      previewUrl: (!v.isBlob && !isProtected && v.src.startsWith('http')) ? v.src : '',
    });
  }

  // If only an iframe placeholder was visible before the VdoCipher frame reported its <video>:
  if (items.length === 0 && vdoPlaceholder) {
    const topQuals = qualitiesByFrame.get(0)?.qualities || [];
    let thumb = vdoPlaceholder.thumbnail || '';
    if (!thumb && vdoPlaceholder.rect) {
      thumb = await captureCroppedThumbnail(tab, `${tab.id}:${vdoPlaceholder.videoKey}`, vdoPlaceholder.rect);
    }
    items.push({
      id: `vdo:${vdoPlaceholder.videoKey}`,
      title: vdoPlaceholder.title || tab.title || 'Protected Video',
      host: tabHost,
      favicon,
      duration: 0,
      thumbnail: thumb,
      isProtected: true,
      isVdoCipher: true,
      mode: 'record',
      qualities: topQuals,
      qualitiesFrameId: topQuals.length ? 0 : undefined,
      defaultQuality: topQuals[0] || null,
      videoKey: vdoPlaceholder.videoKey,
      frameId: 0,
      targetFrameId: 0,
      rect: vdoPlaceholder.rect,
      previewUrl: '',
    });
  }

  const bestVideo = domVideos.find((v) => v.duration > 0) || domVideos[0] || topFrame || null;
  return {
    video: bestVideo ? {
      ...bestVideo,
      title: (topFrame && topFrame.title) || bestVideo.title || tab.title,
      isVdoCipher: hasVdo,
      hasVdoIframe: hasVdo,
    } : null,
    streams: rawStreams,
    mediaItems: items,
  };
}

// ---- Tier 1 Download ----
function safeName(name) {
  return String(name || 'Video').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Video';
}

async function downloadStream(tab, stream, title, fallbackToRecord = true, sectionsPref = 'auto', opts = {}) {
  const variantUrl = opts.variantUrl || stream?.url;
  const qualityHeight = Number(opts.targetHeight) || 0;
  if (!stream || stream.encrypted) {
    if (fallbackToRecord) {
      return startParallelOrSingleRecord(tab, title, sectionsPref, null, false, opts);
    }
    return { ok: false, error: stream?.drmReason || 'Stream is protected — use Record.' };
  }

  const cleanTitle = safeName(title || tab.title || 'Video');
  const comp = await checkCompanion();

  if (stream.type === 'direct' && !stream.headers?.Authorization && !comp.ok) {
    const dlId = await new Promise((resolve) => {
      chrome.downloads.download({
        url: variantUrl,
        filename: `${cleanTitle}.${stream.ext || 'mp4'}`,
        saveAs: false,
      }, (id) => resolve(id));
    });
    if (dlId) {
      currentTask = { id: `dl-${dlId}`, kind: 'direct', status: 'downloading', phase: 'Downloading...', progress: 0.3, title: cleanTitle };
      return { ok: true, tier: 1, mode: 'chrome-downloads', downloadId: dlId };
    }
  }

  if (comp.ok) {
    const cookies = await getCookieHeader(variantUrl);
    const res = await fetchCompanion('/download-stream', {
      method: 'POST',
      body: JSON.stringify({
        url: variantUrl,
        variantUrl,
        qualityHeight: qualityHeight || undefined,
        title: cleanTitle,
        type: stream.type,
        headers: stream.headers || {},
        cookies,
      }),
    });
    const job = res.download;
    currentTask = { id: job.jobId, kind: 'tier1', status: job.status, phase: job.phase, progress: 0.1, title: cleanTitle };
    pollTier1Download(job.jobId, tab, cleanTitle, fallbackToRecord, sectionsPref, opts);
    return { ok: true, tier: 1, mode: 'companion', job };
  }

  if (stream.type === 'direct') {
    chrome.downloads.download({ url: variantUrl, filename: `${cleanTitle}.${stream.ext || 'mp4'}`, saveAs: false });
    return { ok: true, tier: 1, mode: 'chrome-downloads' };
  }

  if (fallbackToRecord) {
    return startParallelOrSingleRecord(tab, cleanTitle, sectionsPref, null, false, opts);
  }
  return { ok: false, error: 'Helper service is offline.' };
}

function pollTier1Download(jobId, tab, title, fallbackToRecord, sectionsPref, opts) {
  const timer = setInterval(async () => {
    try {
      const data = await fetchCompanion(`/downloads/${encodeURIComponent(jobId)}`, { method: 'GET' }, 3000);
      const dl = data.download;
      currentTask = {
        id: dl.jobId, kind: 'tier1', status: dl.status, phase: dl.phase,
        progress: dl.progress || 0, title: dl.title, outputPath: dl.outputPath,
        outputDir: dl.outputDir, error: dl.error,
      };
      if (dl.status === 'done') {
        clearInterval(timer);
        notify('Video Saver', `Saved "${dl.title}"`);
      } else if (dl.status === 'failed' || dl.status === 'cancelled') {
        clearInterval(timer);
        if (dl.status === 'failed' && dl.fallbackRecommended && fallbackToRecord && tab?.id) {
          notify('Video Saver', `Switching to recording for "${title}"`);
          startParallelOrSingleRecord(tab, title, sectionsPref, null, false, opts);
        }
      }
    } catch (_) {
      clearInterval(timer);
    }
  }, 1500);
}

// ---- Tier 2 Recording ----
function planSections(duration, requestedSections, overlap = DEFAULT_OVERLAP) {
  let n = Math.max(1, Math.min(8, Number(requestedSections) || 1));
  if (!duration || duration < 45) return [{ index: 0, start: 0, end: duration || 0, isFull: true }];
  while (n > 1 && (duration - overlap) / n < Math.max(15, 2 * overlap)) n -= 1;
  if (n === 1) return [{ index: 0, start: 0, end: duration, isFull: true }];
  const step = (duration - overlap) / n;
  const sections = [];
  for (let i = 0; i < n; i++) {
    sections.push({
      index: i,
      start: Math.round(i * step * 100) / 100,
      end: i === n - 1 ? duration : Math.round(((i + 1) * step + overlap) * 100) / 100,
    });
  }
  return sections;
}

async function resolveSectionsCount(duration, sectionsPref) {
  if (sectionsPref && sectionsPref !== 'auto') {
    return Math.max(1, Math.min(6, Number(sectionsPref) || 1));
  }
  const comp = await checkCompanion();
  if (!comp.ok) return 1;
  try {
    const est = await fetchCompanion(`/estimate?duration=${encodeURIComponent(duration || 0)}`, { method: 'GET' }, 8000);
    return Math.max(1, Math.min(8, Number(est.recommendedSections) || 1));
  } catch (_) {
    return 1;
  }
}

async function getStreamIdForTab(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        return reject(new Error(chrome.runtime.lastError?.message || 'Could not obtain tab capture stream'));
      }
      resolve(streamId);
    });
  });
}

async function applyTargetQuality(tabId, frameId, opts = {}) {
  const qualityId = opts.qualityId;
  const targetHeight = Number(opts.targetHeight) || 0;
  const payload = { qualityId, height: targetHeight, videoKey: opts.videoKey || '' };
  const order = [];
  if (opts.qualitiesFrameId !== undefined && opts.qualitiesFrameId !== null) {
    order.push(Number(opts.qualitiesFrameId));
  }
  if (opts.isVdoCipher || !frameId) {
    if (!order.includes(0)) order.push(0);
    if (frameId && !order.includes(Number(frameId))) order.push(Number(frameId));
  } else {
    if (!order.includes(Number(frameId))) order.push(Number(frameId));
    if (!order.includes(0)) order.push(0);
  }
  let lastRes = { ok: false, error: 'Quality API unavailable' };
  for (const fid of order) {
    const res = await sendFrame(tabId, 'SET_QUALITY', payload, fid);
    if (res && res.ok) return res;
    if (res) lastRes = res;
  }
  return lastRes;
}

async function startSingleTabCapture({ tabId, streamId, title, listen = false, duration = 0, url = '', opts = {} }) {
  await ensureOffscreen();
  const comp = await checkCompanion();
  const cleanTitle = safeName(title || 'Video');
  let jobId = `local-${Date.now()}`;
  let uploadUrl = null;

  if (comp.ok) {
    const created = await fetchCompanion('/recorder/job', {
      method: 'POST',
      body: JSON.stringify({ title: cleanTitle, url, duration, sections: 1, overlap: DEFAULT_OVERLAP }),
    });
    jobId = created.jobId;
    uploadUrl = `${COMPANION}/recorder/job/${encodeURIComponent(jobId)}/part/0`;
  }

  const vinfo = await queryTabVideo(tabId);
  const frameId = vinfo?.videoFrameId ?? 0;
  await applyTargetQuality(tabId, frameId, { ...opts, isVdoCipher: Boolean(vinfo?.isVdoCipher) });
  await new Promise((r) => setTimeout(r, 350));
  const seekRes = await sendFrame(tabId, 'SEEK', { seconds: 0 }, frameId);
  if (!seekRes || !seekRes.ok) {
    await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'seek', seconds: 0 }, 0);
  }
  await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, 0);
  if (frameId !== 0) await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, frameId);
  const playRes = await sendFrame(tabId, 'PLAY', {}, frameId);
  if (!playRes || !playRes.ok) {
    await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'play' }, 0);
  }

  const captureId = `${jobId}-part0`;
  currentTask = {
    id: jobId, kind: 'tier2', status: 'recording',
    phase: 'Recording...', progress: 0.05,
    title: cleanTitle, captureId, tabId, frameId, startTime: Date.now(), duration: duration || vinfo?.duration || 0,
  };
  activeRecordings.set(jobId, currentTask);

  chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'START_CAPTURE',
    captureId,
    streamId,
    jobId,
    partIndex: 0,
    title: cleanTitle,
    uploadUrl,
    listen: Boolean(listen),
    standalone: !comp.ok,
  });

  const fmtClock = (s) => {
    s = Math.max(0, Math.floor(Number(s) || 0));
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${String(sec).padStart(2, '0')}`;
  };

  let sawAdvance = false;
  const monitor = setInterval(async () => {
    const task = activeRecordings.get(jobId);
    if (!task || task.status !== 'recording') {
      clearInterval(monitor);
      return;
    }
    let st = await queryTabVideo(tabId);
    if (!st || !st.duration) {
      const v2 = await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'status' }, 0);
      if (v2 && v2.ok && v2.value) st = v2.value;
    }
    if (!st) return;
    if (st.currentTime > 0.5) sawAdvance = true;
    const elapsed = (Date.now() - task.startTime) / 1000;
    if (st.duration > 0) {
      task.duration = st.duration;
      task.progress = Math.min(0.95, Math.max(0.02, st.currentTime / st.duration));
      task.phase = `Recording · ${fmtClock(st.currentTime)} / ${fmtClock(st.duration)}`;
      currentTask = { ...task };
    } else {
      task.phase = `Recording · ${fmtClock(elapsed)}`;
      currentTask = { ...task };
    }
    if ((elapsed >= 3 || sawAdvance) && (st.ended || (st.duration > 5 && st.currentTime >= st.duration - 0.35))) {
      clearInterval(monitor);
      stopCaptureJob(jobId);
    }
  }, 1500);

  return { ok: true, tier: 2, mode: 'single-tab', jobId, companion: comp.ok };
}

async function stopCaptureJob(jobId) {
  const task = activeRecordings.get(jobId);
  if (!task) return { ok: false, error: 'Recording not active' };

  if (task.status === 'preparing') {
    task.cancelled = true;
    task.status = 'cancelled';
    activeRecordings.delete(jobId);
    currentTask = null;
    if (task.windowId) {
      try { await chrome.windows.remove(task.windowId); } catch (_) {}
    }
    try { await fetchCompanion(`/recorder/job/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }); } catch (_) {}
    return { ok: true };
  }

  task.status = 'uploading';
  task.phase = 'Finishing...';
  currentTask = { ...task };

  if (task.sections && task.sections.length > 0) {
    for (const sec of task.sections) {
      if (sec.captureId && !sec.stopped) {
        sec.stopped = true;
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_CAPTURE', captureId: sec.captureId });
      }
    }
  } else if (task.captureId) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_CAPTURE', captureId: task.captureId });
    if (task.tabId) {
      await sendFrame(task.tabId, 'EXIT_FOCUS_LAYOUT', {}, 0);
      if (task.frameId) await sendFrame(task.tabId, 'EXIT_FOCUS_LAYOUT', {}, task.frameId);
    }
  }
  return { ok: true };
}

async function handleCaptureUploaded(msg) {
  const { jobId, partIndex, ok, error, standalone } = msg;
  const task = activeRecordings.get(jobId);
  if (!task) return;

  if (standalone) {
    task.status = ok ? 'done' : 'error';
    task.phase = ok ? 'Saved' : (error || 'Failed');
    task.progress = ok ? 1 : task.progress;
    currentTask = { ...task };
    if (ok) notify('Video Saver', `Saved "${task.title}.webm"`);
    return;
  }
  if (!ok) {
    task.status = 'error';
    task.phase = 'Upload failed';
    task.error = error;
    currentTask = { ...task };
    return;
  }

  task.uploaded = task.uploaded || new Set();
  task.uploaded.add(partIndex);
  const expected = task.sections ? task.sections.length : 1;

  if (task.sections && task.sections[partIndex]?.workerTabId) {
    try { await chrome.tabs.remove(task.sections[partIndex].workerTabId); } catch (_) {}
  }

  if (task.uploaded.size < expected) {
    task.phase = `Uploaded ${task.uploaded.size}/${expected}`;
    currentTask = { ...task };
    return;
  }

  task.status = 'aligning';
  task.phase = expected > 1 ? 'Joining parts...' : 'Saving MP4...';
  task.progress = 0.2;
  currentTask = { ...task };

  try {
    const hints = [];
    if (expected > 1 && task.sections) {
      for (let i = 1; i < task.sections.length; i++) {
        hints.push(Math.max(1, task.sections[i].start - task.sections[i - 1].start));
      }
    }
    await fetchCompanion(`/recorder/job/${encodeURIComponent(jobId)}/stitch`, {
      method: 'POST',
      body: JSON.stringify({
        hints: hints.length ? hints : undefined,
        leads: new Array(expected).fill(0.0),
        detectPauses: true,
      }),
    });
    pollStitchJob(jobId);
  } catch (err) {
    task.status = 'error';
    task.error = err.message;
    task.phase = 'Save failed';
    currentTask = { ...task };
  }
}

function pollStitchJob(jobId) {
  const timer = setInterval(async () => {
    try {
      const data = await fetchCompanion(`/recorder/job/${encodeURIComponent(jobId)}`, { method: 'GET' }, 3000);
      const j = data.job;
      const task = activeRecordings.get(jobId) || { id: jobId, kind: 'tier2' };
      Object.assign(task, {
        status: j.status,
        phase: j.phase,
        progress: j.progress || 0,
        outputPath: j.outputPath,
        outputDir: j.outputDir,
        error: j.error,
        report: j.report,
      });
      activeRecordings.set(jobId, task);
      currentTask = { ...task };
      if (j.status === 'done') {
        clearInterval(timer);
        notify('Video Saver', `Saved "${j.title}"`);
      } else if (j.status === 'error' || j.status === 'cancelled') {
        clearInterval(timer);
      }
    } catch (_) {
      clearInterval(timer);
    }
  }, 1500);
}

async function waitForTabVideoReady(tabId, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const st = await queryTabVideo(tabId);
    if (st && st.hasVideo && st.readyState >= 1) return st;
    await new Promise((r) => setTimeout(r, 700));
  }
  return await queryTabVideo(tabId);
}

async function collectPageCookies(url) {
  const seen = new Set();
  const out = [];
  const add = (list) => {
    for (const c of (list || [])) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  };
  try {
    add(await chrome.cookies.getAll({ url }));
  } catch (_) {}
  try {
    const host = new URL(url).hostname;
    const isIpOrLocal = host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
    if (!isIpOrLocal) {
      const parts = host.split('.');
      if (parts.length >= 2) {
        const rootDomain = parts.slice(-2).join('.');
        add(await chrome.cookies.getAll({ domain: rootDomain }));
      }
    }
  } catch (_) {}
  return out;
}

function pollParallelJob(jobId, tab, title, preStreamId, listen, opts) {
  const timer = setInterval(async () => {
    try {
      const data = await fetchCompanion(`/recorder/job/${encodeURIComponent(jobId)}`, { method: 'GET' }, 4000);
      const j = data.job;
      currentTask = {
        id: j.jobId,
        kind: 'tier2',
        mode: 'parallel-headless',
        status: j.status,
        phase: j.phase,
        progress: j.progress || 0,
        title: j.title || title,
        outputPath: j.outputPath,
        outputDir: j.outputDir,
        error: j.error,
        report: j.report,
        sections: j.sections,
      };
      if (j.status === 'done') {
        clearInterval(timer);
        if (tab?.id) updateBadge(tab.id);
        notify('Video Saver', `Saved "${j.title || title}"`);
      } else if (j.status === 'cancelled') {
        clearInterval(timer);
        if (tab?.id) updateBadge(tab.id);
        currentTask = null;
      } else if (j.status === 'error') {
        clearInterval(timer);
        if (tab?.id) updateBadge(tab.id);
        if (j.fallbackRecommended && tab?.id) {
          const sid = preStreamId || await getStreamIdForTab(tab.id).catch(() => null);
          if (sid) {
            notify('Video Saver', 'Switching to single-tab recording...');
            startSingleTabCapture({ tabId: tab.id, streamId: sid, title, listen, duration: j.duration || 0, url: tab.url, opts });
            return;
          }
          currentTask = {
            ...currentTask,
            error: `Parallel failed (${j.error || 'worker error'}). Click Record again for single-tab.`,
          };
        }
      }
    } catch (_) {
      clearInterval(timer);
      if (tab?.id) updateBadge(tab.id);
    }
  }, 1200);
}

async function startParallelOrSingleRecord(tab, title, sectionsPref = 'auto', preStreamId = null, listen = false, opts = {}) {
  const vinfo = await queryTabVideo(tab.id);
  const duration = vinfo?.duration || 0;
  const cleanTitle = safeName(title || vinfo?.title || tab.title || 'Video');
  const comp = await checkCompanion();

  // Automatic invisible parallel headless Chrome workers for any video >= 30s (including VdoCipher!).
  if (comp.ok && duration >= 30 && sectionsPref !== '1') {
    if (vinfo) {
      const p = await sendFrame(tab.id, 'PAUSE', {}, vinfo.videoFrameId ?? 0);
      if (!p || !p.ok) await sendFrame(tab.id, 'VDO_CONTROL', { cmd: 'pause' }, 0);
    }
    const cookies = await collectPageCookies(tab.url);
    const storage = await sendFrame(tab.id, 'GET_STORAGE', {}, 0).catch(() => null);
    try {
      const res = await fetchCompanion('/recorder/parallel', {
        method: 'POST',
        body: JSON.stringify({
          title: cleanTitle,
          url: tab.url,
          duration,
          qualityId: opts.qualityId,
          targetHeight: opts.targetHeight || 0,
          cookies,
          localStorage: storage?.localStorage || {},
          sessionStorage: storage?.sessionStorage || {},
          origin: storage?.origin || '',
          userAgent: storage?.userAgent || '',
        }),
      }, 15000);
      const job = res.job;
      currentTask = {
        id: job.jobId,
        kind: 'tier2',
        mode: 'parallel-headless',
        status: job.status,
        phase: job.phase,
        progress: job.progress || 0.03,
        title: cleanTitle,
        sections: res.sections,
      };
      try {
        chrome.action.setBadgeText({ tabId: tab.id, text: 'REC' });
        chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#ef4444' });
      } catch (_) {}
      pollParallelJob(job.jobId, tab, cleanTitle, preStreamId, listen, opts);
      return { ok: true, tier: 2, mode: 'parallel-headless', jobId: job.jobId, sections: res.sections };
    } catch (_) {
      // Fall through cleanly to single-tab recording if Companion rejects parallel launch.
    }
  }

  // Never open visible windows or extra tabs in the user's browser; fall back strictly
  // to recording on the current tab.
  const sid = preStreamId || await getStreamIdForTab(tab.id).catch(() => null);
  if (sid) {
    return await startSingleTabCapture({ tabId: tab.id, streamId: sid, title: cleanTitle, listen, duration, url: tab.url, opts });
  }
  return { ok: false, needsDisplayMedia: true };
}

// ---- Message router ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  if (msg.target === 'offscreen') return false;

  const handle = async () => {
    const activeTab = sender.tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

    switch (msg.type) {
      case 'GET_TAB_STATE': {
        const tabId = msg.tabId ?? activeTab?.id;
        const tab = tabId ? await chrome.tabs.get(tabId).catch(() => activeTab) : activeTab;
        const { video, streams, mediaItems } = tab ? await buildMediaItems(tab) : { video: null, streams: [], mediaItems: [] };
        const companion = await checkCompanion();
        const canAutoParallel = tab ? await probeAutoParallel(tab.id) : false;
        const queueData = await chrome.storage.local.get({ queue: [] });
        return { ok: true, tabId: tab?.id, streams, video, mediaItems, companion, canAutoParallel, activeTask: currentTask, queue: queueData.queue };
      }

      case 'HIGHLIGHT_VIDEO': {
        const tabId = msg.tabId ?? activeTab?.id;
        const frameId = typeof msg.frameId === 'number' ? msg.frameId : 0;
        return await sendFrame(tabId, 'HIGHLIGHT_VIDEO', { videoKey: msg.videoKey }, frameId);
      }

      case 'SHOW_DEVTOOLS_HIGHLIGHT': {
        const tabId = msg.tabId ?? activeTab?.id;
        if (!tabId) return { ok: false };
        const frameId = typeof msg.frameId === 'number' ? msg.frameId : 0;
        return await sendFrame(tabId, 'SHOW_DEVTOOLS_HIGHLIGHT', { videoKey: msg.videoKey, metaLabel: msg.metaLabel || '' }, frameId);
      }

      case 'HIDE_DEVTOOLS_HIGHLIGHT': {
        const tabId = msg.tabId ?? activeTab?.id;
        if (!tabId) return { ok: false };
        await sendFrame(tabId, 'HIDE_DEVTOOLS_HIGHLIGHT', {}, 0);
        try {
          const frames = await chrome.webNavigation.getAllFrames({ tabId });
          for (const f of (frames || [])) {
            if (f.frameId !== 0) sendFrame(tabId, 'HIDE_DEVTOOLS_HIGHLIGHT', {}, f.frameId);
          }
        } catch (_) {}
        return { ok: true };
      }

      case 'SWITCH_QUALITY': {
        const tabId = msg.tabId ?? activeTab?.id;
        if (!tabId) return { ok: false, error: 'No active tab' };
        return await applyTargetQuality(tabId, msg.targetFrameId ?? msg.frameId ?? 0, {
          qualityId: msg.qualityId,
          targetHeight: msg.height,
          videoKey: msg.videoKey,
          qualitiesFrameId: msg.qualitiesFrameId,
          isVdoCipher: msg.isVdoCipher,
        });
      }

      case 'GET_HOVER_PREVIEW': {
        const tabId = msg.tabId ?? activeTab?.id;
        const tab = tabId ? await chrome.tabs.get(tabId).catch(() => activeTab) : activeTab;
        const wantClip = Boolean(msg.forceClip) || (msg.stream && !msg.stream.encrypted && (msg.stream.type === 'hls' || msg.stream.type === 'dash'));
        const clipUrl = msg.stream?.url || msg.url || '';
        if (wantClip && clipUrl && (!msg.stream || !msg.stream.encrypted)) {
          try {
            const comp = await checkCompanion();
            if (comp.ok) {
              const cookies = await getCookieHeader(clipUrl);
              const res = await fetchCompanion('/preview-clip', {
                method: 'POST',
                body: JSON.stringify({ url: clipUrl, headers: msg.stream?.headers || {}, cookies }),
              }, 9500);
              if (res && res.ok && res.previewUrl) {
                return { ok: true, kind: 'video', url: res.previewUrl, duration: Number(res.duration) || 0 };
              }
            }
          } catch (_) {}
        }
        // Fast DOM canvas frame capture for non-DRM videos (zero captureVisibleTab quota!).
        if (tab && (msg.videoKey || msg.targetFrameId !== undefined) && !msg.isVdoCipher) {
          const snap = await sendFrame(tab.id, 'SNAPSHOT_VIDEO', { videoKey: msg.videoKey || '' }, msg.targetFrameId ?? msg.frameId ?? 0);
          if (snap && snap.ok && snap.dataUrl) {
            return { ok: true, kind: 'frame', dataUrl: snap.dataUrl, fast: true };
          }
        }
        // Rate-limited visible tab crop (works on Widevine DRM / VdoCipher / strict CSP).
        if (msg.rect && tab) {
          const cacheKey = `${tab.id}:${msg.videoKey || msg.itemId || 'main'}`;
          const dataUrl = await captureCroppedThumbnail(tab, cacheKey, msg.rect, true);
          if (dataUrl) return { ok: true, kind: 'frame', dataUrl, fast: false };
        }
        return { ok: false, error: 'No live preview source' };
      }

      case 'CHECK_COMPANION':
        return await checkCompanion(Boolean(msg.force));

      case 'GET_ESTIMATE': {
        const comp = await checkCompanion();
        if (!comp.ok) return { ok: false, error: 'Helper offline' };
        return await fetchCompanion(`/estimate?duration=${encodeURIComponent(msg.duration || 0)}&force=${msg.force ? 1 : 0}`, { method: 'GET' }, 10000);
      }

      case 'DOWNLOAD_STREAM':
        return await downloadStream(activeTab, msg.stream, msg.title, false, msg.sections, {
          variantUrl: msg.variantUrl,
          qualityId: msg.qualityId,
          targetHeight: msg.targetHeight,
        });

      case 'SMART_DOWNLOAD': {
        const tabId = msg.tabId ?? activeTab?.id;
        const tab = tabId ? await chrome.tabs.get(tabId) : activeTab;
        const hidden = childUrls.get(tab.id) || new Set();
        const streams = tabStreams.has(tab.id) ? [...tabStreams.get(tab.id).values()].filter((s) => !hidden.has(s.url)) : [];
        const clean = streams.find((s) => !s.encrypted && (s.type === 'direct' || s.type === 'hls' || s.type === 'dash'));
        const opts = { variantUrl: msg.variantUrl, qualityId: msg.qualityId, targetHeight: msg.targetHeight };
        if (clean) {
          return await downloadStream(tab, clean, msg.title || tab.title, true, msg.sections, opts);
        }
        return await startParallelOrSingleRecord(tab, msg.title || tab.title, msg.sections, msg.streamId || null, msg.listen, opts);
      }

      case 'START_PARALLEL_RECORD': {
        const tabId = msg.tabId ?? activeTab?.id;
        const tab = tabId ? await chrome.tabs.get(tabId) : activeTab;
        const opts = { qualityId: msg.qualityId, targetHeight: msg.targetHeight };
        return await startParallelOrSingleRecord(tab, msg.title || tab.title, msg.sections, msg.streamId || null, msg.listen, opts);
      }

      case 'START_GUIDED_CAPTURE': {
        await ensureOffscreen();
        const { jobId, section, streamId, title, listen, companion, opts } = msg;
        const captureId = `${jobId}-part${section.index}`;
        let task = activeRecordings.get(jobId);
        if (!task) {
          task = { id: jobId, kind: 'tier2', status: 'recording', phase: 'Recording...', progress: 0.05, title, sections: [section], uploaded: new Set() };
          activeRecordings.set(jobId, task);
        }
        const st = await waitForTabVideoReady(section.workerTabId);
        const fid = st?.videoFrameId ?? 0;
        await applyTargetQuality(section.workerTabId, fid, opts || {});
        await sendFrame(section.workerTabId, 'ENTER_FOCUS_LAYOUT', {}, 0);
        if (fid !== 0) await sendFrame(section.workerTabId, 'ENTER_FOCUS_LAYOUT', {}, fid);
        if (section.start > 0) await sendFrame(section.workerTabId, 'SEEK', { seconds: section.start }, fid);
        await sendFrame(section.workerTabId, 'PLAY', {}, fid);

        chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'START_CAPTURE',
          captureId,
          streamId,
          jobId,
          partIndex: section.index,
          title,
          uploadUrl: companion ? `${COMPANION}/recorder/job/${encodeURIComponent(jobId)}/part/${section.index}` : null,
          listen: Boolean(listen),
          standalone: !companion,
        });
        return { ok: true, captureId };
      }

      case 'STOP_TASK': {
        const id = msg.jobId || currentTask?.id;
        if (!id) return { ok: false, error: 'Nothing active' };
        if (activeRecordings.has(id)) return await stopCaptureJob(id);
        const comp = await checkCompanion();
        if (comp.ok) {
          await fetchCompanion(`/recorder/job/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
        }
        currentTask = null;
        return { ok: true };
      }

      case 'CAPTURE_UPLOADED':
        await handleCaptureUploaded(msg);
        return { ok: true };

      case 'ADD_TO_QUEUE': {
        const { queue = [] } = await chrome.storage.local.get({ queue: [] });
        queue.push({
          id: `q-${Date.now()}`,
          title: safeName(msg.title || activeTab?.title || 'Video'),
          url: msg.url || activeTab?.url || '',
          sections: msg.sections || 'auto',
          qualityId: msg.qualityId,
          targetHeight: msg.targetHeight,
          status: 'waiting',
          addedAt: Date.now(),
        });
        await chrome.storage.local.set({ queue });
        return { ok: true, queue };
      }

      case 'REMOVE_QUEUE_ITEM': {
        const { queue = [] } = await chrome.storage.local.get({ queue: [] });
        const next = queue.filter((i) => i.id !== msg.id);
        await chrome.storage.local.set({ queue: next });
        return { ok: true, queue: next };
      }

      case 'CLEAR_FINISHED_QUEUE': {
        const { queue = [] } = await chrome.storage.local.get({ queue: [] });
        const next = queue.filter((i) => i.status === 'waiting' || i.status === 'recording');
        await chrome.storage.local.set({ queue: next });
        return { ok: true, queue: next };
      }

      case 'OPEN_FOLDER':
        return await fetchCompanion('/open-folder', { method: 'POST', body: JSON.stringify({ path: msg.path || '' }) });

      case 'PLAY_FILE':
        return await fetchCompanion('/play', { method: 'POST', body: JSON.stringify({ path: msg.path }) });

      case 'GET_JOB_STATUS': {
        const comp = await checkCompanion();
        if (!comp.ok) return { ok: false, error: 'Helper offline' };
        return await fetchCompanion(`/recorder/job/${encodeURIComponent(msg.jobId)}`, { method: 'GET' }, 3000);
      }

      case 'PREPARE_IN_PAGE_RECORD': {
        const tabId = msg.tabId ?? activeTab?.id;
        if (!tabId) return { ok: false, error: 'No active tab' };
        const cleanTitle = safeName(msg.title || activeTab?.title || 'Video');
        const comp = await checkCompanion();
        let jobId = null;
        if (comp.ok) {
          try {
            const created = await fetchCompanion('/recorder/job', {
              method: 'POST',
              body: JSON.stringify({
                title: cleanTitle,
                url: msg.url || activeTab?.url || '',
                duration: 0,
                sections: 1,
                overlap: DEFAULT_OVERLAP,
              }),
            });
            jobId = created.jobId || null;
          } catch (_) {
            jobId = null;
          }
        }

        const vinfo = await queryTabVideo(tabId);
        const videoFrameId = vinfo?.videoFrameId ?? 0;

        // 1. Switch resolution (e.g. 720p) before starting playback/recording.
        await applyTargetQuality(tabId, videoFrameId, {
          qualityId: msg.qualityId,
          targetHeight: msg.targetHeight,
        });
        await new Promise((r) => setTimeout(r, 450));

        // 2. Rewind to 0:00 (direct iframe <video> first, VdoCipher proxy fallback).
        const seekRes = await sendFrame(tabId, 'SEEK', { seconds: 0 }, videoFrameId);
        if (!seekRes || !seekRes.ok) {
          await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'seek', seconds: 0 }, 0);
        }

        // 3. Enter clean focus layout on BOTH host page and cross-origin player iframe.
        await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, 0);
        if (videoFrameId !== 0) await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, videoFrameId);

        // 4. Start playback inside the video frame (VdoCipher proxy fallback).
        let playRes = await sendFrame(tabId, 'PLAY', {}, videoFrameId);
        if (!playRes || !playRes.ok) {
          playRes = await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'play' }, 0);
        }

        currentTask = {
          id: jobId || `inpage-${Date.now()}`,
          kind: 'tier2',
          status: 'recording',
          phase: 'Recording...',
          progress: 0.02,
          title: cleanTitle,
          tabId,
          videoFrameId,
          duration: vinfo?.duration || 0,
          startTime: Date.now(),
        };
        try {
          chrome.action.setBadgeText({ tabId, text: 'REC' });
          chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef4444' });
        } catch (_) {}

        return {
          ok: true,
          jobId,
          companion: comp.ok,
          title: cleanTitle,
          duration: vinfo?.duration || 0,
          videoFrameId,
          played: Boolean(playRes && playRes.ok),
        };
      }

      case 'POLL_TAB_VIDEO_PROGRESS': {
        const tabId = msg.tabId ?? activeTab?.id;
        if (!tabId) return { ok: false };
        const fid = typeof msg.videoFrameId === 'number' ? msg.videoFrameId : 0;
        let st = null;
        const r = await sendFrame(tabId, 'GET_STATUS', {}, fid);
        if (r && r.ok && r.status && r.status.hasVideo) {
          st = r.status;
        } else {
          const v2 = await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'status' }, 0);
          if (v2 && v2.ok && v2.value) st = v2.value;
        }
        if (st && msg.retryPlay && st.paused && !st.ended) {
          const p1 = await sendFrame(tabId, 'PLAY', {}, fid);
          if (!p1 || !p1.ok) await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'play' }, 0);
        }
        const duration = Number(st?.duration) || 0;
        const currentTime = Number(st?.currentTime) || 0;
        const ended = Boolean(st?.ended);
        const paused = Boolean(st?.paused);
        if (currentTask && (!msg.jobId || currentTask.id === msg.jobId)) {
          if (duration > 0) {
            currentTask.duration = duration;
            currentTask.progress = Math.min(0.96, currentTime / duration);
            currentTask.phase = `Recording · ${Math.floor(currentTime)}s / ${Math.floor(duration)}s`;
          }
        }
        return { ok: true, duration, currentTime, paused, ended };
      }

      case 'UPLOAD_REC_CHUNK': {
        const { jobId, partIndex = 0, append = 0, ext = 'webm', base64 } = msg;
        if (!jobId || typeof base64 !== 'string') return { ok: false, error: 'Missing chunk payload' };
        const binStr = atob(base64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        const res = await fetch(`${COMPANION}/recorder/job/${encodeURIComponent(jobId)}/part/${partIndex}?ext=${encodeURIComponent(ext)}&append=${append ? 1 : 0}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
        });
        if (!res.ok) return { ok: false, error: `Chunk upload HTTP ${res.status}` };
        return await res.json();
      }

      case 'FINISH_IN_PAGE_RECORD': {
        const tabId = msg.tabId ?? activeTab?.id;
        const fid = typeof msg.videoFrameId === 'number' ? msg.videoFrameId : 0;
        if (tabId) {
          await sendFrame(tabId, 'EXIT_FOCUS_LAYOUT', {}, 0);
          if (fid !== 0) await sendFrame(tabId, 'EXIT_FOCUS_LAYOUT', {}, fid);
          updateBadge(tabId);
        }
        if (msg.jobId && msg.triggerStitch) {
          await fetchCompanion(`/recorder/job/${encodeURIComponent(msg.jobId)}/stitch`, {
            method: 'POST',
            body: JSON.stringify({ leads: [0.0], detectPauses: true }),
          });
          if (currentTask) {
            currentTask.status = 'encoding';
            currentTask.phase = 'Saving MP4...';
            currentTask.progress = 0.35;
          }
          pollStitchJob(msg.jobId);
        } else if (currentTask) {
          currentTask = null;
        }
        return { ok: true };
      }

      case 'GET_COMPANION_HISTORY': {
        const comp = await checkCompanion();
        if (!comp.ok) return { ok: false, downloads: [], jobs: [] };
        const [d, j] = await Promise.all([
          fetchCompanion('/downloads', { method: 'GET' }, 3000),
          fetchCompanion('/recorder/jobs', { method: 'GET' }, 3000),
        ]);
        return { ok: true, downloads: d.downloads || [], jobs: j.jobs || [] };
      }

      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  };

  handle()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true;
});

// ---- Headless parallel worker hooks (invoked via CDP by companion/parallel_chrome.py) ----
globalThis.__omnigrabWorker = {
  async getTab() {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.id && /^https?:\/\//i.test(x.url || ''));
    return t ? t.id : null;
  },
  async status(tabId) {
    let st = await queryTabVideo(tabId);
    if (!st || !st.duration) {
      const v2 = await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'status' }, 0);
      if (v2 && v2.ok && v2.value && (v2.value.duration > 0 || v2.value.currentTime > 0)) {
        return {
          hasVideo: true,
          readyState: v2.value.duration > 0 ? 2 : 0,
          duration: Number(v2.value.duration) || 0,
          currentTime: Number(v2.value.currentTime) || 0,
          paused: Boolean(v2.value.paused),
          ended: Boolean(v2.value.ended),
          videoFrameId: st?.videoFrameId ?? 0,
          isVdoCipher: true,
        };
      }
    }
    if (!st) return null;
    return {
      hasVideo: Boolean(st.hasVideo),
      readyState: Number(st.readyState) || 0,
      duration: Number(st.duration) || 0,
      currentTime: Number(st.currentTime) || 0,
      paused: Boolean(st.paused),
      ended: Boolean(st.ended),
      videoFrameId: st.videoFrameId ?? 0,
      isVdoCipher: Boolean(st.isVdoCipher),
    };
  },
  async prepare(tabId, { qualityId, targetHeight = 0, startSeconds = 0 } = {}) {
    const vinfo = await queryTabVideo(tabId);
    const frameId = vinfo?.videoFrameId ?? 0;
    await applyTargetQuality(tabId, frameId, {
      qualityId,
      targetHeight,
      isVdoCipher: Boolean(vinfo?.isVdoCipher),
    });
    await new Promise((r) => setTimeout(r, 400));
    await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, 0);
    if (frameId !== 0) await sendFrame(tabId, 'ENTER_FOCUS_LAYOUT', {}, frameId);
    const seekSec = Math.max(0, Number(startSeconds) || 0);
    const sr = await sendFrame(tabId, 'SEEK', { seconds: seekSec }, frameId);
    if (!sr || !sr.ok) {
      await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'seek', seconds: seekSec }, 0);
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st = await globalThis.__omnigrabWorker.status(tabId);
      if (st && st.readyState >= 2) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: true, frameId };
  },
  async startCapture(tabId, { jobId, partIndex, title, uploadUrl, frameId = 0 } = {}) {
    await ensureOffscreen();
    const streamId = await getStreamIdForTab(tabId);
    const captureId = `${jobId}-part${partIndex}`;
    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'START_CAPTURE',
      captureId,
      streamId,
      jobId,
      partIndex,
      title: safeName(title || 'Video'),
      uploadUrl,
      listen: false,
      standalone: false,
    });
    const pr = await sendFrame(tabId, 'PLAY', {}, frameId);
    if (!pr || !pr.ok) {
      await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'play' }, 0);
    }
    return { ok: true, captureId };
  },
  async retryPlay(tabId, frameId = 0) {
    const pr = await sendFrame(tabId, 'PLAY', {}, frameId);
    if (!pr || !pr.ok) {
      await sendFrame(tabId, 'VDO_CONTROL', { cmd: 'play' }, 0);
    }
    return { ok: true };
  },
  stopCapture(captureId) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_CAPTURE', captureId });
    return { ok: true };
  },
};

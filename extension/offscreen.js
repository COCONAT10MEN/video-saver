/* Offscreen MediaRecorder + Thumbnail Cropper
 * Handles 1 or N simultaneous tabCapture streams silently in the background,
 * uploads WebM sections in 8 MB chunks, and crops live preview thumbnails.
 */
'use strict';

const CHUNK_BYTES = 8 * 1024 * 1024;
const captures = new Map();

function chooseMimeType() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/webm',
  ];
  for (const mt of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mt)) return mt;
  }
  return '';
}

async function uploadBlobInChunks(blob, uploadUrl) {
  const total = blob.size;
  if (total <= CHUNK_BYTES) {
    const res = await fetch(`${uploadUrl}?ext=webm&append=0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
    });
    if (!res.ok) throw new Error(`Upload failed: HTTP ${res.status}`);
    return;
  }
  let offset = 0;
  let chunkIndex = 0;
  while (offset < total) {
    const slice = blob.slice(offset, Math.min(total, offset + CHUNK_BYTES));
    const append = chunkIndex > 0 ? 1 : 0;
    const res = await fetch(`${uploadUrl}?ext=webm&append=${append}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    if (!res.ok) throw new Error(`Chunk ${chunkIndex} upload failed: HTTP ${res.status}`);
    offset += slice.size;
    chunkIndex += 1;
  }
}

async function startCapture(msg) {
  const { captureId, streamId, jobId, partIndex, title, uploadUrl, listen, standalone } = msg;
  if (captures.has(captureId)) return;

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          maxWidth: 1920,
          maxHeight: 1080,
          maxFrameRate: 30,
        },
      },
    });
  } catch (err) {
    chrome.runtime.sendMessage({
      type: 'CAPTURE_UPLOADED',
      jobId,
      partIndex,
      ok: false,
      standalone: Boolean(standalone),
      error: `Tab capture failed: ${err.message || err}`,
    });
    return;
  }

  let audioCtx = null;
  if (listen && stream.getAudioTracks().length > 0) {
    try {
      audioCtx = new AudioContext();
      const src = audioCtx.createMediaStreamSource(stream);
      src.connect(audioCtx.destination);
    } catch (_) {
      audioCtx = null;
    }
  }

  const mimeType = chooseMimeType();
  const options = mimeType
    ? { mimeType, videoBitsPerSecond: 3_500_000, audioBitsPerSecond: 160_000 }
    : { videoBitsPerSecond: 3_500_000, audioBitsPerSecond: 160_000 };

  const chunks = [];
  const recorder = new MediaRecorder(stream, options);

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  recorder.onstop = async () => {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    if (audioCtx) {
      try { await audioCtx.close(); } catch (_) {}
    }
    captures.delete(captureId);

    const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
    if (blob.size < 1024) {
      chrome.runtime.sendMessage({
        type: 'CAPTURE_UPLOADED',
        jobId,
        partIndex,
        ok: false,
        standalone: Boolean(standalone),
        error: 'Captured file was empty',
      });
      return;
    }

    if (standalone || !uploadUrl) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${String(title || 'Video').replace(/[<>:"/\\|?*]+/g, ' ').trim()}.webm`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      chrome.runtime.sendMessage({
        type: 'CAPTURE_UPLOADED',
        jobId,
        partIndex,
        ok: true,
        standalone: true,
        bytes: blob.size,
      });
      return;
    }

    try {
      await uploadBlobInChunks(blob, uploadUrl);
      chrome.runtime.sendMessage({
        type: 'CAPTURE_UPLOADED',
        jobId,
        partIndex,
        ok: true,
        standalone: false,
        bytes: blob.size,
      });
    } catch (err) {
      chrome.runtime.sendMessage({
        type: 'CAPTURE_UPLOADED',
        jobId,
        partIndex,
        ok: false,
        standalone: false,
        error: String(err.message || err),
      });
    }
  };

  recorder.start(2000);
  captures.set(captureId, { recorder, stream, audioCtx, chunks, jobId, partIndex });
}

function stopCapture(captureId) {
  const entry = captures.get(captureId);
  if (!entry) return;
  try {
    if (entry.recorder.state !== 'inactive') entry.recorder.stop();
  } catch (_) {}
}

function cropThumbnail(dataUrl, rect) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const outW = 320;
        const outH = 180;
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#09090b';
        ctx.fillRect(0, 0, outW, outH);

        const dpr = Number(rect.dpr) || 1;
        const scaleX = img.naturalWidth / Math.max(1, (Number(rect.viewportW) || (img.naturalWidth / dpr)));
        const scaleY = img.naturalHeight / Math.max(1, (Number(rect.viewportH) || (img.naturalHeight / dpr)));

        let sx = Math.max(0, Math.round(rect.x * scaleX));
        let sy = Math.max(0, Math.round(rect.y * scaleY));
        let sw = Math.min(img.naturalWidth - sx, Math.round(rect.width * scaleX));
        let sh = Math.min(img.naturalHeight - sy, Math.round(rect.height * scaleY));

        if (sw < 16 || sh < 16) {
          resolve({ ok: false, error: 'Invalid crop bounds' });
          return;
        }

        // Preserve aspect ratio with clean cover-crop into 16:9 canvas.
        const targetRatio = outW / outH;
        const srcRatio = sw / sh;
        if (srcRatio > targetRatio) {
          const newSw = Math.round(sh * targetRatio);
          sx += Math.round((sw - newSw) / 2);
          sw = newSw;
        } else if (srcRatio < targetRatio) {
          const newSh = Math.round(sw / targetRatio);
          sy += Math.round((sh - newSh) / 2);
          sh = newSh;
        }

        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
        let isBlack = false;
        try {
          const sample = ctx.getImageData(40, 22, 240, 136).data;
          let sum = 0;
          let count = 0;
          for (let i = 0; i < sample.length; i += 64) {
            sum += (sample[i] + sample[i + 1] + sample[i + 2]) / 3;
            count += 1;
          }
          if (count > 0 && (sum / count) < 1.5) isBlack = true;
        } catch (_) {}
        resolve({ ok: true, dataUrl: canvas.toDataURL('image/jpeg', 0.78), isBlack });
      } catch (err) {
        resolve({ ok: false, error: String(err.message || err) });
      }
    };
    img.onerror = () => resolve({ ok: false, error: 'Failed to decode screenshot' });
    img.src = dataUrl;
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (msg.type === 'START_CAPTURE') {
    startCapture(msg);
    return false;
  }
  if (msg.type === 'STOP_CAPTURE') {
    stopCapture(msg.captureId);
    return false;
  }
  if (msg.type === 'CROP_THUMBNAIL') {
    cropThumbnail(msg.dataUrl, msg.rect).then(sendResponse);
    return true;
  }
  return false;
});

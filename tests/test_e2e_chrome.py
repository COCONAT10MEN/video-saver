"""Automated Real-Chrome E2E test bench for Video Saver.

Tests:
1. Simulated RTL Arabic VdoCipher lesson page:
   - ZERO <select> / .speed-sel dropdowns.
   - Resolution pills [720p, 600p, 480p] render.
   - Live resolution switching (600p -> id 1, 720p -> id 2) updates player API & CTA.
   - Thumbnail, hover preview, DevTools overlay, and click-to-preview modal work.
2. Multi-video HTML5 + Direct MP4 page + popup.html verification:
   - 2 distinct cards, distinct thumbnails, hover <video> playback, overlay moves.
   - popup.html?tabId=<id> renders ZERO dropdowns, 2 cards, click opens #preview-modal.open with playing <video>.
3. Non-VdoCipher Cross-Origin Iframe with HLS.js player:
   - Host (127.0.0.1) embeds cross-origin iframe (localhost) with <video> + mock window.hls [1080p, 720p, 480p].
   - Discovers all 3 qualities from the cross-origin subframe.
   - Clicking 480p immediately changes window.hls.currentLevel inside the cross-origin iframe.
   - Thumbnail and hover preview work on the non-VdoCipher cross-origin iframe.
4. Real Multi-Resolution Master HLS Download + Strict-CSP Preview Fallback:
   - Page served with Content-Security-Policy: media-src 'self' loading master.m3u8 (720p + 360p).
   - Hover preview activates (playing class + valid image) despite CSP blocking companion preview-clip URL.
   - Selecting 360p pill + Download 360p downloads a real MP4 whose ffprobe height is 360.
"""
import asyncio
import base64
import functools
import http.server
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

import websockets

ROOT = Path(__file__).resolve().parent.parent
EXT_DIR = ROOT / 'extension'
SCRATCH = Path(os.environ.get('OMNIGRAB_E2E_SCRATCH', str(Path(tempfile.gettempdir()) / 'omnigrab-e2e-shots')))
SCRATCH.mkdir(parents=True, exist_ok=True)


def _gen_fixtures(out_dir: Path, iframe_dir: Path):
    # Video 1: 8 s colorful animated testsrc2
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=8',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        str(out_dir / 'video1.mp4'),
    ], check=True)
    # Video 2: 5 s distinct SMPTE color bars with moving pattern
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=25:duration=5',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        str(out_dir / 'video2.mp4'),
    ], check=True)
    # Video 3: 12 s colorful pattern for RTL VdoCipher page
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'mandelbrot=size=640x360:rate=25',
        '-t', '12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        str(out_dir / 'lesson_video.mp4'),
    ], check=True)
    # Video for cross-origin non-VdoCipher iframe (saved as .bin blob so it's treated as MSE/HLS.js DOM player)
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=10',
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=10',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        '-f', 'mp4',
        str(iframe_dir / 'hls_stream.bin'),
    ], check=True)
    # Real multi-resolution Master HLS playlist: 360p (640x360) and 720p (1280x720) with audio
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
        str(out_dir / 'v360.m3u8'),
    ], check=True)
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
        str(out_dir / 'v720.m3u8'),
    ], check=True)
    (out_dir / 'master.m3u8').write_text(
        '#EXTM3U\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720\n'
        'v720.m3u8\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=640x360\n'
        'v360.m3u8\n',
        encoding='utf-8',
    )


def _make_pages(out_dir: Path, iframe_dir: Path, iframe_port: int):
    # Page 1: Simulated RTL Arabic VdoCipher lesson page
    (out_dir / 'rtl_vdo.html').write_text("""<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<title>صفحة الكورس — محمد صلاح</title>
<style>
  body { margin: 0; font-family: sans-serif; background: #0d1520; color: #fff; padding: 28px; }
  h2 { margin: 0 0 14px; font-size: 22px; }
  .player-wrap { width: 640px; max-width: 100%; background: #000; border-radius: 12px; overflow: hidden; }
  iframe, video { width: 100%; height: 360px; border: 0; display: block; background: #000; }
</style>
</head>
<body>
  <h2>المهمة الأولى في برنامج المراجعة متاحة دلوقتي</h2>
  <div class="player-wrap">
    <iframe id="vdo" src="https://player.vdocipher.com/v2/?otp=mock&playbackInfo=mock" style="display:none"></iframe>
    <video id="lessonVid" src="/lesson_video.mp4" autoplay muted loop playsinline controls></video>
  </div>
  <p style="margin-top:16px;color:#94a3b8">تم تسجيل المشاهدة — فيديو واحد فقط في الصفحة</p>
  <script>
    fetch('/lesson_video.mp4', { headers: { Range: 'bytes=0-350000' } }).catch(() => {});
    fetch('/video1.mp4', { headers: { Range: 'bytes=0-350000' } }).catch(() => {});
    window.__vdoSelectedQuality = 0;
    window.VdoPlayer = {
      getInstance: () => ({
        api: {
          getVideoQualities: () => Promise.resolve({
            adaptive: true,
            qualities: [
              { id: 0, width: 854, height: 480, bitrate: 650000, active: window.__vdoSelectedQuality === 0 },
              { id: 1, width: 1066, height: 600, bitrate: 1050000, active: window.__vdoSelectedQuality === 1 },
              { id: 2, width: 1280, height: 720, bitrate: 1650000, active: window.__vdoSelectedQuality === 2 },
            ],
          }),
          setVideoQuality: (id) => {
            window.__vdoSelectedQuality = id;
            return Promise.resolve({ ok: true, id });
          },
          getMetaData: () => Promise.resolve({ duration: 12 }),
        },
      }),
    };
  </script>
</body>
</html>""", encoding='utf-8')

    # Page 2: Multi-video HTML5 + Direct MP4 page (2 distinct videos)
    (out_dir / 'multi_video.html').write_text("""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Multi-Video Test Page</title>
<style>
  body { margin: 0; font-family: sans-serif; background: #14171f; color: #f4f4f5; padding: 24px; }
  .grid { display: flex; flex-direction: column; gap: 28px; max-width: 560px; }
  .block h3 { margin: 0 0 8px; font-size: 16px; }
  video { width: 520px; height: 292px; background: #000; border-radius: 10px; display: block; }
</style>
</head>
<body>
  <div class="grid">
    <div class="block">
      <h3>First Video — Colorful Test Pattern</h3>
      <video id="v1" src="/video1.mp4" autoplay muted loop playsinline controls></video>
    </div>
    <div class="block">
      <h3>Second Video — SMPTE Color Bars</h3>
      <video id="v2" src="/video2.mp4" autoplay muted loop playsinline controls></video>
    </div>
  </div>
</body>
</html>""", encoding='utf-8')

    # Page 3: Non-VdoCipher cross-origin iframe with mock window.hls
    (iframe_dir / 'hls_iframe.html').write_text("""<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }
</style></head>
<body>
  <video id="hvid" autoplay muted loop playsinline controls></video>
  <script>
    window.hls = {
      currentLevel: 0,
      nextLevel: 0,
      loadLevel: 0,
      levels: [
        { width: 1920, height: 1080, bitrate: 3500000 },
        { width: 1280, height: 720, bitrate: 1800000 },
        { width: 854, height: 480, bitrate: 800000 },
      ],
    };
    fetch('/hls_stream.bin').then(r => r.blob()).then(b => {
      const v = document.getElementById('hvid');
      v.src = URL.createObjectURL(new Blob([b], { type: 'video/mp4' }));
      v.play().catch(() => {});
    });
  </script>
</body>
</html>""", encoding='utf-8')

    (out_dir / 'cross_origin_hls.html').write_text(f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Cross-Origin HLS.js Test</title>
<style>
  body {{ margin: 0; font-family: sans-serif; background: #10141c; color: #f4f4f5; padding: 28px; }}
  iframe {{ width: 640px; height: 360px; border: 0; border-radius: 12px; background: #000; display: block; }}
</style></head>
<body>
  <h2>Cross-Origin HLS.js Embedded Player</h2>
  <iframe id="player" src="http://localhost:{iframe_port}/hls_iframe.html" allow="autoplay; fullscreen"></iframe>
</body>
</html>""", encoding='utf-8')

    # Page 4: Strict CSP (blocks http://127.0.0.1:8782/preview-clip/...) + Master HLS
    (out_dir / 'csp_hls.html').write_text("""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Strict CSP Master HLS Test</title>
<style>
  body { margin: 0; font-family: sans-serif; background: #12151e; color: #f4f4f5; padding: 28px; }
  video { width: 640px; height: 360px; background: #000; border-radius: 12px; display: block; }
</style></head>
<body>
  <h2>Strict CSP Master HLS Video</h2>
  <video id="cspVid" autoplay muted loop playsinline controls></video>
  <script>
    // Trigger sniffing of master.m3u8 (real 720p + 360p HLS variants)
    fetch('/master.m3u8').then(r => r.text()).catch(() => {});
    // Also attach a local blob video so DOM preview frame capture works
    fetch('/video1.mp4').then(r => r.blob()).then(b => {
      const v = document.getElementById('cspVid');
      v.src = URL.createObjectURL(new Blob([b], { type: 'video/mp4' }));
      v.play().catch(() => {});
    });
  </script>
</body>
</html>""", encoding='utf-8')


class RangeHTTPHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        if self.path.startswith('/csp_hls.html'):
            self.send_header('Content-Security-Policy', "media-src 'self' blob:;")
        super().end_headers()

    def send_head(self):
        path = self.translate_path(self.path)
        rng = self.headers.get('Range')
        if rng and rng.startswith('bytes=') and Path(path).is_file():
            f = open(path, 'rb')
            fs = Path(path).stat().st_size
            parts = rng[6:].split('-')
            start = int(parts[0]) if parts[0] else 0
            end = int(parts[1]) if len(parts) > 1 and parts[1] else fs - 1
            end = min(end, fs - 1)
            length = max(0, end - start + 1)
            self.send_response(206)
            self.send_header('Content-Type', self.guess_type(path))
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Content-Range', f'bytes {start}-{end}/{fs}')
            self.send_header('Content-Length', str(length))
            self.end_headers()
            f.seek(start)
            self._range_remaining = length
            return f
        self._range_remaining = None
        return super().send_head()

    def copyfile(self, source, outputfile):
        rem = getattr(self, '_range_remaining', None)
        if rem is None:
            return super().copyfile(source, outputfile)
        while rem > 0:
            buf = source.read(min(65536, rem))
            if not buf:
                break
            outputfile.write(buf)
            rem -= len(buf)


class CDP:
    def __init__(self, ws_url):
        self.ws_url = ws_url
        self.ws = None
        self.seq = 0

    async def connect(self):
        self.ws = await websockets.connect(self.ws_url, max_size=50 * 1024 * 1024)

    async def call(self, method, params=None, timeout=20.0):
        self.seq += 1
        mid = self.seq
        await self.ws.send(json.dumps({'id': mid, 'method': method, 'params': params or {}}))
        deadline = time.time() + timeout
        while True:
            rem = max(0.1, deadline - time.time())
            msg = json.loads(await asyncio.wait_for(self.ws.recv(), timeout=rem))
            if msg.get('id') == mid:
                if 'error' in msg:
                    raise RuntimeError(f'CDP {method} error: {msg["error"]}')
                return msg.get('result', {})

    async def eval(self, expr):
        res = await self.call('Runtime.evaluate', {
            'expression': expr, 'awaitPromise': True, 'returnByValue': True,
        })
        if 'exceptionDetails' in res:
            raise RuntimeError(f'JS exception: {res["exceptionDetails"]}')
        return res.get('result', {}).get('value')

    async def screenshot(self, path: Path):
        res = await self.call('Page.captureScreenshot', {'format': 'png'})
        path.write_bytes(base64.b64decode(res['data']))

    async def close(self):
        if self.ws:
            await self.ws.close()


async def wait_for_widget(page_cdp: CDP, timeout=12):
    end = time.time() + timeout
    while time.time() < end:
        ok = await page_cdp.eval("""
            (() => {
              const h = document.getElementById('vs-e2e-widget-host');
              return Boolean(h && h.shadowRoot && h.style.display !== 'none');
            })()
        """)
        if ok:
            return True
        await asyncio.sleep(0.35)
    return False


async def open_drawer(page_cdp: CDP):
    await page_cdp.eval("""
        (() => {
          const h = document.getElementById('vs-e2e-widget-host');
          const p = h.shadowRoot.querySelector('.panel');
          if (!p.classList.contains('open')) h.shadowRoot.querySelector('.fab').click();
        })()
    """)
    await asyncio.sleep(1.6)


async def hover_card_thumb(page_cdp: CDP, index: int, wait_s=1.0):
    box = await page_cdp.eval(f"""
        (() => {{
          const h = document.getElementById('vs-e2e-widget-host');
          const cards = h.shadowRoot.querySelectorAll('.card');
          const card = cards[{index}];
          if (!card) return null;
          const th = card.querySelector('.thumb');
          const r = th.getBoundingClientRect();
          return {{ x: r.left + r.width / 2, y: r.top + r.height / 2, count: cards.length }};
        }})()
    """)
    assert box is not None, f'Card {index} missing'
    await page_cdp.call('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': box['x'], 'y': box['y']})
    await asyncio.sleep(wait_s)
    return box


async def mouse_away(page_cdp: CDP):
    await page_cdp.call('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': 12, 'y': 12})
    await asyncio.sleep(0.35)


async def run_all():
    tmp = Path(tempfile.mkdtemp(prefix='omnigrab-e2e-'))
    prof = tmp / 'profile'
    prof.mkdir()
    iframe_dir = tmp / 'iframe'
    iframe_dir.mkdir()
    _gen_fixtures(tmp, iframe_dir)

    iframe_srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(RangeHTTPHandler, directory=str(iframe_dir)))
    iframe_port = iframe_srv.server_address[1]
    threading.Thread(target=iframe_srv.serve_forever, daemon=True).start()

    _make_pages(tmp, iframe_dir, iframe_port)

    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(RangeHTTPHandler, directory=str(tmp)))
    port = srv.server_address[1]
    base = f'http://127.0.0.1:{port}'
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    chrome_proc = subprocess.Popen([
        '/opt/google/chrome/google-chrome',
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1280,820',
        f'--user-data-dir={prof}',
        '--remote-debugging-port=19333',
        '--enable-unsafe-extension-debugging',
        '--disable-background-networking',
        '--autoplay-policy=no-user-gesture-required',
        'about:blank',
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    created_dirs = []
    try:
        ver = None
        for _ in range(30):
            try:
                ver = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/version', timeout=1).read())
                break
            except Exception:
                await asyncio.sleep(0.3)
        assert ver, 'Chrome CDP failed to start'

        bcdp = CDP(ver['webSocketDebuggerUrl'])
        await bcdp.connect()

        test_ext = tmp / 'ext'
        shutil.copytree(EXT_DIR, test_ext)
        mp = test_ext / 'manifest.json'
        mf = json.loads(mp.read_text(encoding='utf-8'))
        mf.pop('key', None)
        mp.write_text(json.dumps(mf, indent=2), encoding='utf-8')
        cb = test_ext / 'content_bridge.js'
        cb.write_text(
            cb.read_text(encoding='utf-8')
              .replace('omnigrab-widget-host', 'vs-e2e-widget-host')
              .replace('omnigrab-devtools-overlay', 'vs-e2e-devtools-overlay'),
            encoding='utf-8',
        )
        load_res = await bcdp.call('Extensions.loadUnpacked', {'path': str(test_ext)})
        ext_id = load_res.get('id')
        print('Loaded extension via CDP:', load_res)
        await asyncio.sleep(1.0)

        targets = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        page_target = next(t for t in targets if t['type'] == 'page')
        p = CDP(page_target['webSocketDebuggerUrl'])
        await p.connect()
        await p.call('Page.enable')
        await p.call('Runtime.enable')
        await p.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})

        # ==================== TEST 1: RTL Arabic VdoCipher Page ====================
        print('\n--- TEST 1: RTL Arabic VdoCipher Page ---')
        await p.call('Page.navigate', {'url': f'{base}/rtl_vdo.html'})
        await asyncio.sleep(2.5)
        assert await wait_for_widget(p), 'Floating widget did not appear on RTL page'
        await open_drawer(p)
        await asyncio.sleep(1.5)

        t1 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const panel = sr.querySelector('.panel');
              const cards = [...sr.querySelectorAll('.card')];
              const hdrLeft = sr.querySelector('.hdr-left').getBoundingClientRect();
              const closeBtn = sr.querySelector('.close').getBoundingClientRect();
              return {
                dir: getComputedStyle(panel).direction,
                hdrLeftIsLeftOfClose: hdrLeft.left < closeBtn.left,
                selectCount: sr.querySelectorAll('select, .speed-sel').length,
                cardCount: cards.length,
                titles: cards.map(c => c.querySelector('.ctitle')?.textContent),
                thumbs: cards.map(c => {
                  const im = c.querySelector('.thumb-img');
                  return { srcLen: (im?.src || '').length, naturalWidth: im?.naturalWidth || 0, hidden: im?.classList.contains('empty') };
                }),
                durations: cards.map(c => c.querySelector('.dur')?.textContent),
                pills: cards.map(c => [...c.querySelectorAll('.pill')].map(p => ({ text: p.textContent, sel: p.classList.contains('sel') }))),
                cta: cards[0]?.querySelector('.cta')?.innerText.trim(),
              };
            })()
        """)
        print('TEST 1 state:', json.dumps(t1, ensure_ascii=False, indent=2))
        await p.screenshot(SCRATCH / 'rtl_vdo_open.png')

        assert t1['dir'] == 'ltr', f"Panel direction should be ltr, got {t1['dir']}"
        assert t1['hdrLeftIsLeftOfClose'], 'Header title should sit to the LEFT of close button'
        assert t1['selectCount'] == 0, f"Speed dropdown must be gone! Found {t1['selectCount']}"
        assert t1['cardCount'] == 1, f"Expected EXACTLY 1 video card on RTL VdoCipher page, got {t1['cardCount']}"
        assert t1['thumbs'][0]['naturalWidth'] > 0 and not t1['thumbs'][0]['hidden'], 'RTL card thumbnail missing!'
        assert t1['durations'][0] == '0:12', f"Expected exact duration 0:12, got {t1['durations'][0]}"
        assert [x['text'] for x in t1['pills'][0]] == ['720p', '600p', '480p'], f"Unexpected pills: {t1['pills'][0]}"

        # Test LIVE resolution switching: 600p -> id 1, then 720p -> id 2
        await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const p600 = [...sr.querySelectorAll('.pill')].find(el => el.textContent === '600p');
              p600.click();
            })()
        """)
        await asyncio.sleep(0.8)
        sw600 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              return {
                vdoQ: window.__vdoSelectedQuality,
                cta: sr.querySelector('.cta')?.innerText.trim(),
              };
            })()
        """)
        print('TEST 1 switch 600p:', sw600)
        assert sw600['vdoQ'] == 1, f"Expected VdoPlayer quality id 1 (600p), got {sw600}"
        assert '600p' in sw600['cta'], f"Expected CTA to show 600p, got {sw600}"

        await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const p720 = [...sr.querySelectorAll('.pill')].find(el => el.textContent === '720p');
              p720.click();
            })()
        """)
        await asyncio.sleep(0.8)
        sw720 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              return {
                vdoQ: window.__vdoSelectedQuality,
                cta: sr.querySelector('.cta')?.innerText.trim(),
              };
            })()
        """)
        print('TEST 1 switch 720p:', sw720)
        assert sw720['vdoQ'] == 2, f"Expected VdoPlayer quality id 2 (720p), got {sw720}"
        assert '720p' in sw720['cta'], f"Expected CTA to show 720p, got {sw720}"

        # Hover preview & DevTools overlay
        await hover_card_thumb(p, 0)
        t1_hover = await p.eval("""
            (() => {
              const ov = document.getElementById('vs-e2e-devtools-overlay');
              const ovr = ov ? ov.getBoundingClientRect() : null;
              const th = document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.thumb');
              return {
                hasOverlay: Boolean(ov),
                overlayW: ovr ? Math.round(ovr.width) : 0,
                isPlayingClass: th.classList.contains('playing'),
              };
            })()
        """)
        print('TEST 1 hover:', t1_hover)
        await p.screenshot(SCRATCH / 'rtl_vdo_hover.png')
        assert t1_hover['hasOverlay'] and t1_hover['overlayW'] > 100, 'DevTools overlay missing on hover!'
        assert t1_hover['isPlayingClass'], 'Hover preview did not activate on RTL card!'
        await mouse_away(p)
        assert not await p.eval("Boolean(document.getElementById('vs-e2e-devtools-overlay'))"), 'Overlay not removed!'

        # Click-to-preview modal in floating widget
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.thumb').click()")
        await asyncio.sleep(1.0)
        t1_modal = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const modal = sr.getElementById('vs-modal');
              const img = modal.querySelector('img');
              const vid = modal.querySelector('video');
              return {
                open: modal.classList.contains('open'),
                hasImg: Boolean(img && img.naturalWidth > 0),
                hasVid: Boolean(vid),
                saveText: sr.getElementById('vs-modal-save').textContent,
              };
            })()
        """)
        print('TEST 1 widget preview modal:', t1_modal)
        assert t1_modal['open'] and (t1_modal['hasImg'] or t1_modal['hasVid']), f'Widget preview modal failed: {t1_modal}'
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.getElementById('vs-modal-close').click()")

        # ==================== TEST 2: Multi-Video Direct MP4 + popup.html ====================
        print('\n--- TEST 2: Multi-Video Direct MP4 + popup.html ---')
        t2_target = (await bcdp.call('Target.createTarget', {'url': 'about:blank'}))['targetId']
        await bcdp.call('Target.activateTarget', {'targetId': t2_target})
        await bcdp.call('Target.closeTarget', {'targetId': page_target['id']})
        await asyncio.sleep(0.3)
        targets2 = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        page2_target = next(t for t in targets2 if t.get('id') == t2_target)
        p2 = CDP(page2_target['webSocketDebuggerUrl'])
        await p2.connect()
        await p2.call('Page.enable')
        await p2.call('Runtime.enable')
        await p2.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})
        await p2.call('Page.navigate', {'url': f'{base}/multi_video.html'})
        await p.close()
        p = p2
        page_target = page2_target
        await asyncio.sleep(2.8)
        assert await wait_for_widget(p), 'Floating widget did not appear on multi-video page'
        await open_drawer(p)

        t2 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const cards = [...sr.querySelectorAll('.card')];
              return {
                selectCount: sr.querySelectorAll('select, .speed-sel').length,
                cardCount: cards.length,
                durations: cards.map(c => c.querySelector('.dur')?.textContent),
                thumbWidths: cards.map(c => c.querySelector('.thumb-img')?.naturalWidth || 0),
                distinctThumbs: new Set(cards.map(c => (c.querySelector('.thumb-img')?.src || '').slice(-40))).size,
              };
            })()
        """)
        print('TEST 2 state:', json.dumps(t2))
        assert t2['selectCount'] == 0, 'Speed dropdown must not exist in widget'
        assert t2['cardCount'] == 2, f"Expected 2 cards, got {t2['cardCount']}"
        assert all(w > 0 for w in t2['thumbWidths']), f"Missing thumbnails: {t2['thumbWidths']}"
        assert t2['distinctThumbs'] == 2, 'Thumbnails should be distinct!'
        assert sorted(t2['durations']) == ['0:05', '0:08'], f"Unexpected durations: {t2['durations']}"

        await hover_card_thumb(p, 0)
        h0 = await p.eval("""
            (() => {
              const ov = document.getElementById('vs-e2e-devtools-overlay');
              const th = document.getElementById('vs-e2e-widget-host').shadowRoot.querySelectorAll('.card')[0].querySelector('.thumb');
              const vid = th.querySelector('video.hover-vid');
              return { hasOverlay: Boolean(ov), overlayY: ov ? Math.round(ov.getBoundingClientRect().y) : null, playing: Boolean(vid && !vid.paused) };
            })()
        """)
        await hover_card_thumb(p, 1)
        h1 = await p.eval("""
            (() => {
              const ov = document.getElementById('vs-e2e-devtools-overlay');
              const th = document.getElementById('vs-e2e-widget-host').shadowRoot.querySelectorAll('.card')[1].querySelector('.thumb');
              const vid = th.querySelector('video.hover-vid');
              return { hasOverlay: Boolean(ov), overlayY: ov ? Math.round(ov.getBoundingClientRect().y) : null, playing: Boolean(vid && !vid.paused) };
            })()
        """)
        print('TEST 2 hover:', h0, h1)
        assert h0['hasOverlay'] and h0['playing']
        assert h1['hasOverlay'] and h1['playing'] and h1['overlayY'] != h0['overlayY']
        await mouse_away(p)

        # Open popup.html?tabId=<multi_video_tab_id> in a real extension page tab
        pop_target = (await bcdp.call('Target.createTarget', {'url': 'about:blank'}))['targetId']
        await asyncio.sleep(0.4)
        targets_pop = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        pop_info = next(t for t in targets_pop if t.get('id') == pop_target)
        pp = CDP(pop_info['webSocketDebuggerUrl'])
        await pp.connect()
        await pp.call('Page.enable')
        await pp.call('Runtime.enable')
        await pp.call('Page.navigate', {'url': f'chrome-extension://{ext_id}/popup.html'})
        await asyncio.sleep(1.5)
        multi_tab_id = await pp.eval(f"""
            new Promise((resolve) => {{
              chrome.tabs.query({{}}, (tabs) => {{
                const t = tabs.find(x => (x.url || '').includes('/multi_video.html'));
                resolve(t ? t.id : 0);
              }});
            }})
        """)
        assert multi_tab_id > 0, 'Could not find multi_video tabId from popup extension context'
        await pp.call('Page.navigate', {'url': f'chrome-extension://{ext_id}/popup.html?tabId={multi_tab_id}'})
        await asyncio.sleep(2.2)

        pop_state = await pp.eval("""
            (() => {
              const cards = [...document.querySelectorAll('.card')];
              return {
                selectCount: document.querySelectorAll('select, .speed-sel').length,
                cardCount: cards.length,
                thumbWidths: cards.map(c => c.querySelector('.thumb-img')?.naturalWidth || 0),
              };
            })()
        """)
        print('TEST 2 popup.html state:', pop_state)
        assert pop_state['selectCount'] == 0, 'Speed dropdown must not exist in popup.html!'
        assert pop_state['cardCount'] == 2, f'Expected 2 cards in popup.html, got {pop_state}'
        assert all(w > 0 for w in pop_state['thumbWidths']), f'Missing popup thumbnails: {pop_state}'

        await pp.eval("document.querySelector('.thumb').click()")
        await asyncio.sleep(1.2)
        pop_modal = await pp.eval("""
            (() => {
              const m = document.getElementById('preview-modal');
              const v = m.querySelector('video');
              return { open: m.classList.contains('open'), hasVid: Boolean(v), playing: Boolean(v && !v.paused) };
            })()
        """)
        print('TEST 2 popup modal:', pop_modal)
        await pp.screenshot(SCRATCH / 'popup_modal.png')
        assert pop_modal['open'] and pop_modal['hasVid'] and pop_modal['playing'], f'Popup preview modal failed: {pop_modal}'
        await pp.close()
        await bcdp.call('Target.closeTarget', {'targetId': pop_target})

        # ==================== TEST 3: Non-VdoCipher Cross-Origin Iframe with HLS.js ====================
        print('\n--- TEST 3: Non-VdoCipher Cross-Origin Iframe (HLS.js) ---')
        t3_target = (await bcdp.call('Target.createTarget', {'url': 'about:blank'}))['targetId']
        await bcdp.call('Target.activateTarget', {'targetId': t3_target})
        await bcdp.call('Target.closeTarget', {'targetId': page_target['id']})
        await asyncio.sleep(0.3)
        targets3 = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        page3_target = next(t for t in targets3 if t.get('id') == t3_target)
        p3 = CDP(page3_target['webSocketDebuggerUrl'])
        await p3.connect()
        await p3.call('Page.enable')
        await p3.call('Runtime.enable')
        await p3.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})
        await p3.call('Page.navigate', {'url': f'{base}/cross_origin_hls.html'})
        await p.close()
        p = p3
        page_target = page3_target
        await asyncio.sleep(3.2)
        assert await wait_for_widget(p), 'Floating widget did not appear on cross-origin HLS.js page'
        await open_drawer(p)
        await asyncio.sleep(1.5)

        t3 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const cards = [...sr.querySelectorAll('.card')];
              return {
                selectCount: sr.querySelectorAll('select, .speed-sel').length,
                cardCount: cards.length,
                pills: cards.map(c => [...c.querySelectorAll('.pill')].map(el => el.textContent)),
                thumbWidth: cards[0]?.querySelector('.thumb-img')?.naturalWidth || 0,
              };
            })()
        """)
        print('TEST 3 state:', json.dumps(t3))
        await p.screenshot(SCRATCH / 'cross_origin_hls_open.png')
        assert t3['selectCount'] == 0, 'Speed dropdown must not exist'
        assert t3['cardCount'] == 1, f'Expected 1 card, got {t3}'
        assert t3['pills'][0] == ['1080p', '720p', '480p'], f'Subframe HLS.js qualities missing: {t3}'
        assert t3['thumbWidth'] > 0, f'Missing thumbnail on cross-origin iframe: {t3}'

        # Click 480p pill and check window.hls.currentLevel inside the cross-origin iframe target!
        await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const p480 = [...sr.querySelectorAll('.pill')].find(el => el.textContent === '480p');
              p480.click();
            })()
        """)
        await asyncio.sleep(1.0)
        targets_after = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        iframe_target = next((t for t in targets_after if 'hls_iframe.html' in (t.get('url') or '')), None)
        assert iframe_target, f'Could not find cross-origin iframe target in {targets_after}'
        ip = CDP(iframe_target['webSocketDebuggerUrl'])
        await ip.connect()
        await ip.call('Runtime.enable')
        hls_level = await ip.eval('({ currentLevel: window.hls.currentLevel, nextLevel: window.hls.nextLevel, loadLevel: window.hls.loadLevel })')
        await ip.close()
        print('TEST 3 cross-origin iframe window.hls:', hls_level)
        assert hls_level['currentLevel'] == 2 and hls_level['nextLevel'] == 2, f'Expected HLS.js level 2 (480p), got {hls_level}'

        await hover_card_thumb(p, 0, wait_s=1.2)
        t3_hover = await p.eval("""
            (() => {
              const th = document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.thumb');
              return { playing: th.classList.contains('playing'), thumbW: th.querySelector('.thumb-img')?.naturalWidth || 0 };
            })()
        """)
        print('TEST 3 hover:', t3_hover)
        assert t3_hover['playing'] and t3_hover['thumbW'] > 0, f'Hover preview failed on non-VdoCipher cross-origin iframe: {t3_hover}'
        await mouse_away(p)

        # ==================== TEST 4: Real Master HLS Download + Strict-CSP Preview Fallback ====================
        print('\n--- TEST 4: Strict-CSP Preview Fallback + Master HLS 360p Download ---')
        def list_dls():
            try:
                return json.loads(urllib.request.urlopen('http://127.0.0.1:8782/downloads', timeout=3).read())['downloads']
            except Exception:
                return []
        before_dls = {d['jobId'] for d in list_dls()}

        t4_target = (await bcdp.call('Target.createTarget', {'url': 'about:blank'}))['targetId']
        await bcdp.call('Target.activateTarget', {'targetId': t4_target})
        await bcdp.call('Target.closeTarget', {'targetId': page_target['id']})
        await asyncio.sleep(0.3)
        targets4 = json.loads(urllib.request.urlopen('http://127.0.0.1:19333/json/list', timeout=2).read())
        page4_target = next(t for t in targets4 if t.get('id') == t4_target)
        p4 = CDP(page4_target['webSocketDebuggerUrl'])
        await p4.connect()
        await p4.call('Page.enable')
        await p4.call('Runtime.enable')
        await p4.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})
        await p4.call('Page.navigate', {'url': f'{base}/csp_hls.html'})
        await p.close()
        p = p4
        page_target = page4_target
        await asyncio.sleep(3.2)
        assert await wait_for_widget(p), 'Floating widget did not appear on strict-CSP HLS page'
        await open_drawer(p)
        await asyncio.sleep(1.8)

        t4 = await p.eval("""
            (() => {
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const cards = [...sr.querySelectorAll('.card')];
              return {
                selectCount: sr.querySelectorAll('select, .speed-sel').length,
                cardCount: cards.length,
                pills: cards.map(c => [...c.querySelectorAll('.pill')].map(el => el.textContent)),
                ctas: cards.map(c => c.querySelector('.cta')?.innerText.trim()),
              };
            })()
        """)
        print('TEST 4 state:', json.dumps(t4))
        await p.screenshot(SCRATCH / 'csp_hls_open.png')
        assert t4['selectCount'] == 0, 'Speed dropdown must not exist'
        # Find card with 720p & 360p pills (the master.m3u8 stream card)
        stream_idx = next((i for i, pl in enumerate(t4['pills']) if '360p' in pl and '720p' in pl), -1)
        assert stream_idx >= 0, f'Master HLS card with 720p/360p pills missing: {t4}'

        # Hover preview MUST still activate even though CSP blocks http://127.0.0.1:8782/preview-clip/...
        await hover_card_thumb(p, stream_idx, wait_s=1.8)
        t4_hover = await p.eval(f"""
            (() => {{
              const th = document.getElementById('vs-e2e-widget-host').shadowRoot.querySelectorAll('.card')[{stream_idx}].querySelector('.thumb');
              const im = th.querySelector('.thumb-img');
              return {{
                playing: th.classList.contains('playing'),
                imgW: im?.naturalWidth || 0,
                hasVid: Boolean(th.querySelector('video.hover-vid')),
              }};
            }})()
        """)
        print('TEST 4 strict-CSP hover:', t4_hover)
        await p.screenshot(SCRATCH / 'csp_hls_hover.png')
        assert t4_hover['playing'] and t4_hover['imgW'] > 0, f'Strict-CSP hover fallback failed: {t4_hover}'
        await mouse_away(p)

        # Click 360p pill + Download 360p (re-query card after renderCards replaces DOM!) and verify real MP4 height == 360!
        await p.eval(f"""
            (() => {{
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const card = sr.querySelectorAll('.card')[{stream_idx}];
              const p360 = [...card.querySelectorAll('.pill')].find(el => el.textContent === '360p');
              p360.click();
            }})()
        """)
        await asyncio.sleep(0.25)
        cta_360 = await p.eval(f"""
            (() => {{
              const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
              const card = sr.querySelectorAll('.card')[{stream_idx}];
              const cta = card.querySelector('.cta');
              const txt = cta.innerText.trim();
              cta.click();
              return txt;
            }})()
        """)
        print('TEST 4 clicked CTA:', cta_360)
        assert '360p' in cta_360, f'Expected CTA to update to Download 360p, got {cta_360}'
        done_dl = None
        for _ in range(30):
            await asyncio.sleep(0.8)
            dls = [d for d in list_dls() if d['jobId'] not in before_dls]
            if dls and dls[0]['status'] == 'done':
                done_dl = dls[0]
                break
            if dls and dls[0]['status'] == 'failed':
                raise RuntimeError(f'Master HLS 360p download failed: {dls[0]}')
        assert done_dl is not None, 'Master HLS 360p download did not complete!'
        created_dirs.append(Path(done_dl['outputDir']))
        probe_raw = subprocess.run([
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=height', '-of', 'json', done_dl['outputPath'],
        ], capture_output=True, text=True, check=True).stdout
        got_h = int(json.loads(probe_raw)['streams'][0]['height'])
        print(f'TEST 4 downloaded MP4: {done_dl["outputPath"]} height={got_h}')
        assert got_h == 360, f'Expected downloaded height 360, got {got_h}'

        await p.close()
        await bcdp.close()
        print('\nALL 4 COMPREHENSIVE REAL-CHROME E2E TEST SUITES PASSED!')
    finally:
        chrome_proc.terminate()
        try: chrome_proc.wait(timeout=4)
        except Exception: chrome_proc.kill()
        srv.shutdown(); srv.server_close()
        iframe_srv.shutdown(); iframe_srv.server_close()
        shutil.rmtree(tmp, ignore_errors=True)
        for d in created_dirs:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == '__main__':
    asyncio.run(run_all())

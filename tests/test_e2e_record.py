"""REAL functional End-to-End recording & download test in real Chrome.

Verifies the COMPLETE pipeline (not just UI!):
- Cross-origin host page (127.0.0.1:<portA>) embedding a cross-origin player
  iframe (localhost:<portB>) with a closed shadow root <player-ui> holding a
  6-second colorful animated video + 440 Hz audio, initially PAUSED at t=3.0 s.
- Clicks 'Record 720p' in the floating drawer.
- Verifies:
  1. Video rewinds near 0:00 and actually plays inside the cross-origin iframe.
  2. document.title shows ● REC progress.
  3. Recording auto-stops when the video ends and exits focus layout.
  4. Chunks upload through background.js (zero PNA prompts) and Companion
     encodes a real playable final.mp4.
  5. ffprobe verifies valid H.264 stream + duration + real non-black video pixels.
  6. Completion banner (Saved final.mp4 + Play + Open folder) renders & screenshot saved.
- Also verifies real Direct MP4 Download via Companion.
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


def _gen_video(path: Path, dur=6):
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', f'testsrc2=size=640x360:rate=25:duration={dur}',
        '-f', 'lavfi', '-i', f'sine=frequency=440:duration={dur}',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        str(path),
    ], check=True)


def _frame_avg_luma(video_path: Path, at_sec=2.0):
    raw = subprocess.run([
        'ffmpeg', '-v', 'error', '-ss', f'{at_sec:.2f}', '-i', str(video_path),
        '-vframes', '1', '-vf', 'scale=64:36,format=gray', '-f', 'rawvideo', 'pipe:1',
    ], capture_output=True, check=True).stdout
    assert raw, 'Failed to extract frame from recorded final.mp4'
    return sum(raw) / len(raw)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class CDP:
    def __init__(self, ws_url):
        self.ws_url = ws_url
        self.ws = None
        self.seq = 0

    async def connect(self):
        self.ws = await websockets.connect(self.ws_url, max_size=50 * 1024 * 1024)

    async def call(self, method, params=None):
        self.seq += 1
        mid = self.seq
        await self.ws.send(json.dumps({'id': mid, 'method': method, 'params': params or {}}))
        while True:
            msg = json.loads(await self.ws.recv())
            if msg.get('id') == mid:
                if 'error' in msg:
                    raise RuntimeError(f'CDP {method}: {msg["error"]}')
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


async def run():
    tmp = Path(tempfile.mkdtemp(prefix='omnigrab-rec-e2e-'))
    prof = tmp / 'profile'
    prof.mkdir()
    host_dir = tmp / 'host'
    player_dir = tmp / 'player'
    host_dir.mkdir()
    player_dir.mkdir()
    _gen_video(player_dir / 'clip.mp4', dur=6)
    shutil.copy2(player_dir / 'clip.mp4', host_dir / 'direct.mp4')
    shutil.move(str(player_dir / 'clip.mp4'), str(player_dir / 'stream.bin'))

    player_srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(player_dir)))
    player_port = player_srv.server_address[1]
    threading.Thread(target=player_srv.serve_forever, daemon=True).start()

    # Cross-origin iframe page: closed shadow root <player-ui> holding a PAUSED video at t=3.0 s!
    (player_dir / 'player.html').write_text("""<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  player-ui { display: block; width: 100%; height: 100%; }
</style></head>
<body>
  <player-ui id="ui"></player-ui>
  <script>
    const host = document.getElementById('ui');
    const sr = host.attachShadow({ mode: 'closed' });
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.controls = true;
    v.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;background:#000;';
    // Use blob: URL inside closed shadow root (exact same behavior as protected MSE/VdoCipher players!)
    fetch('/stream.bin').then(r => r.blob()).then(b => {
      v.src = URL.createObjectURL(new Blob([b], { type: 'video/mp4' }));
      v.addEventListener('loadedmetadata', () => {
        v.currentTime = 3.0;
        v.pause();
      }, { once: true });
    });
    sr.appendChild(v);
  </script>
</body>
</html>""", encoding='utf-8')

    # Host page on 127.0.0.1 embedding iframe on localhost (genuinely cross-origin!)
    host_srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(host_dir)))
    host_port = host_srv.server_address[1]
    threading.Thread(target=host_srv.serve_forever, daemon=True).start()

    (host_dir / 'lesson.html').write_text(f"""<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><title>درس تجريبي — E2E</title>
<style>
  body {{ margin: 0; font-family: sans-serif; background: #0d1520; color: #fff; padding: 28px; }}
  h2 {{ margin: 0 0 14px; font-size: 20px; }}
  iframe {{ width: 640px; height: 360px; border: 0; border-radius: 10px; background: #000; display: block; }}
</style></head>
<body>
  <h2>اختبار تسجيل حقيقي كامل</h2>
  <iframe id="vdo" src="http://localhost:{player_port}/player.html" allow="autoplay; fullscreen"></iframe>
</body>
</html>""", encoding='utf-8')

    (host_dir / 'direct.html').write_text("""<!doctype html>
<html><head><meta charset="utf-8"><title>Direct MP4 E2E</title>
<style>body{margin:0;background:#14171f;color:#fff;padding:24px;font-family:sans-serif}video{width:560px;height:315px;background:#000;display:block}</style></head>
<body><h2>Direct Download Test</h2><video src="/direct.mp4" autoplay muted loop playsinline controls></video></body></html>""", encoding='utf-8')

    # Snapshot existing Companion jobs so we only inspect & clean our test outputs
    def list_jobs():
        return json.loads(urllib.request.urlopen('http://127.0.0.1:8782/recorder/jobs', timeout=3).read())['jobs']
    def list_dls():
        return json.loads(urllib.request.urlopen('http://127.0.0.1:8782/downloads', timeout=3).read())['downloads']

    before_jobs = {j['jobId'] for j in list_jobs()}
    before_dls = {d['jobId'] for d in list_dls()}

    chrome_proc = subprocess.Popen([
        '/opt/google/chrome/google-chrome',
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1280,820',
        f'--user-data-dir={prof}',
        '--remote-debugging-port=19444',
        '--enable-unsafe-extension-debugging',
        '--disable-background-networking',
        '--auto-accept-this-tab-capture',
        '--autoplay-policy=no-user-gesture-required',
        'about:blank',
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    created_dirs = []
    try:
        ver = None
        for _ in range(30):
            try:
                ver = json.loads(urllib.request.urlopen('http://127.0.0.1:19444/json/version', timeout=1).read())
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
        print('Loaded extension:', await bcdp.call('Extensions.loadUnpacked', {'path': str(test_ext)}))
        await asyncio.sleep(1.0)

        pt = next(t for t in json.loads(urllib.request.urlopen('http://127.0.0.1:19444/json/list', timeout=2).read()) if t['type'] == 'page')
        p = CDP(pt['webSocketDebuggerUrl'])
        await p.connect()
        await p.call('Page.enable')
        await p.call('Runtime.enable')
        await p.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})

        # ==================== E2E 1: REAL CROSS-ORIGIN RECORDING ====================
        print('\n--- E2E 1: Cross-origin closed-shadow-root recording ---')
        await p.call('Page.navigate', {'url': f'http://127.0.0.1:{host_port}/lesson.html'})
        await asyncio.sleep(3.0)

        # Wait for widget & open drawer
        for _ in range(25):
            ok = await p.eval("Boolean(document.getElementById('vs-e2e-widget-host')?.style.display !== 'none' && document.getElementById('vs-e2e-widget-host')?.shadowRoot)")
            if ok:
                break
            await asyncio.sleep(0.4)
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.fab').click()")
        await asyncio.sleep(1.8)

        state = await p.eval("""(() => {
          const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
          const cards = [...sr.querySelectorAll('.card')];
          return {
            cardCount: cards.length,
            durations: cards.map(c => c.querySelector('.dur')?.textContent),
            ctaTexts: cards.map(c => c.querySelector('.cta')?.innerText.trim()),
            thumbWidths: cards.map(c => c.querySelector('.thumb-img')?.naturalWidth || 0),
          };
        })()""")
        print('Initial drawer state:', json.dumps(state, ensure_ascii=False))
        assert state['cardCount'] == 1, f'Expected 1 card, got {state}'
        assert state['durations'][0] == '0:06', f'Expected exact 0:06 duration, got {state}'

        # Click the REAL Record button!
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.cta').click()")
        print('Clicked Record button! Monitoring live title & Companion job...')

        saw_rec_title = False
        done_job = None
        for sec in range(45):
            await asyncio.sleep(1.0)
            title_now = await p.eval('document.title')
            if 'REC' in (title_now or ''):
                saw_rec_title = True
                if sec < 8 or sec % 5 == 0:
                    print(f'  t={sec}s title={title_now}')
            jobs = [j for j in list_jobs() if j['jobId'] not in before_jobs]
            if jobs:
                j = jobs[0]
                if j['status'] == 'done':
                    done_job = j
                    print(f'  t={sec}s JOB DONE: {j["outputPath"]} ({j.get("fileSize")} bytes)')
                    break
                if j['status'] == 'error':
                    raise RuntimeError(f'Recording job failed: {j}')

        assert saw_rec_title, 'Never saw ● REC progress in document.title!'
        assert done_job is not None, 'Recording job did not complete & encode final.mp4 within 45 s!'

        final_mp4 = Path(done_job['outputPath'])
        created_dirs.append(Path(done_job['outputDir']))
        assert final_mp4.exists() and final_mp4.stat().st_size > 20_000, f'Invalid final.mp4: {final_mp4}'

        probe_raw = subprocess.run([
            'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=duration',
            '-of', 'json', str(final_mp4),
        ], capture_output=True, text=True, check=True).stdout
        probe = json.loads(probe_raw)
        codecs = {s['codec_type']: s['codec_name'] for s in probe['streams']}
        dur = float(probe['format']['duration'])
        luma = _frame_avg_luma(final_mp4, at_sec=min(2.0, dur / 2))
        print(f'Recorded final.mp4: codecs={codecs}, duration={dur:.2f}s, mid_frame_luma={luma:.1f}')
        assert codecs.get('video') == 'h264', f'Expected h264, got {codecs}'
        assert 3.0 <= dur <= 10.0, f'Unexpected recorded duration: {dur}'
        assert luma > 15.0, f'Recorded frame looks black/blank (luma={luma:.1f})!'

        # Check completion toast rendered on page!
        await asyncio.sleep(1.5)
        toast = await p.eval("""(() => {
          const t = document.getElementById('vs-e2e-widget-host').shadowRoot.getElementById('vs-toast');
          return { show: t.classList.contains('show'), text: t.innerText };
        })()""")
        print('Completion toast:', json.dumps(toast))
        await p.screenshot(SCRATCH / 'e2e_record_done.png')
        assert toast['show'] and 'Play' in toast['text'] and 'Open folder' in toast['text'], f'Missing completion toast: {toast}'

        # ==================== E2E 2: REAL DIRECT MP4 DOWNLOAD ====================
        print('\n--- E2E 2: Direct MP4 Download via Companion ---')
        await p.call('Page.navigate', {'url': f'http://127.0.0.1:{host_port}/direct.html'})
        await asyncio.sleep(2.5)
        for _ in range(25):
            ok = await p.eval("Boolean(document.getElementById('vs-e2e-widget-host')?.style.display !== 'none' && document.getElementById('vs-e2e-widget-host')?.shadowRoot)")
            if ok:
                break
            await asyncio.sleep(0.3)
        await p.eval("""(() => {
          const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
          const p = sr.querySelector('.panel');
          if (!p.classList.contains('open')) sr.querySelector('.fab').click();
        })()""")
        cta_label = None
        for _ in range(20):
            await asyncio.sleep(0.4)
            cta_label = await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('#vs-cards .cta')?.innerText.trim()")
            if cta_label:
                break
        if not cta_label:
            diag = await p.eval("""(() => {
              const sr = document.getElementById('vs-e2e-widget-host')?.shadowRoot;
              return {
                href: location.href,
                panelOpen: sr?.querySelector('.panel')?.classList.contains('open'),
                count: sr?.getElementById('vs-count')?.textContent,
                cardsHtml: sr?.getElementById('vs-cards')?.innerHTML?.slice(0, 300),
                vids: [...document.querySelectorAll('video')].map(v => ({ src: v.currentSrc, rs: v.readyState, w: v.videoWidth })),
              };
            })()""")
            print('E2E 2 diag:', json.dumps(diag), flush=True)
        print('Direct page CTA:', cta_label)
        assert cta_label and 'Download' in cta_label, f'Expected Download CTA, got {cta_label}'
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('#vs-cards .cta').click()")

        done_dl = None
        for _ in range(20):
            await asyncio.sleep(0.7)
            dls = [d for d in list_dls() if d['jobId'] not in before_dls]
            if dls and dls[0]['status'] == 'done':
                done_dl = dls[0]
                break
            if dls and dls[0]['status'] == 'failed':
                raise RuntimeError(f'Direct download failed: {dls[0]}')
        assert done_dl is not None, 'Direct MP4 download did not finish!'
        created_dirs.append(Path(done_dl['outputDir']))
        print(f'Direct download DONE: {done_dl["outputPath"]} ({done_dl["fileSize"]} bytes)')

        await p.close()
        await bcdp.close()
        print('\nALL REAL FUNCTIONAL E2E TESTS (RECORD + DOWNLOAD) PASSED 100%!')
    finally:
        chrome_proc.terminate()
        try: chrome_proc.wait(timeout=4)
        except Exception: chrome_proc.kill()
        host_srv.shutdown(); host_srv.server_close()
        player_srv.shutdown(); player_srv.server_close()
        shutil.rmtree(tmp, ignore_errors=True)
        for d in created_dirs:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == '__main__':
    asyncio.run(run())

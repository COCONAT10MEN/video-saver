"""Real-Chrome End-to-End test for invisible parallel headless recording.

Verifies:
- 40-second synthetic video with non-repeating FM chirp audio served as .bin blob
  behind an auth-gated HTTP server requiring Cookie: session_token=secret123 (403 otherwise).
- Host page (127.0.0.1) requires localStorage.getItem('lms_auth') === 'ok' to mount
  the cross-origin player iframe (localhost), proving cookie + localStorage forwarding.
- Clicking Record in the floating widget launches a parallel-headless Companion job
  with sections >= 2, progresses Preparing -> Recording -> aligning/encoding -> done,
  and produces a stitched multi-section final.mp4 (H.264/AAC, 36-44s, non-black at 3/20/35s).
- Zero leftover worker Chrome processes or _in-progress scratch folders remain.
"""
import asyncio
import functools
import http.server
import json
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
COMPANION = 'http://127.0.0.1:8782'


def _gen_video(path: Path, dur=40):
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', f'testsrc2=size=640x360:rate=25:duration={dur}',
        '-f', 'lavfi', '-i',
        f'aevalsrc=sin(2*PI*(220+180*sin(2*PI*0.37*t)+95*sin(2*PI*1.9*t))*t)*(0.5+0.4*sin(2*PI*0.73*t)):s=44100:d={dur}',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        '-f', 'mp4',
        str(path),
    ], check=True)


def _frame_avg_luma(video_path: Path, at_sec: float) -> float:
    raw = subprocess.run([
        'ffmpeg', '-v', 'error', '-ss', f'{at_sec:.2f}', '-i', str(video_path),
        '-vframes', '1', '-vf', 'scale=64:36,format=gray', '-f', 'rawvideo', 'pipe:1',
    ], capture_output=True, check=True).stdout
    assert raw, f'Failed to extract frame at {at_sec}s'
    return sum(raw) / len(raw)


class AuthCookieHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith('/lesson.html'):
            cookie = self.headers.get('Cookie') or ''
            if 'session_token=secret123' not in cookie:
                self.send_response(403)
                self.send_header('Content-Type', 'text/plain')
                self.end_headers()
                self.wfile.write(b'Missing auth cookie')
                return
        return super().do_GET()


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
                    raise RuntimeError(f'CDP {method}: {msg["error"]}')
                return msg.get('result', {})

    async def eval(self, expr, timeout=20.0):
        res = await self.call('Runtime.evaluate', {
            'expression': expr, 'awaitPromise': True, 'returnByValue': True,
        }, timeout=timeout)
        if 'exceptionDetails' in res:
            raise RuntimeError(f'JS exception: {res["exceptionDetails"]}')
        return res.get('result', {}).get('value')

    async def close(self):
        if self.ws:
            await self.ws.close()


def _list_jobs():
    return json.loads(urllib.request.urlopen(f'{COMPANION}/recorder/jobs', timeout=3).read())['jobs']


async def run():
    health = json.loads(urllib.request.urlopen(f'{COMPANION}/health', timeout=3).read())
    assert health.get('ok'), f'Companion not healthy: {health}'

    tmp = Path(tempfile.mkdtemp(prefix='omnigrab-par-e2e-'))
    prof = tmp / 'profile'
    prof.mkdir()
    host_dir = tmp / 'host'
    player_dir = tmp / 'player'
    host_dir.mkdir()
    player_dir.mkdir()
    print('Generating 40s synthetic video with non-repeating audio...', flush=True)
    _gen_video(player_dir / 'stream.bin', dur=40)

    player_srv = http.server.ThreadingHTTPServer(
        ('127.0.0.1', 0),
        functools.partial(QuietHandler, directory=str(player_dir)),
    )
    player_port = player_srv.server_address[1]
    threading.Thread(target=player_srv.serve_forever, daemon=True).start()

    (player_dir / 'player.html').write_text("""<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }
</style></head>
<body>
  <video id="v" muted playsinline controls></video>
  <script>
    fetch('/stream.bin').then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).then(b => {
      const v = document.getElementById('v');
      v.src = URL.createObjectURL(new Blob([b], { type: 'video/mp4' }));
      v.load();
    }).catch(e => {
      document.body.innerHTML = '<pre style="color:#f88">' + e + '</pre>';
    });
  </script>
</body>
</html>""", encoding='utf-8')

    host_srv = http.server.ThreadingHTTPServer(
        ('127.0.0.1', 0),
        functools.partial(AuthCookieHandler, directory=str(host_dir)),
    )
    host_port = host_srv.server_address[1]
    threading.Thread(target=host_srv.serve_forever, daemon=True).start()

    (host_dir / 'lesson.html').write_text(f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Parallel E2E Lesson</title>
<style>
  body {{ margin: 0; font-family: sans-serif; background: #0d1520; color: #fff; padding: 28px; }}
  iframe {{ width: 640px; height: 360px; border: 0; border-radius: 10px; background: #000; display: block; }}
</style></head>
<body>
  <h2>Parallel 40s Auth-Gated Lesson</h2>
  <div id="mount"></div>
  <script>
    if (localStorage.getItem('lms_auth') === 'ok') {{
      const f = document.createElement('iframe');
      f.src = 'http://localhost:{player_port}/player.html';
      f.allow = 'autoplay; fullscreen';
      document.getElementById('mount').appendChild(f);
    }} else {{
      document.getElementById('mount').textContent = 'Auth required (missing lms_auth in localStorage)';
    }}
  </script>
</body>
</html>""", encoding='utf-8')

    before_jobs = {j['jobId'] for j in _list_jobs()}
    created_dirs = []

    chrome_proc = subprocess.Popen([
        '/opt/google/chrome/google-chrome',
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-gpu',
        '--window-size=1280,820',
        f'--user-data-dir={prof}',
        '--remote-debugging-port=19455',
        '--enable-unsafe-extension-debugging',
        '--autoplay-policy=no-user-gesture-required',
        'about:blank',
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    try:
        ver = None
        for _ in range(30):
            try:
                ver = json.loads(urllib.request.urlopen('http://127.0.0.1:19455/json/version', timeout=1).read())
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
        print('Loaded extension:', await bcdp.call('Extensions.loadUnpacked', {'path': str(test_ext)}), flush=True)
        await asyncio.sleep(1.0)

        pt = next(t for t in json.loads(urllib.request.urlopen('http://127.0.0.1:19455/json/list', timeout=2).read()) if t['type'] == 'page')
        p = CDP(pt['webSocketDebuggerUrl'])
        await p.connect()
        await p.call('Page.enable')
        await p.call('Runtime.enable')
        await p.call('Network.enable')
        await p.call('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 820, 'deviceScaleFactor': 1, 'mobile': False})

        # Set first-party auth cookie on 127.0.0.1 (host origin) and localStorage on 127.0.0.1
        await p.call('Network.setCookies', {'cookies': [{
            'name': 'session_token',
            'value': 'secret123',
            'domain': '127.0.0.1',
            'path': '/',
        }]})
        await p.call('Page.navigate', {'url': f'http://127.0.0.1:{host_port}/lesson.html'})
        await asyncio.sleep(0.8)
        await p.eval("localStorage.setItem('lms_auth', 'ok'); location.reload();")
        await asyncio.sleep(3.0)

        # Wait for floating widget to detect the 40s video
        found = False
        for _ in range(25):
            ok = await p.eval("Boolean(document.getElementById('vs-e2e-widget-host')?.style.display !== 'none' && document.getElementById('vs-e2e-widget-host')?.shadowRoot)")
            if ok:
                found = True
                break
            await asyncio.sleep(0.4)
        if not found:
            diag = await p.eval("""({
              href: location.href,
              lmsAuth: localStorage.getItem('lms_auth'),
              mountText: document.getElementById('mount')?.innerHTML,
              hasHost: Boolean(document.getElementById('vs-e2e-widget-host')),
              hostDisplay: document.getElementById('vs-e2e-widget-host')?.style.display,
            })""")
            print('DIAG:', json.dumps(diag), flush=True)
        assert found, 'Floating widget did not appear on parallel lesson page'

        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.fab').click()")
        await asyncio.sleep(1.6)

        state = await p.eval("""(() => {
          const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
          const cards = [...sr.querySelectorAll('.card')];
          return {
            selectCount: sr.querySelectorAll('select, .speed-sel').length,
            cardCount: cards.length,
            durations: cards.map(c => c.querySelector('.dur')?.textContent),
            ctaTexts: cards.map(c => c.querySelector('.cta')?.innerText.trim()),
          };
        })()""")
        print('Drawer state:', json.dumps(state), flush=True)
        assert state['selectCount'] == 0, f'Unexpected speed dropdown: {state}'
        assert state['cardCount'] == 1 and state['durations'][0] == '0:40', f'Unexpected card state: {state}'

        # Click Record!
        await p.eval("document.getElementById('vs-e2e-widget-host').shadowRoot.querySelector('.cta').click()")
        t0 = time.monotonic()
        print('Clicked Record — monitoring parallel-headless job...', flush=True)
        await asyncio.sleep(2.0)
        wdiag = await p.eval("""(() => {
          const sr = document.getElementById('vs-e2e-widget-host').shadowRoot;
          return {
            helper: sr.getElementById('vs-helper')?.textContent,
            phase: sr.getElementById('vs-phase')?.textContent,
            msg: sr.getElementById('vs-msg')?.textContent,
            panelOpen: sr.querySelector('.panel')?.classList.contains('open'),
          };
        })()""")
        print('Widget after click:', json.dumps(wdiag), flush=True)

        seen_statuses = set()
        done_job = None
        last_phase = ''
        for _ in range(120):
            await asyncio.sleep(1.2)
            jobs = [j for j in _list_jobs() if j['jobId'] not in before_jobs]
            if not jobs:
                continue
            j = jobs[0]
            st = j.get('status')
            seen_statuses.add(st)
            phase = j.get('phase') or ''
            if phase != last_phase:
                last_phase = phase
                print(f'  t={time.monotonic()-t0:.1f}s status={st} sections={j.get("sections")} pct={round((j.get("progress") or 0)*100)}% phase={phase}', flush=True)
            if st == 'done':
                done_job = j
                break
            if st == 'error':
                raise RuntimeError(f'Parallel job failed: {json.dumps(j, ensure_ascii=False)}')

        assert done_job is not None, f'Parallel job did not complete in time! seen={seen_statuses}'
        created_dirs.append(Path(done_job['outputDir']))
        print(f'DONE in {time.monotonic()-t0:.1f}s! mode={done_job.get("mode")} sections={done_job.get("sections")} report_mode={done_job.get("report", {}).get("mode")}', flush=True)

        assert done_job.get('mode') == 'parallel-headless', f'Expected mode=parallel-headless, got {done_job}'
        assert int(done_job.get('sections') or 0) >= 2, f'Expected >=2 parallel sections, got {done_job}'
        assert done_job.get('report', {}).get('mode') == 'multi-section', f'Expected multi-section stitch report, got {done_job.get("report")}'
        assert 'preparing' in seen_statuses or 'recording' in seen_statuses, f'Unexpected status progression: {seen_statuses}'

        final_mp4 = Path(done_job['outputPath'])
        assert final_mp4.exists() and final_mp4.stat().st_size > 100_000, f'Invalid final.mp4: {final_mp4}'

        probe_raw = subprocess.run([
            'ffprobe', '-v', 'error',
            '-show_entries', 'stream=codec_type,codec_name:format=duration',
            '-of', 'json', str(final_mp4),
        ], capture_output=True, text=True, check=True).stdout
        probe = json.loads(probe_raw)
        codecs = {s['codec_type']: s['codec_name'] for s in probe['streams']}
        dur = float(probe['format']['duration'])
        lumas = {t: round(_frame_avg_luma(final_mp4, t), 1) for t in (3.0, 20.0, 35.0)}
        print(f'final.mp4: codecs={codecs}, duration={dur:.2f}s, lumas={lumas}, report={json.dumps(done_job.get("report"))}', flush=True)
        assert codecs.get('video') == 'h264' and codecs.get('audio') == 'aac', f'Bad codecs: {codecs}'
        assert 36.0 <= dur <= 44.0, f'Unexpected duration: {dur}'
        assert all(v > 15.0 for v in lumas.values()), f'Blank/black frames detected: {lumas}'

        # Verify zero leftover worker scratch folder
        scratch_job = Path(health['outputDir']) / '_in-progress' / done_job['jobId']
        assert not scratch_job.exists(), f'Leftover scratch dir exists: {scratch_job}'

        # Verify zero leftover worker Chrome processes for this jobId
        pg = subprocess.run(['pgrep', '-af', done_job['jobId']], capture_output=True, text=True)
        assert not pg.stdout.strip(), f'Leftover worker processes found: {pg.stdout}'

        await p.close()
        await bcdp.close()
        print('\nPARALLEL HEADLESS E2E TEST PASSED 100%!', flush=True)
    finally:
        chrome_proc.terminate()
        try:
            chrome_proc.wait(timeout=4)
        except Exception:
            chrome_proc.kill()
        host_srv.shutdown(); host_srv.server_close()
        player_srv.shutdown(); player_srv.server_close()
        shutil.rmtree(tmp, ignore_errors=True)
        for d in created_dirs:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == '__main__':
    asyncio.run(run())

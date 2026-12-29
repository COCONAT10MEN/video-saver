'use strict';

let job = null;
const started = new Set();

function fmt(s) {
  s = Math.max(0, Math.round(Number(s) || 0));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

chrome.storage.local.get('pendingRecorderJob', (data) => {
  job = data.pendingRecorderJob;
  if (!job) {
    document.getElementById('job-info').textContent = 'No pending recording.';
    return;
  }
  document.getElementById('job-info').textContent =
    `${job.title} — Click Start on each tab to begin recording.`;
  const box = document.getElementById('sections');
  box.innerHTML = '';

  for (const sec of job.sections) {
    const row = document.createElement('div');
    row.className = 'sec';
    const targetTabId = sec.workerTabId || job.sourceTabId;
    row.innerHTML = `<div><div class="sec-title">Part ${sec.index + 1}</div><div class="sec-sub">${fmt(sec.start)} – ${sec.end ? fmt(sec.end) : 'end'}</div></div>`;
    const btn = document.createElement('button');
    btn.textContent = 'Start';
    btn.onclick = () => {
      chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
        if (chrome.runtime.lastError || !streamId) {
          document.getElementById('status').textContent =
            chrome.runtime.lastError?.message || 'Permission denied — click the Video Saver icon on that tab.';
          return;
        }
        started.add(sec.index);
        btn.disabled = true;
        btn.textContent = 'Recording';
        chrome.runtime.sendMessage({
          type: 'START_GUIDED_CAPTURE',
          jobId: job.jobId,
          section: { ...sec, workerTabId: targetTabId },
          streamId,
          title: job.title,
          listen: job.listen,
          companion: job.companion,
        }, (r) => {
          document.getElementById('status').textContent = r?.ok
            ? `${started.size} of ${job.sections.length} recording`
            : (r?.error || 'Could not start');
        });
      });
    };
    row.append(btn);
    box.append(row);
  }
});

document.getElementById('stop-all').addEventListener('click', () => {
  if (!job) return;
  chrome.runtime.sendMessage({ type: 'STOP_TASK', jobId: job.jobId }, () => {
    document.getElementById('status').textContent = 'Stopping and saving video...';
  });
});

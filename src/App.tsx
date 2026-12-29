import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { api, pickFolderDialog, tauriInvoke } from './api';
import { applyExpressiveTheme } from './theme/theme';
import type { ActiveJob, AppInfo, LibraryItem, Settings, UpdateInfo, ViewId } from './types';
import { GlassSurface } from './ui/GlassSurface';
import { Icon } from './ui/Icon';
import { ExpressiveShape } from './ui/Shape';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from './ui/motion';
import { DownloadsView } from './views/DownloadsView';
import { ExtensionView } from './views/ExtensionView';
import { LibraryView } from './views/LibraryView';
import { SettingsView } from './views/SettingsView';
import { SetupWizardView } from './views/SetupWizardView';

const DEFAULT_SETTINGS: Settings = {
  outputDir: '',
  autoStart: true,
  checkUpdates: true,
  maxWorkers: 0,
  theme: 'dark',
  seedColor: '#00687A',
  transparency: 'glass',
};

const NAV_ITEMS: { id: ViewId; label: string; icon: string }[] = [
  { id: 'downloads', label: 'Downloads', icon: 'download' },
  { id: 'library', label: 'Library', icon: 'video_library' },
  { id: 'extension', label: 'Extension', icon: 'extension' },
  { id: 'settings', label: 'Settings', icon: 'tune' },
];

function getInitialQuery() {
  const qs = new URLSearchParams(window.location.search);
  const v = qs.get('view');
  const view: ViewId =
    v === 'library' || v === 'extension' || v === 'settings' ? v : 'downloads';
  const theme: 'dark' | 'light' | null =
    qs.get('theme') === 'light' ? 'light' : qs.get('theme') === 'dark' ? 'dark' : null;
  const transparency: 'glass' | 'reduced' | null =
    qs.get('transparency') === 'reduced'
      ? 'reduced'
      : qs.get('transparency') === 'glass'
        ? 'glass'
        : null;
  return {
    view,
    setup: qs.get('mode') === 'setup',
    step: Number(qs.get('step') || '0') || 0,
    theme,
    seed: qs.get('seed'),
    transparency,
  };
}

export default function App() {
  const initQ = useRef(getInitialQuery()).current;
  const [view, setView] = useState<ViewId>(initQ.view);
  const [setupMode, setSetupMode] = useState(initQ.setup);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<Settings>({
    ...DEFAULT_SETTINGS,
    ...(initQ.theme ? { theme: initQ.theme } : {}),
    ...(initQ.seed ? { seedColor: initQ.seed } : {}),
    ...(initQ.transparency ? { transparency: initQ.transparency } : {}),
  });
  const [osAccent, setOsAccent] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);
  const [activeJobs, setActiveJobs] = useState<ActiveJob[]>([]);
  const [library, setLibrary] = useState<LibraryItem[]>([]);
  const [libraryBytes, setLibraryBytes] = useState(0);
  const [repairing, setRepairing] = useState(false);
  const [extMsg, setExtMsg] = useState<{ text: string; err?: boolean } | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [logoMorph, setLogoMorph] = useState(false);
  const dragDepth = useRef(0);

  // Apply Material 3 Expressive + Glass tokens whenever appearance changes
  useEffect(() => {
    applyExpressiveTheme(settings.seedColor, settings.theme, settings.transparency, osAccent);
  }, [settings.seedColor, settings.theme, settings.transparency, osAccent]);

  // Initial Tauri launch mode + OS accent
  useEffect(() => {
    tauriInvoke<string>('get_os_accent').then((acc) => {
      if (acc) setOsAccent(acc);
    });
    if (!initQ.setup) {
      tauriInvoke<string>('get_launch_mode').then((mode) => {
        if (mode === 'setup') setSetupMode(true);
      });
    }
  }, [initQ.setup]);

  const showToast = useCallback((text: string, err = false) => {
    setToast({ text, err });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3600);
  }, []);

  const fetchInfo = useCallback(async () => {
    try {
      const res = await api<AppInfo>('/app/info');
      if (res && res.ok) {
        setInfo(res);
        setSettings((prev) => ({
          ...prev,
          ...res.settings,
          ...(initQ.theme ? { theme: initQ.theme } : {}),
          ...(initQ.seed ? { seedColor: initQ.seed } : {}),
          ...(initQ.transparency ? { transparency: initQ.transparency } : {}),
        }));
      }
    } catch {
      // Engine still booting
    }
  }, [initQ.seed, initQ.theme, initQ.transparency]);

  const fetchLibrary = useCallback(async () => {
    try {
      const res = await api<{ ok: boolean; items: LibraryItem[]; totalBytes: number }>('/library');
      if (res.ok) {
        setLibrary(res.items || []);
        setLibraryBytes(res.totalBytes || 0);
      }
    } catch {
      // Ignore while booting
    }
  }, []);

  const fetchJobs = useCallback(async () => {
    try {
      const [dlRes, recRes] = await Promise.all([
        api<{ ok: boolean; downloads: Record<string, unknown>[] }>('/downloads'),
        api<{ ok: boolean; jobs: Record<string, unknown>[] }>('/recorder/jobs'),
      ]);
      const running: ActiveJob[] = [];
      for (const d of dlRes.downloads || []) {
        const s = String(d.status || '');
        if (s === 'checking' || s === 'downloading') {
          running.push({
            jobId: String(d.jobId),
            title: String(d.title || 'Video'),
            status: s,
            phase: String(d.phase || 'Downloading…'),
            progress: Number(d.progress || 0),
            createdAt: Number(d.createdAt || 0),
            _kind: 'download',
          });
        }
      }
      for (const j of recRes.jobs || []) {
        const s = String(j.status || '');
        if (s === 'preparing' || s === 'recording' || s === 'aligning' || s === 'encoding') {
          running.push({
            jobId: String(j.jobId),
            title: String(j.title || 'Recording'),
            status: s,
            phase: String(j.phase || s),
            progress: Number(j.progress || 0),
            sections: Number(j.sections || 1),
            mode: String(j.mode || ''),
            createdAt: Number(j.createdAt || 0),
            _kind: 'record',
          });
        }
      }
      running.sort((a, b) => b.createdAt - a.createdAt);
      setActiveJobs(running);
    } catch {
      // Ignore while booting
    }
  }, []);

  useEffect(() => {
    fetchInfo();
    fetchLibrary();
    fetchJobs();
    const jobTimer = window.setInterval(fetchJobs, 1500);
    const infoTimer = window.setInterval(fetchInfo, 5000);
    return () => {
      window.clearInterval(jobTimer);
      window.clearInterval(infoTimer);
    };
  }, [fetchInfo, fetchJobs, fetchLibrary]);

  // Background update check on startup
  useEffect(() => {
    if (!info?.settings.checkUpdates || setupMode) return;
    api<UpdateInfo>('/app/update/check')
      .then((res) => {
        if (res.ok && res.updateAvailable) setUpdateInfo(res);
      })
      .catch(() => {});
  }, [info?.settings.checkUpdates, setupMode]);

  const handleDownload = useCallback(
    async (explicitUrl?: string) => {
      const target = (explicitUrl ?? url).trim();
      if (!target) return;
      if (!/^https?:\/\//i.test(target)) {
        showToast('Enter a valid http:// or https:// video link.', true);
        return;
      }
      setBusy(true);
      try {
        const res = await api<{ ok: boolean; error?: string }>('/download-stream', {
          method: 'POST',
          body: JSON.stringify({ url: target, title: 'Video' }),
        });
        if (res.ok) {
          setUrl('');
          setView('downloads');
          showToast('Started downloading video.');
          fetchJobs();
        } else {
          showToast(res.error || 'Could not start download.', true);
        }
      } catch {
        showToast('Background engine is not responding.', true);
      } finally {
        setBusy(false);
      }
    },
    [fetchJobs, showToast, url],
  );

  // Global Ctrl+V paste to quick-fill URL
  useEffect(() => {
    if (setupMode) return;
    const onPaste = (e: ClipboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      const text = e.clipboardData?.getData('text')?.trim() || '';
      if (/^https?:\/\//i.test(text)) {
        setUrl(text);
        setView('downloads');
        showToast('Pasted link from clipboard — click Download.');
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [setupMode, showToast]);

  // Drag & drop URL anywhere on window
  useEffect(() => {
    if (setupMode) return;
    const onEnter = (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => e.preventDefault();
    const onLeave = (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const text = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '').trim();
      if (/^https?:\/\//i.test(text)) {
        setUrl(text);
        setView('downloads');
        showToast('Dropped link ready to download.');
      }
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [setupMode, showToast]);

  const handleCancelJob = async (jobId: string) => {
    try {
      await api(`/recorder/job/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      fetchJobs();
    } catch {
      // ignore
    }
  };

  const handleOpenFolder = async (path?: string) => {
    try {
      await api('/open-folder', { method: 'POST', body: JSON.stringify({ path: path || '' }) });
    } catch {
      // ignore
    }
  };

  const handlePlay = async (path: string) => {
    try {
      await api('/play', { method: 'POST', body: JSON.stringify({ path }) });
    } catch {
      // ignore
    }
  };

  const handleRepairExt = async () => {
    setRepairing(true);
    setExtMsg(null);
    try {
      const res = await api<{ ok: boolean; error?: string }>('/app/extension/repair', { method: 'POST' });
      if (res.ok) {
        setExtMsg({ text: 'Extension policy installed. Restart Chrome if needed.' });
        fetchInfo();
      } else {
        setExtMsg({ text: res.error || 'Could not install extension policy.', err: true });
      }
    } catch {
      setExtMsg({ text: 'Background engine is not responding.', err: true });
    } finally {
      setRepairing(false);
    }
  };

  const handleUpdateSettings = async (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      const res = await api<{ ok: boolean; settings?: Settings }>('/app/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      if (res.ok && res.settings) {
        setSettings(res.settings);
      }
    } catch {
      // keep local preview change
    }
  };

  const handleBrowseFolder = async () => {
    const picked = await pickFolderDialog();
    if (picked) {
      handleUpdateSettings({ outputDir: picked });
      fetchLibrary();
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateNote(null);
    try {
      const res = await api<UpdateInfo>('/app/update/check');
      if (res.ok && res.updateAvailable) {
        setUpdateInfo(res);
        setUpdateNote(`Version ${res.latestVersion} is available.`);
      } else if (res.ok) {
        setUpdateNote('You are on the latest version.');
      } else {
        setUpdateNote(res.error || 'Could not check for updates.');
      }
    } catch {
      setUpdateNote('Could not reach GitHub right now.');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleApplyUpdate = async () => {
    if (!updateInfo?.assetUrl || !updateInfo?.assetName) {
      if (updateInfo?.releaseUrl) {
        await api('/app/open-url', { method: 'POST', body: JSON.stringify({ url: updateInfo.releaseUrl }) });
      }
      return;
    }
    await api('/app/update/apply', {
      method: 'POST',
      body: JSON.stringify({ assetUrl: updateInfo.assetUrl, assetName: updateInfo.assetName }),
    });
    showToast('Downloading update in the background…');
    setUpdateInfo(null);
  };

  const recommendedWorkers = info?.autoEstimate?.recommendedSections ?? 4;
  const extReady = Boolean(info?.extension?.policyInstalled && info?.extension?.upToDate);

  if (setupMode) {
    return (
      <MotionConfig reducedMotion="user">
        <SetupWizardView
          initialOutputDir={settings.outputDir || info?.outputDir || ''}
          initialStep={initQ.step}
          onFinish={() => {
            setSetupMode(false);
            fetchInfo();
            fetchLibrary();
          }}
        />
      </MotionConfig>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div className="app-backdrop">
        {/* Stationary tinted blobs behind frosted glass */}
        <div className="blob blob-1" />
        <div className="blob blob-2" />
        <div className="blob blob-3" />

        {/* Floating Pill Navigation Rail */}
        <GlassSurface strength="regular" className="nav-rail">
          <motion.div
            className="rail-logo"
            onClick={() => {
              setLogoMorph((m) => !m);
              setView('downloads');
            }}
            whileHover={{ scale: 1.07 }}
            whileTap={{ scale: 0.92 }}
            transition={SPRING_SPATIAL_FAST}
            title="Video Saver"
          >
            <div className="shape-bg">
              <ExpressiveShape
                name={logoMorph ? 'Flower' : 'Cookie12Sided'}
                size={48}
                fill="var(--md-sys-color-primary)"
              />
            </div>
            <Icon name="download" size={23} filled className="logo-glyph" />
          </motion.div>

          <nav className="rail-items" aria-label="Main navigation">
            {NAV_ITEMS.map((item) => {
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`rail-btn ${active ? 'active' : ''}`}
                  onClick={() => {
                    setView(item.id);
                    if (item.id === 'library') fetchLibrary();
                  }}
                >
                  <span className="rail-pill-wrap">
                    {active && (
                      <motion.span
                        layoutId="rail-active-pill"
                        className="rail-pill-bg"
                        transition={SPRING_SPATIAL_FAST}
                      />
                    )}
                    <Icon name={item.icon} filled={active} size={22} className="rail-pill-icon" />
                    {item.id === 'downloads' && activeJobs.length > 0 && (
                      <span className="rail-badge">{activeJobs.length}</span>
                    )}
                    {item.id === 'extension' && info && (
                      <span className={`rail-dot ${extReady ? '' : 'warn'}`} />
                    )}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="rail-foot">
            <span className="worker-pill" title="Parallel sections ready">
              {recommendedWorkers}×
            </span>
          </div>
        </GlassSurface>

        {/* Active View Content */}
        <div style={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column', gap: 12, position: 'relative', zIndex: 1 }}>
          <AnimatePresence>
            {updateInfo?.updateAvailable && (
              <motion.div
                initial={{ opacity: 0, y: -12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={SPRING_SPATIAL_DEFAULT}
                style={{ padding: '4px 14px 0 6px' }}
              >
                <GlassSurface strength="regular" className="update-strip">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Icon name="system_update" size={22} filled />
                    <div>
                      <div style={{ fontWeight: 750, fontSize: 14 }}>
                        Update v{updateInfo.latestVersion} is ready
                      </div>
                      <div className="panel-sub">You are running v{updateInfo.currentVersion}.</div>
                    </div>
                  </div>
                  <div className="row-gap">
                    <button type="button" className="m3-btn glass sm" onClick={() => setUpdateInfo(null)}>
                      Later
                    </button>
                    <button type="button" className="m3-btn primary sm" onClick={handleApplyUpdate}>
                      Update now
                    </button>
                  </div>
                </GlassSurface>
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence mode="wait">
            {view === 'downloads' && (
              <DownloadsView
                key="downloads"
                url={url}
                onUrlChange={setUrl}
                onSubmit={handleDownload}
                busy={busy}
                toast={toast}
                activeJobs={activeJobs}
                onCancel={handleCancelJob}
                recommendedWorkers={recommendedWorkers}
                outputDir={settings.outputDir || info?.outputDir || ''}
                onOpenFolder={() => handleOpenFolder()}
              />
            )}
            {view === 'library' && (
              <LibraryView
                key="library"
                items={library}
                totalBytes={libraryBytes}
                onPlay={handlePlay}
                onOpenFolder={handleOpenFolder}
                onRefresh={fetchLibrary}
              />
            )}
            {view === 'extension' && (
              <ExtensionView
                key="extension"
                extension={info?.extension}
                repairing={repairing}
                message={extMsg}
                onRepair={handleRepairExt}
                onRefresh={fetchInfo}
              />
            )}
            {view === 'settings' && (
              <SettingsView
                key="settings"
                settings={settings}
                version={info?.version || '1.0.0'}
                ffmpeg={Boolean(info?.ffmpeg)}
                ffprobe={Boolean(info?.ffprobe)}
                device={info?.device}
                estimate={info?.autoEstimate}
                checkingUpdate={checkingUpdate}
                updateNote={updateNote}
                onUpdateSettings={handleUpdateSettings}
                onBrowseFolder={handleBrowseFolder}
                onCheckUpdates={handleCheckUpdates}
              />
            )}
          </AnimatePresence>
        </div>

        {/* Drag & Drop Glass Overlay */}
        <AnimatePresence>
          {dragging && (
            <motion.div
              className="glass-surface glass-thick drop-overlay"
              initial={{ opacity: 0, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.98 }}
              transition={SPRING_SPATIAL_FAST}
            >
              <ExpressiveShape name="SoftBurst" size={88} fill="var(--md-sys-color-primary-container)" />
              <div style={{ fontSize: 22, fontWeight: 800 }}>Drop video link to save</div>
              <div className="panel-sub">Release to load it into Downloads.</div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}

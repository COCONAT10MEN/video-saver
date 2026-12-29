import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { pickFolderDialog, tauriInvoke } from '../api';
import { GlassSurface } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { ExpressiveShape } from '../ui/Shape';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from '../ui/motion';

interface SetupDefaults {
  platform: string;
  installDir: string;
  outputDir: string;
  autoStart: boolean;
  createMenuShortcut: boolean;
  createDesktopShortcut: boolean;
  installerSource: string;
}

interface SetupWizardViewProps {
  initialOutputDir: string;
  initialStep?: number;
  onFinish: () => void;
}

function getQueryPlatform(): string | null {
  const p = new URLSearchParams(window.location.search).get('platform');
  return p === 'windows' || p === 'linux' ? p : null;
}

export function SetupWizardView({ initialOutputDir, initialStep = 0, onFinish }: SetupWizardViewProps) {
  const queryPlatform = getQueryPlatform();
  const [step, setStep] = useState(Math.max(0, Math.min(3, initialStep)));
  const [platform, setPlatform] = useState(queryPlatform || 'linux');
  const [consent, setConsent] = useState<'accept' | 'decline'>('accept');
  const [installDir, setInstallDir] = useState(
    queryPlatform === 'windows' ? 'C:\\Program Files\\Video Saver' : '~/.local/opt/video-saver',
  );
  const [outputDir, setOutputDir] = useState(
    initialOutputDir || (queryPlatform === 'windows' ? 'C:\\Users\\You\\Videos\\Video Saver' : '~/Videos/Video Saver'),
  );
  const [autoStart, setAutoStart] = useState(true);
  const [createMenuShortcut, setCreateMenuShortcut] = useState(true);
  const [createDesktopShortcut, setCreateDesktopShortcut] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [done, setDone] = useState(false);
  const [installedExe, setInstalledExe] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    tauriInvoke<SetupDefaults>('get_setup_defaults').then((defs) => {
      if (!defs) return;
      if (!queryPlatform) setPlatform(defs.platform || 'linux');
      if (defs.installDir) setInstallDir(defs.installDir);
      if (defs.outputDir) setOutputDir(defs.outputDir);
      setAutoStart(defs.autoStart);
      setCreateMenuShortcut(defs.createMenuShortcut);
      setCreateDesktopShortcut(defs.createDesktopShortcut);
    });
  }, [queryPlatform]);

  const isWindows = platform === 'windows';

  const handleBrowseInstall = async () => {
    const picked = await pickFolderDialog('Choose Install Folder');
    if (picked) setInstallDir(picked);
  };

  const handleBrowseOutput = async () => {
    const picked = await pickFolderDialog('Choose Save Folder');
    if (picked) setOutputDir(picked);
  };

  const handleCancel = async () => {
    const res = await tauriInvoke('cancel_setup');
    if (res === null) {
      window.close();
    }
  };

  const handleInstall = async () => {
    setInstalling(true);
    setErr(null);
    setStep(3);
    try {
      const res = await tauriInvoke<{ ok: boolean; installedExe?: string; installDir?: string }>(
        'complete_setup',
        {
          installDir,
          outputDir,
          autoStart,
          createMenuShortcut,
          createDesktopShortcut,
        },
      );
      if (res && res.ok) {
        if (res.installedExe) setInstalledExe(res.installedExe);
        if (res.installDir) setInstallDir(res.installDir);
        setDone(true);
      } else if (res === null) {
        // Preview mode in browser without Tauri IPC
        setDone(true);
      } else {
        setErr('Could not finish setup. Check folder permissions and try again.');
      }
    } catch (e) {
      setErr(typeof e === 'string' ? e : 'Setup failed. Check folder permissions and try again.');
    } finally {
      setInstalling(false);
    }
  };

  const handleOpenApp = async () => {
    if (installedExe) {
      await tauriInvoke('launch_installed_and_exit', { installedExe });
    } else {
      onFinish();
    }
  };

  return (
    <div className="wizard-shell">
      <div className="blob blob-1" />
      <div className="blob blob-2" />
      <div className="blob blob-3" />

      <GlassSurface strength="thick" className="wizard-card">
        <div className="row-between">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ position: 'relative', width: 42, height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <ExpressiveShape name="Cookie12Sided" size={42} fill="var(--md-sys-color-primary)" />
              <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--md-sys-color-on-primary)' }}>
                <Icon name="download" size={20} filled />
              </div>
            </div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 800, letterSpacing: '-0.02em' }}>Video Saver Setup</div>
              <div style={{ fontSize: 12, color: 'var(--md-sys-color-on-surface-variant)' }}>v1.0.0</div>
            </div>
          </div>

          <div className="wizard-dots" aria-label={`Step ${step + 1} of 4`}>
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className={`wizard-dot ${i === step ? 'active' : i < step ? 'done' : ''}`} />
            ))}
          </div>
        </div>

        <AnimatePresence mode="wait">
          {step === 0 && (
            <motion.div
              key="w0"
              initial={{ opacity: 0, x: 18 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -18 }}
              transition={SPRING_SPATIAL_DEFAULT}
              style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
            >
              <h1 style={{ margin: 0, fontSize: 30, fontWeight: 800, letterSpacing: '-0.03em' }}>
                Save videos in one click.
              </h1>
              <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.55, color: 'var(--md-sys-color-on-surface-variant)' }}>
                This quick setup puts Video Saver on your computer, sets your folders, and adds the matching Chrome extension automatically.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                {[
                  { icon: 'bolt', text: 'Direct downloads for normal streams, fast parallel recording for protected ones' },
                  { icon: 'extension', text: 'Installs and updates the Chrome extension without developer mode' },
                  { icon: 'layers', text: 'Runs quietly in the tray and cleans up temporary files automatically' },
                ].map((f) => (
                  <div
                    key={f.text}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 12,
                      padding: '10px 14px',
                      borderRadius: 14,
                      background: 'var(--md-sys-color-surface-container-highest)',
                      fontSize: 13.5,
                      fontWeight: 550,
                    }}
                  >
                    <Icon name={f.icon} size={20} filled />
                    <span>{f.text}</span>
                  </div>
                ))}
              </div>
            </motion.div>
          )}

          {step === 1 && (
            <motion.div
              key="w1"
              initial={{ opacity: 0, x: 18 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -18 }}
              transition={SPRING_SPATIAL_DEFAULT}
              style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
            >
              <h1 style={{ margin: 0, fontSize: 26, fontWeight: 800, letterSpacing: '-0.025em' }}>
                Before we add the Chrome extension
              </h1>
              <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: 'var(--md-sys-color-on-surface-variant)' }}>
                To add its extension without asking you to turn on Developer Mode, Video Saver registers one local extension policy in Chrome.
              </p>
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: 16,
                  background: 'var(--md-sys-color-tertiary-container)',
                  color: 'var(--md-sys-color-on-tertiary-container)',
                  fontSize: 13.5,
                  lineHeight: 1.5,
                  fontWeight: 550,
                }}
              >
                After setup, Chrome’s menu will show <strong>“Managed by your organization.”</strong> That is normal for locally registered extensions — no company controls your browser, and uninstalling Video Saver removes the policy right away.
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <button
                  type="button"
                  className={`radio-card ${consent === 'accept' ? 'selected' : ''}`}
                  onClick={() => setConsent('accept')}
                >
                  <Icon name={consent === 'accept' ? 'radio_button_checked' : 'radio_button_unchecked'} size={20} filled />
                  <span>I understand — continue and add the Chrome extension</span>
                </button>
                <button
                  type="button"
                  className={`radio-card ${consent === 'decline' ? 'selected' : ''}`}
                  onClick={() => setConsent('decline')}
                >
                  <Icon name={consent === 'decline' ? 'radio_button_checked' : 'radio_button_unchecked'} size={20} filled />
                  <span>No thanks — cancel setup</span>
                </button>
              </div>
            </motion.div>
          )}

          {step === 2 && (
            <motion.div
              key="w2"
              initial={{ opacity: 0, x: 18 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -18 }}
              transition={SPRING_SPATIAL_DEFAULT}
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <h1 style={{ margin: 0, fontSize: 25, fontWeight: 800, letterSpacing: '-0.025em' }}>
                Choose folders & shortcuts
              </h1>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--md-sys-color-on-surface-variant)' }}>
                  Install folder
                </label>
                <div className="row-gap">
                  <input
                    type="text"
                    className="tonal-input"
                    value={installDir}
                    onChange={(e) => setInstallDir(e.target.value)}
                    aria-label="Install folder"
                  />
                  <button type="button" className="m3-btn tonal sm" onClick={handleBrowseInstall}>
                    <Icon name="folder_open" size={18} />
                    Browse
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--md-sys-color-on-surface-variant)' }}>
                  Download folder
                </label>
                <div className="row-gap">
                  <input
                    type="text"
                    className="tonal-input"
                    value={outputDir}
                    onChange={(e) => setOutputDir(e.target.value)}
                    aria-label="Download folder"
                  />
                  <button type="button" className="m3-btn tonal sm" onClick={handleBrowseOutput}>
                    <Icon name="folder_open" size={18} />
                    Browse
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', marginTop: 2 }}>
                <div className="setting-row" style={{ padding: '8px 0' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>Start in tray at login</div>
                    <div className="panel-sub">So the Chrome button is always ready.</div>
                  </div>
                  <label className="m3-switch">
                    <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
                    <span className="m3-switch-track"><span className="m3-switch-thumb" /></span>
                  </label>
                </div>

                <div className="setting-row" style={{ padding: '8px 0' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                      {isWindows ? 'Add Start Menu shortcut' : 'Add app menu shortcut'}
                    </div>
                    <div className="panel-sub">Launch Video Saver easily from your launcher.</div>
                  </div>
                  <label className="m3-switch">
                    <input type="checkbox" checked={createMenuShortcut} onChange={(e) => setCreateMenuShortcut(e.target.checked)} />
                    <span className="m3-switch-track"><span className="m3-switch-thumb" /></span>
                  </label>
                </div>

                <div className="setting-row" style={{ padding: '8px 0' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>Create Desktop shortcut</div>
                    <div className="panel-sub">Put a Video Saver icon on your Desktop.</div>
                  </div>
                  <label className="m3-switch">
                    <input type="checkbox" checked={createDesktopShortcut} onChange={(e) => setCreateDesktopShortcut(e.target.checked)} />
                    <span className="m3-switch-track"><span className="m3-switch-thumb" /></span>
                  </label>
                </div>
              </div>
            </motion.div>
          )}

          {step === 3 && (
            <motion.div
              key="w3"
              initial={{ opacity: 0, x: 18 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -18 }}
              transition={SPRING_SPATIAL_DEFAULT}
              style={{ display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'center', textAlign: 'center', padding: '12px 0' }}
            >
              <div style={{ position: 'relative', width: 88, height: 88, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <ExpressiveShape
                  name={done ? 'Flower' : 'SoftBurst'}
                  size={88}
                  fill={err ? 'var(--md-sys-color-error-container)' : 'var(--md-sys-color-primary-container)'}
                />
                <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: err ? 'var(--md-sys-color-on-error-container)' : 'var(--md-sys-color-on-primary-container)' }}>
                  <Icon name={err ? 'error' : done ? 'check' : 'hourglass_top'} size={36} filled />
                </div>
              </div>
              <h1 style={{ margin: 0, fontSize: 26, fontWeight: 800 }}>
                {installing ? 'Installing Video Saver…' : err ? 'Setup hit a snag' : 'All set!'}
              </h1>
              <p style={{ margin: 0, fontSize: 14, color: 'var(--md-sys-color-on-surface-variant)', maxWidth: 440, lineHeight: 1.5 }}>
                {err
                  ? err
                  : done
                    ? `Installed to ${installDir}. If Chrome is open, restart it once so the extension icon appears in your toolbar.`
                    : 'Copying files, registering the Chrome extension, and saving your preferences…'}
              </p>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="row-between" style={{ paddingTop: 4 }}>
          {step > 0 && step < 3 ? (
            <button type="button" className="m3-btn glass sm" onClick={() => setStep(step - 1)}>
              Back
            </button>
          ) : (
            <span />
          )}

          {step === 0 && (
            <motion.button
              type="button"
              className="m3-btn primary"
              onClick={() => setStep(1)}
              whileTap={{ scale: 0.96 }}
              transition={SPRING_SPATIAL_FAST}
            >
              Get started
              <Icon name="arrow_forward" size={18} />
            </motion.button>
          )}
          {step === 1 && (
            consent === 'decline' ? (
              <motion.button
                type="button"
                className="m3-btn error"
                onClick={handleCancel}
                whileTap={{ scale: 0.96 }}
                transition={SPRING_SPATIAL_FAST}
              >
                Exit setup
              </motion.button>
            ) : (
              <motion.button
                type="button"
                className="m3-btn primary"
                onClick={() => setStep(2)}
                whileTap={{ scale: 0.96 }}
                transition={SPRING_SPATIAL_FAST}
              >
                Continue
                <Icon name="arrow_forward" size={18} />
              </motion.button>
            )
          )}
          {step === 2 && (
            <motion.button
              type="button"
              className="m3-btn primary"
              disabled={!installDir.trim() || !outputDir.trim()}
              onClick={handleInstall}
              whileTap={{ scale: 0.96 }}
              transition={SPRING_SPATIAL_FAST}
            >
              <Icon name="install_desktop" size={18} filled />
              Install Video Saver
            </motion.button>
          )}
          {step === 3 && !installing && (
            err ? (
              <motion.button
                type="button"
                className="m3-btn glass sm"
                onClick={() => setStep(2)}
                whileTap={{ scale: 0.96 }}
                transition={SPRING_SPATIAL_FAST}
              >
                Back to options
              </motion.button>
            ) : (
              <motion.button
                type="button"
                className="m3-btn primary"
                onClick={handleOpenApp}
                whileTap={{ scale: 0.96 }}
                transition={SPRING_SPATIAL_FAST}
              >
                Open Video Saver
                <Icon name="arrow_forward" size={18} />
              </motion.button>
            )
          )}
        </div>
      </GlassSurface>
    </div>
  );
}

import { motion } from 'motion/react';
import { SEED_PRESETS } from '../theme/theme';
import type { AutoEstimate, DeviceStats, Settings, ThemeMode, TransparencyMode } from '../types';
import { GlassSurface } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { ExpressiveShape } from '../ui/Shape';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from '../ui/motion';

interface SettingsViewProps {
  settings: Settings;
  version: string;
  ffmpeg: boolean;
  ffprobe: boolean;
  device?: DeviceStats;
  estimate?: AutoEstimate;
  checkingUpdate: boolean;
  updateNote: string | null;
  onUpdateSettings: (patch: Partial<Settings>) => void;
  onBrowseFolder: () => void;
  onCheckUpdates: () => void;
}

const WORKER_CHOICES = [0, 1, 2, 3, 4, 5, 6, 7, 8];

export function SettingsView({
  settings,
  version,
  ffmpeg,
  ffprobe,
  device,
  estimate,
  checkingUpdate,
  updateNote,
  onUpdateSettings,
  onBrowseFolder,
  onCheckUpdates,
}: SettingsViewProps) {
  const cpuUsage = Math.round(device?.cpu.usagePercent ?? 0);
  const ramPct = Math.round(device?.memory.usedPercent ?? 0);
  const diskFree = device?.disk.freeGb != null ? `${device.disk.freeGb.toFixed(1)} GB` : '—';
  const powerLabel = device?.power.hasBattery
    ? `${device.power.pluggedIn ? 'Plugged in' : 'Battery'}${device.power.batteryPercent != null ? ` · ${device.power.batteryPercent}%` : ''}${device.power.watts != null ? ` (${device.power.watts.toFixed(1)} W)` : ''}`
    : 'AC power';

  return (
    <motion.div
      className="workspace"
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={SPRING_SPATIAL_DEFAULT}
    >
      <div className="view-header">
        <div>
          <h1 className="view-title">Settings</h1>
          <p className="view-subtitle">Customize how Video Saver looks and how fast it saves.</p>
        </div>
        <span className="status-chip" style={{ fontVariantNumeric: 'tabular-nums' }}>
          v{version}
        </span>
      </div>

      {/* Appearance */}
      <GlassSurface strength="regular" className="panel">
        <div>
          <h2 className="panel-title">Appearance</h2>
          <p className="panel-sub">Dynamic Material 3 colors with frosted glass surfaces.</p>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Color theme</div>
            <div className="panel-sub">Switch between dark and light mode.</div>
          </div>
          <div className="worker-row">
            {(['dark', 'light'] as ThemeMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={`morph-btn ${settings.theme === m ? 'active' : ''}`}
                onClick={() => onUpdateSettings({ theme: m })}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Icon name={m === 'dark' ? 'dark_mode' : 'light_mode'} size={17} filled />
                  {m === 'dark' ? 'Dark' : 'Light'}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Surface transparency</div>
            <div className="panel-sub">Reduce blur for solid tonal surfaces on lower-power devices.</div>
          </div>
          <div className="worker-row">
            {([
              { id: 'glass', label: 'Glass' },
              { id: 'reduced', label: 'Reduced' },
            ] as { id: TransparencyMode; label: string }[]).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`morph-btn ${settings.transparency === t.id ? 'active' : ''}`}
                onClick={() => onUpdateSettings({ transparency: t.id })}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row" style={{ flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Accent color</div>
            <div className="panel-sub">Tints glass surfaces, buttons, and highlights from one seed color.</div>
          </div>
          <div className="swatch-row">
            {SEED_PRESETS.map((preset) => {
              const selected = settings.seedColor?.toLowerCase() === preset.hex.toLowerCase();
              return (
                <motion.button
                  key={preset.id}
                  type="button"
                  className="swatch-btn"
                  title={preset.label}
                  aria-label={`${preset.label} accent`}
                  onClick={() => onUpdateSettings({ seedColor: preset.hex })}
                  whileTap={{ scale: 0.9 }}
                  transition={SPRING_SPATIAL_FAST}
                >
                  <ExpressiveShape
                    name={selected ? 'Flower' : 'Cookie9Sided'}
                    size={selected ? 44 : 38}
                    fill={preset.hex}
                  />
                  {selected && (
                    <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <Icon name="check" size={18} filled />
                    </span>
                  )}
                </motion.button>
              );
            })}
            <motion.button
              type="button"
              className={`morph-btn ${settings.seedColor === 'system' ? 'active' : ''}`}
              onClick={() => onUpdateSettings({ seedColor: 'system' })}
              whileTap={{ scale: 0.94 }}
              transition={SPRING_SPATIAL_FAST}
              style={{ height: 38, padding: '0 13px', fontSize: 12.5 }}
            >
              System
            </motion.button>
          </div>
        </div>
      </GlassSurface>

      {/* Power & Parallel Workers */}
      <GlassSurface strength="regular" className="panel">
        <div className="row-between">
          <div>
            <h2 className="panel-title">Power & parallel recording</h2>
            <p className="panel-sub">
              {estimate?.summary || 'Chooses how many hidden sections to record at once based on your PC right now.'}
            </p>
          </div>
          {estimate && (
            <span className="status-chip tertiary">
              Auto: {estimate.autoSections}×
            </span>
          )}
        </div>

        <div className="stat-grid">
          <div className="stat-tile">
            <span>CPU load</span>
            <strong>{device ? `${cpuUsage}% · ${device.cpu.logicalCores} threads` : '—'}</strong>
            <div className="mini-meter"><i style={{ width: `${Math.min(100, Math.max(4, cpuUsage))}%` }} /></div>
          </div>
          <div className="stat-tile">
            <span>Memory</span>
            <strong>{device ? `${device.memory.availableGb.toFixed(1)} / ${device.memory.totalGb.toFixed(0)} GB free` : '—'}</strong>
            <div className="mini-meter"><i style={{ width: `${Math.min(100, Math.max(4, ramPct))}%` }} /></div>
          </div>
          <div className="stat-tile">
            <span>Power & disk</span>
            <strong>{powerLabel}</strong>
            <span style={{ fontSize: 11 }}>{diskFree} free · {device?.thermals.cpuTempC != null ? `${Math.round(device.thermals.cpuTempC)}°C` : device?.gpu.name || 'Ready'}</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5 }}>Max parallel sections</div>
          <div className="worker-row">
            {WORKER_CHOICES.map((w) => (
              <motion.button
                key={w}
                type="button"
                className={`morph-btn ${settings.maxWorkers === w ? 'active' : ''}`}
                onClick={() => onUpdateSettings({ maxWorkers: w })}
                whileTap={{ scale: 0.93 }}
                transition={SPRING_SPATIAL_FAST}
              >
                {w === 0 ? 'Auto' : `${w}×`}
              </motion.button>
            ))}
          </div>
        </div>
      </GlassSurface>

      {/* Storage, Startup & Updates */}
      <GlassSurface strength="regular" className="panel">
        <h2 className="panel-title">Storage & app</h2>

        <div className="setting-row" style={{ flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 180px' }}>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Save folder</div>
            <div className="panel-sub">Where finished MP4 files are written.</div>
          </div>
          <div className="row-gap" style={{ flex: '2 1 280px' }}>
            <input
              type="text"
              className="tonal-input"
              value={settings.outputDir}
              readOnly
              aria-label="Save folder"
            />
            <button type="button" className="m3-btn tonal sm" onClick={onBrowseFolder}>
              <Icon name="folder_open" size={18} />
              Browse
            </button>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Start in tray at login</div>
            <div className="panel-sub">Keep the background helper ready when you sign in.</div>
          </div>
          <label className="m3-switch" aria-label="Start at login">
            <input
              type="checkbox"
              checked={settings.autoStart}
              onChange={(e) => onUpdateSettings({ autoStart: e.target.checked })}
            />
            <span className="m3-switch-track">
              <span className="m3-switch-thumb" />
            </span>
          </label>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Check for updates automatically</div>
            <div className="panel-sub">Look for newer releases on GitHub when the app opens.</div>
          </div>
          <label className="m3-switch" aria-label="Check for updates">
            <input
              type="checkbox"
              checked={settings.checkUpdates}
              onChange={(e) => onUpdateSettings({ checkUpdates: e.target.checked })}
            />
            <span className="m3-switch-track">
              <span className="m3-switch-thumb" />
            </span>
          </label>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Media tools</div>
            <div className="panel-sub">FFmpeg joins recorded sections into one clean MP4.</div>
          </div>
          <div className="row-gap">
            <span className={`status-chip ${ffmpeg ? 'ok' : 'warn'}`}>FFmpeg {ffmpeg ? 'ready' : 'missing'}</span>
            <span className={`status-chip ${ffprobe ? 'ok' : 'warn'}`}>FFprobe {ffprobe ? 'ready' : 'missing'}</span>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Software updates</div>
            <div className="panel-sub">{updateNote || `Video Saver v${version}`}</div>
          </div>
          <button
            type="button"
            className="m3-btn tonal sm"
            disabled={checkingUpdate}
            onClick={onCheckUpdates}
          >
            <Icon name="system_update" size={18} />
            {checkingUpdate ? 'Checking…' : 'Check for updates'}
          </button>
        </div>
      </GlassSurface>
    </motion.div>
  );
}

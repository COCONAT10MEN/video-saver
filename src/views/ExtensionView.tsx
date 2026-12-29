import { motion } from 'motion/react';
import type { ExtensionStatus } from '../types';
import { GlassSurface } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from '../ui/motion';

interface ExtensionViewProps {
  extension: ExtensionStatus | undefined;
  repairing: boolean;
  message: { text: string; err?: boolean } | null;
  onRepair: () => void;
  onRefresh: () => void;
}

export function ExtensionView({ extension, repairing, message, onRepair, onRefresh }: ExtensionViewProps) {
  const ready = Boolean(extension?.policyInstalled && extension?.upToDate);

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
          <h1 className="view-title">Chrome Extension</h1>
          <p className="view-subtitle">Keeps the companion extension installed and paired with this app.</p>
        </div>
        <span className={`status-chip ${ready ? 'ok' : 'warn'}`}>
          <Icon name={ready ? 'check_circle' : 'warning'} size={17} filled />
          {ready ? 'Installed & ready' : extension?.policyInstalled ? 'Needs repair' : 'Not installed'}
        </span>
      </div>

      <GlassSurface strength="regular" className="panel">
        <div className="row-between">
          <div>
            <h2 className="panel-title">Connection status</h2>
            <p className="panel-sub">Restart Chrome after repairing if the extension does not appear right away.</p>
          </div>
          <div className="row-gap">
            <motion.button
              type="button"
              className="m3-btn glass sm"
              onClick={onRefresh}
              whileTap={{ scale: 0.96 }}
              transition={SPRING_SPATIAL_FAST}
            >
              <Icon name="refresh" size={18} />
              Refresh
            </motion.button>
            <motion.button
              type="button"
              className="m3-btn primary sm"
              disabled={repairing}
              onClick={onRepair}
              whileTap={{ scale: 0.96 }}
              transition={SPRING_SPATIAL_FAST}
            >
              <Icon name={repairing ? 'hourglass_top' : 'build'} size={18} filled />
              {repairing ? 'Installing…' : extension?.policyInstalled ? 'Repair extension' : 'Install extension'}
            </motion.button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="setting-row">
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Google Chrome</div>
              <div className="panel-sub">Used to load the extension and record playback in the background.</div>
            </div>
            <span className={`status-chip ${extension?.chromeFound ? 'ok' : 'warn'}`}>
              {extension?.chromeFound ? 'Detected' : 'Not found'}
            </span>
          </div>

          <div className="setting-row">
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Browser policy</div>
              <div className="panel-sub">Local extension policy so Chrome installs Video Saver automatically.</div>
            </div>
            <span className={`status-chip ${extension?.policyInstalled ? 'ok' : 'warn'}`}>
              {extension?.policyInstalled ? 'Active' : 'Missing'}
            </span>
          </div>

          <div className="setting-row">
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Extension version</div>
              <div className="panel-sub" style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12 }}>
                {extension?.extensionId || 'cdpcomfdponhpnpdhmmkhlpnjjkkhomm'}
              </div>
            </div>
            <span className="status-chip" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {extension?.expectedVersion ? `v${extension.expectedVersion}` : 'v1.0.0'}
            </span>
          </div>
        </div>

        {message && (
          <div className={`tonal-toast ${message.err ? 'err' : ''}`}>{message.text}</div>
        )}
      </GlassSurface>

      <GlassSurface strength="thin" className="panel">
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 14,
              background: 'var(--md-sys-color-tertiary-container)',
              color: 'var(--md-sys-color-on-tertiary-container)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="info" size={22} filled />
          </div>
          <div>
            <h3 className="panel-title">Why Chrome says “Managed by your organization”</h3>
            <p className="panel-sub" style={{ lineHeight: 1.55, marginTop: 6 }}>
              Chrome blocks unsigned desktop installers from adding extensions silently unless a local extension policy is registered. Video Saver adds a single local policy pointing only to its own extension on your computer. It does not change your bookmarks, search engine, or browsing privacy, and uninstalling the app removes it completely.
            </p>
          </div>
        </div>
      </GlassSurface>
    </motion.div>
  );
}

import { AnimatePresence, motion } from 'motion/react';
import type { ActiveJob } from '../types';
import { GlassSurface } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { ExpressiveShape } from '../ui/Shape';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from '../ui/motion';

interface DownloadsViewProps {
  url: string;
  onUrlChange: (val: string) => void;
  onSubmit: (url?: string) => void;
  busy: boolean;
  toast: { text: string; err?: boolean } | null;
  activeJobs: ActiveJob[];
  onCancel: (jobId: string) => void;
  recommendedWorkers: number;
  outputDir: string;
  onOpenFolder: () => void;
}

export function DownloadsView({
  url,
  onUrlChange,
  onSubmit,
  busy,
  toast,
  activeJobs,
  onCancel,
  recommendedWorkers,
  outputDir,
  onOpenFolder,
}: DownloadsViewProps) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !busy && url.trim()) {
      onSubmit();
    }
  };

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
          <h1 className="view-title">Downloads</h1>
          <p className="view-subtitle">Paste a direct video or stream link, or start a capture from Chrome.</p>
        </div>
        <div className="row-gap">
          <span className="status-chip tertiary">
            <Icon name="bolt" size={16} filled />
            {recommendedWorkers}× ready
          </span>
          <button type="button" className="m3-btn glass sm" onClick={onOpenFolder} title={outputDir}>
            <Icon name="folder_open" size={18} />
            Folder
          </button>
        </div>
      </div>

      <GlassSurface strength="regular" interactive className="hero-search">
        <Icon name="link" size={22} />
        <input
          type="url"
          value={url}
          onChange={(e) => onUrlChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Paste a video URL (.mp4, .m3u8, .mpd) or press Ctrl+V anywhere…"
          aria-label="Video URL"
        />
        {url && (
          <button
            type="button"
            className="m3-btn glass sm icon-only"
            onClick={() => onUrlChange('')}
            aria-label="Clear URL"
          >
            <Icon name="close" size={18} />
          </button>
        )}
        <motion.button
          type="button"
          className="m3-btn primary"
          disabled={busy || !url.trim()}
          onClick={() => onSubmit()}
          whileTap={{ scale: 0.96 }}
          transition={SPRING_SPATIAL_FAST}
        >
          <Icon name={busy ? 'hourglass_top' : 'download'} size={19} filled />
          {busy ? 'Starting…' : 'Download'}
        </motion.button>
      </GlassSurface>

      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.text}
            className={`tonal-toast ${toast.err ? 'err' : ''}`}
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={SPRING_SPATIAL_FAST}
          >
            {toast.text}
          </motion.div>
        )}
      </AnimatePresence>

      {activeJobs.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="row-between" style={{ padding: '0 4px' }}>
            <h2 className="panel-title">Active ({activeJobs.length})</h2>
          </div>
          <AnimatePresence mode="popLayout">
            {activeJobs.map((job) => {
              const pct = Math.max(2, Math.min(100, Math.round((job.progress || 0) * 100)));
              return (
                <motion.div
                  key={job.jobId}
                  layout
                  initial={{ opacity: 0, y: 14, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={SPRING_SPATIAL_DEFAULT}
                >
                  <GlassSurface strength="regular" interactive className="job-card">
                    <div className="job-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            width: 40,
                            height: 40,
                            borderRadius: 14,
                            background: 'var(--md-sys-color-primary-container)',
                            color: 'var(--md-sys-color-on-primary-container)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          }}
                        >
                          <Icon
                            name={job._kind === 'record' ? 'radio_button_checked' : 'downloading'}
                            size={20}
                            filled
                          />
                        </div>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="job-title">{job.title}</div>
                          <div className="panel-sub" style={{ marginTop: 1 }}>
                            {job.phase || job.status}
                            {job.sections && job.sections > 1 ? ` · ${job.sections} sections` : ''}
                          </div>
                        </div>
                      </div>
                      <div className="row-gap" style={{ flexShrink: 0 }}>
                        <span
                          className="status-chip"
                          style={{ fontVariantNumeric: 'tabular-nums', height: 28, padding: '0 11px' }}
                        >
                          {pct}%
                        </span>
                        <motion.button
                          type="button"
                          className="m3-btn error sm"
                          onClick={() => onCancel(job.jobId)}
                          whileTap={{ scale: 0.94 }}
                          transition={SPRING_SPATIAL_FAST}
                        >
                          Cancel
                        </motion.button>
                      </div>
                    </div>
                    <div className="m3-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                      <i style={{ width: `${pct}%` }} />
                    </div>
                  </GlassSurface>
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>
      ) : (
        <GlassSurface strength="thin" className="idle-hero">
          <motion.div
            className="idle-shape-wrap"
            animate={{ rotate: 360 }}
            transition={{ duration: 48, repeat: Infinity, ease: 'linear' }}
          >
            <ExpressiveShape
              name="SoftBurst"
              size={112}
              fill="var(--md-sys-color-primary-container)"
            />
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <motion.div
                animate={{ rotate: -360 }}
                transition={{ duration: 48, repeat: Infinity, ease: 'linear' }}
                style={{ display: 'flex' }}
              >
                <Icon name="download" size={40} filled />
              </motion.div>
            </div>
          </motion.div>
          <h2>Ready to save</h2>
          <p>
            Paste a link above, drag a link into this window, or click the Video Saver icon in Chrome while a video is playing.
          </p>
        </GlassSurface>
      )}
    </motion.div>
  );
}

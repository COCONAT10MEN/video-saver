import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { fmtBytes, fmtDate, fmtDuration } from '../api';
import type { LibraryItem } from '../types';
import { GlassSurface } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { ExpressiveShape } from '../ui/Shape';
import { SPRING_SPATIAL_DEFAULT, SPRING_SPATIAL_FAST } from '../ui/motion';

interface LibraryViewProps {
  items: LibraryItem[];
  totalBytes: number;
  onPlay: (path: string) => void;
  onOpenFolder: (path?: string) => void;
  onRefresh: () => void;
}

export function LibraryView({ items, totalBytes, onPlay, onOpenFolder, onRefresh }: LibraryViewProps) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.title.toLowerCase().includes(q));
  }, [items, query]);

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
          <h1 className="view-title">Library</h1>
          <p className="view-subtitle">Saved videos in your download folder.</p>
        </div>
        <div className="row-gap">
          <span className="status-chip">
            {items.length} {items.length === 1 ? 'video' : 'videos'}
            {totalBytes > 0 ? ` · ${fmtBytes(totalBytes)}` : ''}
          </span>
          <button type="button" className="m3-btn glass sm icon-only" onClick={onRefresh} title="Refresh">
            <Icon name="refresh" size={18} />
          </button>
          <button type="button" className="m3-btn glass sm" onClick={() => onOpenFolder()}>
            <Icon name="folder_open" size={18} />
            Open folder
          </button>
        </div>
      </div>

      <GlassSurface strength="thin" className="hero-search" style={{ padding: '6px 10px 6px 18px' }}>
        <Icon name="search" size={20} />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search saved videos…"
          aria-label="Search library"
        />
        {query && (
          <button
            type="button"
            className="m3-btn glass sm icon-only"
            onClick={() => setQuery('')}
            aria-label="Clear search"
          >
            <Icon name="close" size={16} />
          </button>
        )}
      </GlassSurface>

      {filtered.length > 0 ? (
        <div className="lib-grid">
          {filtered.map((item, idx) => (
            <motion.div
              key={item.outputPath}
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...SPRING_SPATIAL_DEFAULT, delay: Math.min(idx * 0.03, 0.24) }}
            >
              <GlassSurface strength="regular" interactive className="lib-card">
                <div
                  className="lib-thumb"
                  role="button"
                  tabIndex={0}
                  onClick={() => onPlay(item.outputPath)}
                  onKeyDown={(e) => e.key === 'Enter' && onPlay(item.outputPath)}
                  style={{ cursor: 'pointer' }}
                >
                  <div
                    style={{
                      width: 50,
                      height: 50,
                      borderRadius: '50%',
                      background: 'rgba(0, 0, 0, 0.42)',
                      backdropFilter: 'blur(8px)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#fff',
                    }}
                  >
                    <Icon name="play_arrow" size={30} filled />
                  </div>
                  {item.duration ? <span className="dur-tag">{fmtDuration(item.duration)}</span> : null}
                </div>
                <div className="lib-info">
                  <div className="lib-title" title={item.title}>{item.title}</div>
                  <div className="lib-meta">
                    {[
                      fmtBytes(item.fileSize),
                      item.mode === 'direct' ? 'Direct' : 'Recorded',
                      fmtDate(item.createdAt),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <div className="lib-actions">
                  <motion.button
                    type="button"
                    className="m3-btn primary sm"
                    style={{ flex: 1 }}
                    onClick={() => onPlay(item.outputPath)}
                    whileTap={{ scale: 0.96 }}
                    transition={SPRING_SPATIAL_FAST}
                  >
                    <Icon name="play_arrow" size={18} filled />
                    Play
                  </motion.button>
                  <motion.button
                    type="button"
                    className="m3-btn tonal sm icon-only"
                    onClick={() => onOpenFolder(item.outputPath)}
                    title="Show in folder"
                    whileTap={{ scale: 0.94 }}
                    transition={SPRING_SPATIAL_FAST}
                  >
                    <Icon name="folder" size={18} />
                  </motion.button>
                </div>
              </GlassSurface>
            </motion.div>
          ))}
        </div>
      ) : (
        <GlassSurface strength="thin" className="idle-hero">
          <div className="idle-shape-wrap">
            <ExpressiveShape name="Cookie9Sided" size={102} fill="var(--md-sys-color-secondary-container)" />
            <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--md-sys-color-on-secondary-container)' }}>
              <Icon name="video_library" size={38} filled />
            </div>
          </div>
          <h2>{query ? 'No matches' : 'No saved videos yet'}</h2>
          <p>{query ? `Nothing in your library matches "${query}".` : 'Finished downloads and recordings show up here automatically.'}</p>
        </GlassSurface>
      )}
    </motion.div>
  );
}

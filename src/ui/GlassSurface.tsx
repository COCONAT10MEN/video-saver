import React, { useCallback } from 'react';

interface GlassSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  strength?: 'thin' | 'regular' | 'thick';
  interactive?: boolean;
  children: React.ReactNode;
}

export function GlassSurface({
  strength = 'regular',
  interactive = false,
  className = '',
  onPointerMove,
  children,
  ...rest
}: GlassSurfaceProps) {
  const handleMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (interactive) {
        const r = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
        e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
      }
      onPointerMove?.(e);
    },
    [interactive, onPointerMove],
  );

  return (
    <div
      className={`glass-surface glass-${strength} ${interactive ? 'interactive' : ''} ${className}`}
      onPointerMove={handleMove}
      {...rest}
    >
      {children}
    </div>
  );
}

import {
  argbFromHex,
  hexFromArgb,
  Hct,
  SchemeTonalSpot,
} from '@material/material-color-utilities';
import type { ThemeMode, TransparencyMode } from '../types';

export interface SeedPreset {
  id: string;
  label: string;
  hex: string;
}

export const SEED_PRESETS: SeedPreset[] = [
  { id: 'teal', label: 'Teal', hex: '#00687A' },
  { id: 'cobalt', label: 'Cobalt', hex: '#1D5FD1' },
  { id: 'violet', label: 'Violet', hex: '#6D49C8' },
  { id: 'coral', label: 'Coral', hex: '#C84B31' },
  { id: 'sage', label: 'Sage', hex: '#2D6E4E' },
  { id: 'amber', label: 'Amber', hex: '#9A5B00' },
];

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return [0, 104, 122];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function applyExpressiveTheme(
  seedInput: string,
  mode: ThemeMode,
  transparency: TransparencyMode,
  osAccent?: string | null,
) {
  const resolvedSeed =
    seedInput === 'system'
      ? osAccent && /^#[0-9a-f]{6}$/i.test(osAccent)
        ? osAccent
        : '#00687A'
      : /^#[0-9a-f]{6}$/i.test(seedInput)
        ? seedInput
        : '#00687A';

  const isDark = mode === 'dark';
  const hct = Hct.fromInt(argbFromHex(resolvedSeed));
  const scheme = new SchemeTonalSpot(hct, isDark, 0.0);

  const roles: Record<string, string> = {
    primary: hexFromArgb(scheme.primary),
    'on-primary': hexFromArgb(scheme.onPrimary),
    'primary-container': hexFromArgb(scheme.primaryContainer),
    'on-primary-container': hexFromArgb(scheme.onPrimaryContainer),
    secondary: hexFromArgb(scheme.secondary),
    'on-secondary': hexFromArgb(scheme.onSecondary),
    'secondary-container': hexFromArgb(scheme.secondaryContainer),
    'on-secondary-container': hexFromArgb(scheme.onSecondaryContainer),
    tertiary: hexFromArgb(scheme.tertiary),
    'on-tertiary': hexFromArgb(scheme.onTertiary),
    'tertiary-container': hexFromArgb(scheme.tertiaryContainer),
    'on-tertiary-container': hexFromArgb(scheme.onTertiaryContainer),
    error: hexFromArgb(scheme.error),
    'on-error': hexFromArgb(scheme.onError),
    'error-container': hexFromArgb(scheme.errorContainer),
    'on-error-container': hexFromArgb(scheme.onErrorContainer),
    surface: isDark ? '#0B1214' : hexFromArgb(scheme.surface),
    'surface-dim': hexFromArgb(scheme.surfaceDim),
    'surface-bright': hexFromArgb(scheme.surfaceBright),
    'surface-container-lowest': hexFromArgb(scheme.surfaceContainerLowest),
    'surface-container-low': hexFromArgb(scheme.surfaceContainerLow),
    'surface-container': hexFromArgb(scheme.surfaceContainer),
    'surface-container-high': hexFromArgb(scheme.surfaceContainerHigh),
    'surface-container-highest': hexFromArgb(scheme.surfaceContainerHighest),
    'on-surface': hexFromArgb(scheme.onSurface),
    'on-surface-variant': hexFromArgb(scheme.onSurfaceVariant),
    outline: hexFromArgb(scheme.outline),
    'outline-variant': hexFromArgb(scheme.outlineVariant),
    'inverse-surface': hexFromArgb(scheme.inverseSurface),
    'inverse-on-surface': hexFromArgb(scheme.inverseOnSurface),
  };

  const root = document.documentElement;
  for (const [k, v] of Object.entries(roles)) {
    root.style.setProperty(`--md-sys-color-${k}`, v);
  }

  // Atmospheric backdrop blobs tinted by the seed's tonal palette
  root.style.setProperty('--blob-1', rgba(roles.primary, isDark ? 0.34 : 0.22));
  root.style.setProperty('--blob-2', rgba(roles.tertiary, isDark ? 0.28 : 0.18));
  root.style.setProperty('--blob-3', rgba(roles.secondary, isDark ? 0.24 : 0.16));

  // Glass Expressive material tokens (matched to penwork docs/DESIGN-GLASS.md)
  const scHigh = roles['surface-container-high'];
  const surf = roles['surface'];
  if (isDark) {
    root.style.setProperty(
      '--glass-thin-fill',
      `linear-gradient(150deg, ${rgba(scHigh, 0.56)}, ${rgba(surf, 0.66)})`,
    );
    root.style.setProperty(
      '--glass-regular-fill',
      `linear-gradient(150deg, ${rgba(scHigh, 0.66)}, ${rgba(surf, 0.78)})`,
    );
    root.style.setProperty(
      '--glass-thick-fill',
      `linear-gradient(150deg, ${rgba(scHigh, 0.86)}, ${rgba(surf, 0.92)})`,
    );
    root.style.setProperty('--glass-rim', 'rgba(255, 255, 255, 0.16)');
    root.style.setProperty('--glass-rim-top', 'inset 0 1px 0 rgba(255, 255, 255, 0.26)');
    root.style.setProperty(
      '--glass-sheen',
      'linear-gradient(180deg, rgba(255, 255, 255, 0.08), rgba(255, 255, 255, 0) 48%)',
    );
    root.style.setProperty('--glass-shadow', '0 18px 44px -16px rgba(0, 0, 0, 0.62)');
    root.style.setProperty('--glass-light', rgba(roles.primary, 0.18));
  } else {
    root.style.setProperty(
      '--glass-thin-fill',
      `linear-gradient(150deg, rgba(255, 255, 255, 0.68), ${rgba(scHigh, 0.72)})`,
    );
    root.style.setProperty(
      '--glass-regular-fill',
      `linear-gradient(150deg, rgba(255, 255, 255, 0.78), ${rgba(scHigh, 0.82)})`,
    );
    root.style.setProperty(
      '--glass-thick-fill',
      `linear-gradient(150deg, rgba(255, 255, 255, 0.90), ${rgba(scHigh, 0.94)})`,
    );
    root.style.setProperty('--glass-rim', 'rgba(255, 255, 255, 0.82)');
    root.style.setProperty('--glass-rim-top', 'inset 0 1px 0 rgba(255, 255, 255, 0.95)');
    root.style.setProperty(
      '--glass-sheen',
      'linear-gradient(180deg, rgba(255, 255, 255, 0.45), rgba(255, 255, 255, 0) 50%)',
    );
    root.style.setProperty('--glass-shadow', '0 16px 36px -18px rgba(16, 40, 48, 0.24)');
    root.style.setProperty('--glass-light', rgba(roles.primary, 0.12));
  }

  root.dataset.theme = mode;
  root.dataset.transparency = transparency;
}

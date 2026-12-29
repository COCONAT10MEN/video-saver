export const ENGINE_BASE = 'http://127.0.0.1:8782';

export async function api<T = Record<string, unknown>>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(`${ENGINE_BASE}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  return (await res.json()) as T;
}

export async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    const mod = await import('@tauri-apps/api/core');
    return await mod.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

export async function pickFolderDialog(title = 'Choose Save Folder'): Promise<string | null> {
  try {
    const mod = await import('@tauri-apps/plugin-dialog');
    const chosen = await mod.open({ directory: true, multiple: false, title });
    return typeof chosen === 'string' ? chosen : null;
  } catch {
    return null;
  }
}

export function fmtBytes(b?: number | null): string {
  if (!b || b <= 0) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function fmtDuration(s?: number | null): string {
  if (!s || s <= 0) return '';
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

export function fmtDate(ts?: number): string {
  if (!ts) return '';
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

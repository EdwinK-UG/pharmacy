/** The release manifest published next to the installer (scripts/publish-installer.mjs). */
export interface ReleaseManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
  builtAt: string;
  commit: string;
}

/**
 * Accepts only a well-formed manifest (it comes from another host, so every field is checked before
 * it is shown). Returns null for anything else.
 */
export function parseManifest(input: unknown): ReleaseManifest | null {
  if (typeof input !== 'object' || input === null) return null;
  const m = input as Record<string, unknown>;
  const version = m['version'];
  const file = m['file'];
  const sha256 = m['sha256'];
  const size = m['size'];
  const builtAt = m['builtAt'];
  const commit = m['commit'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  if (typeof file !== 'string' || !/^[\w.-]{1,80}$/.test(file)) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) return null;
  if (typeof builtAt !== 'string' || Number.isNaN(Date.parse(builtAt))) return null;
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(commit)) return null;
  return { version, file, sha256, size, builtAt, commit };
}

/**
 * What the Download page does when the manifest could not be read. Only a DEFINITE failure (the
 * server answered with an error, the file is not a valid manifest, or the network refused) hides the
 * Download button, because then the installer is very likely not there. A timeout proves nothing:
 * on slow mobile data a small JSON can take longer than the wait while the installer is fine, so the
 * button stays and only a gentle note is shown.
 */
export function manifestFailureAction(error: unknown): 'hide-button' | 'note-only' {
  const name = error instanceof Error ? error.name : '';
  return name === 'AbortError' || name === 'TimeoutError' ? 'note-only' : 'hide-button';
}

/** "58.3 MB": plain, one decimal, megabytes (installers are tens of MB). */
export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "2 December 2026" (UTC date, English, no time zone surprises). */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  return `${String(d.getUTCDate())} ${months[d.getUTCMonth()] ?? ''} ${String(d.getUTCFullYear())}`;
}

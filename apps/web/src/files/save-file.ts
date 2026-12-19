import { getTauriInvoke } from '../db/client.js';
import { isTauriRuntime } from '../pwa.js';

/**
 * Saves a file the app produced (a report, a backup, a data export, a capture bundle).
 *
 *  - In the desktop app the Rust shell writes it to `Downloads\DawaTill\` with no dialog and tells
 *    us the full path, so the screen can say exactly where it went. (A `blob:` link clicked inside
 *    WebView2 opens the browser's own download bubble or a "Save as" box, which differs between
 *    WebView2 versions and cannot be tested; final review B, MUST 2.)
 *  - In a browser it is the usual download.
 *  - If the shell cannot write the file (no Downloads folder, disk full) the browser download is
 *    tried so the owner still gets the file, and the failure is reported only if both fail.
 */
export interface SavedFile {
  fileName: string;
  /** The full path on this computer (desktop app only). */
  savedTo: string | null;
  /** Desktop only: why the app's own save failed and the browser download was used instead. */
  fallbackReason?: string;
}

type RawInvoke = (
  cmd: string,
  args: unknown,
  options?: { headers?: Record<string, string> },
) => Promise<unknown>;

export interface SaveEnv {
  invoke: RawInvoke | null;
  isDesktop: boolean;
  download: (fileName: string, bytes: Uint8Array, mime: string) => void;
}

/** The browser way: an anchor with a `blob:` URL. */
export function browserDownload(fileName: string, bytes: Uint8Array, mime: string): void {
  const blob = new Blob([bytes as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function fileSha256(bytes: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function defaultEnv(): SaveEnv {
  return {
    invoke: getTauriInvoke() as unknown as RawInvoke | null,
    isDesktop: isTauriRuntime(),
    download: browserDownload,
  };
}

/** What the desktop app saves (the same list as the shell's `SAVED_EXTENSIONS`, savefile.rs). */
export const SAVED_EXTENSIONS = [
  'pdf',
  'csv',
  'xlsx',
  'xls',
  'json',
  'dawabak',
  'txt',
  'png',
  'jpg',
];

export function isSavedKind(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 && SAVED_EXTENSIONS.includes(fileName.slice(dot + 1).toLowerCase());
}

export async function saveFile(
  fileName: string,
  data: Uint8Array | string,
  mime: string,
  env: SaveEnv = defaultEnv(),
): Promise<SavedFile> {
  // The desktop app never writes any other kind of file, by its own save or the fallback below.
  if (env.isDesktop && !isSavedKind(fileName)) {
    throw new Error('DawaTill does not save this kind of file');
  }
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let fallbackReason: string | undefined;
  if (env.isDesktop && env.invoke) {
    try {
      const path = await env.invoke('save_download', bytes, {
        headers: { 'x-file-name': encodeURIComponent(fileName) },
      });
      if (typeof path === 'string' && path !== '') return { fileName, savedTo: path };
    } catch (err) {
      // fall through to the browser download below, but keep the reason for the screen
      fallbackReason = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
    }
  }
  env.download(fileName, bytes, mime);
  return fallbackReason === undefined
    ? { fileName, savedTo: null }
    : { fileName, savedTo: null, fallbackReason };
}

/** "saved to C:\Users\..." for the screen, or just the file name when the browser handled it. */
export function describeSaved(saved: SavedFile): string {
  if (saved.savedTo) return `${saved.fileName} (saved to ${saved.savedTo})`;
  if (saved.fallbackReason !== undefined) {
    const why = saved.fallbackReason === '' ? '' : `: ${saved.fallbackReason}`;
    return `${saved.fileName} (could not save it to this computer${why}; it was downloaded by the browser instead)`;
  }
  return saved.fileName;
}

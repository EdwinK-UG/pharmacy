import type { UpdateApi, UpdateCheck } from './api.js';
import { updateErrorText } from './api.js';

/**
 * "Update now": the backup comes FIRST and the update only starts if the backup worked. If the
 * backup fails for any reason, nothing is downloaded or installed and the owner is told why.
 */
export type UpdateNowResult =
  | { ok: true }
  | { ok: false; stage: 'backup' | 'install'; message: string };

export interface UpdateNowDeps {
  /** True when the backup passphrase is set up (a backup cannot be made without it). */
  hasBackupKeys(): boolean;
  /** Makes an encrypted backup file; rejects when it fails. */
  backup(): Promise<unknown>;
  api: Pick<UpdateApi, 'install'>;
}

export async function updateNow(deps: UpdateNowDeps): Promise<UpdateNowResult> {
  if (!deps.hasBackupKeys()) {
    return {
      ok: false,
      stage: 'backup',
      message:
        'Set up your backup first (More, then Backups). The app makes a backup before every update, so nothing is lost.',
    };
  }
  try {
    await deps.backup();
  } catch (err) {
    return {
      ok: false,
      stage: 'backup',
      message: `The backup before the update did not work, so the update was NOT started. ${updateErrorText(err)}`,
    };
  }
  try {
    await deps.api.install();
  } catch (err) {
    return { ok: false, stage: 'install', message: updateErrorText(err) };
  }
  return { ok: true };
}

/** Release notes from the feed, trimmed and capped so a huge note cannot flood the screen. */
export function tidyNotes(notes: string | null | undefined): string {
  const text = (notes ?? '').replace(/\r\n/g, '\n').trim();
  return text.length > 1500 ? `${text.slice(0, 1500).trimEnd()}...` : text;
}

/** "12.3 MB of 45.6 MB" style text; plain "Downloading..." until the size is known. */
export function progressText(downloaded: number, total: number | null): string {
  const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (total && total > 0) {
    const pct = Math.min(100, Math.floor((downloaded / total) * 100));
    return `Downloading: ${mb(downloaded)} of ${mb(total)} (${String(pct)}%)`;
  }
  return downloaded > 0 ? `Downloading: ${mb(downloaded)}` : 'Downloading...';
}

export type CheckSummary = Pick<UpdateCheck, 'available' | 'version'>;

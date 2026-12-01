import type { BackupKeyset, DriveState } from '@dawa/backup';
import { EMPTY_DRIVE_STATE } from '@dawa/backup';

/**
 * Device-local backup secrets (ADR-011 §2). They are kept in this browser or app profile only,
 * exactly like the licence device key: never in the ledger, never in a backup, never uploaded.
 *
 *  - the backup KEYSET (data key + the two wrapped copies): lets this PC make backups without
 *    asking for the passphrase each time;
 *  - the Google link (OAuth client and refresh token): lets scheduled uploads run unattended;
 *  - the Drive upload state (what is already in Drive).
 *
 * Whoever can read this profile can already read the database itself, so nothing here widens
 * exposure; Windows disk encryption (BitLocker) is recommended in the runbook. If storage is
 * blocked the values live in memory for this session only.
 */
const KEYSET = 'dawa.backup.keyset.v1';
const DRIVE_LINK = 'dawa.backup.drive.link.v1';
const DRIVE_STATE = 'dawa.backup.drive.state.v1';

const memory = new Map<string, string>();

function read(key: string): string | null {
  const mem = memory.get(key);
  if (mem !== undefined) return mem;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  if (value === null) memory.delete(key);
  else memory.set(key, value);
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // blocked storage: the in-memory copy still applies
  }
}

function readJson<T>(key: string): T | null {
  const raw = read(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function loadKeyset(): BackupKeyset | null {
  const k = readJson<BackupKeyset>(KEYSET);
  return k && /^[0-9a-f]{64}$/.test(k.dataKeyHex ?? '') ? k : null;
}
export function saveKeyset(keyset: BackupKeyset): void {
  write(KEYSET, JSON.stringify(keyset));
}
export function clearKeyset(): void {
  write(KEYSET, null);
}

export interface DriveLink {
  clientId: string;
  /** Desktop-type OAuth clients have a non-confidential "secret"; empty when the client has none. */
  clientSecret: string;
  refreshToken: string;
  connectedAt: string;
}

export function loadDriveLink(): DriveLink | null {
  const l = readJson<DriveLink>(DRIVE_LINK);
  return l?.refreshToken ? l : null;
}
export function saveDriveLink(link: DriveLink): void {
  write(DRIVE_LINK, JSON.stringify(link));
}
export function clearDriveLink(): void {
  write(DRIVE_LINK, null);
  write(DRIVE_STATE, null);
}

export function loadDriveState(): DriveState {
  return { ...EMPTY_DRIVE_STATE, ...(readJson<Partial<DriveState>>(DRIVE_STATE) ?? {}) };
}
export function saveDriveState(state: DriveState): void {
  write(DRIVE_STATE, JSON.stringify(state));
}

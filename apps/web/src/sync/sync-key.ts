/**
 * The pharmacy's sync key and the "add a device" link (ADR-025 §6).
 *
 * The sync key is 32 random bytes made by the first device. Every device of the pharmacy holds it;
 * the cloud never does (zero knowledge, ADR-025). It travels to a new device only inside the QR code
 * the PC shows, in the URL FRAGMENT (`#k=`), which a browser never sends to any server. On the new
 * device it is moved into this device's storage and removed from the visible address at once.
 *
 * Storage: this device's own storage, like the device key (licence/device.ts): never in the ledger,
 * never in a backup, never synced.
 */

export const JOIN_PARAM = 'join';
const STORE_KEY = 'dawa.sync.v1';
const PENDING_KEY = 'dawa.sync.joining.v1';

export interface SyncSecret {
  /** base64url of the 32-byte key. */
  key: string;
  /** The licence this key belongs to (a device of another pharmacy must not use it). */
  licenceId: string;
}

export interface JoinRequest extends SyncSecret {
  /** The device that showed the QR code (shown to the person, for reassurance). */
  fromDevice: string;
  /** The pharmacy's trading name, as the PC showed it (display only; the licence decides). */
  pharmacy: string;
  /**
   * A one-day pairing token the PC registered with the cloud (ADR-026): the cloud hands this
   * device its licence only with it. In the fragment, like the key. Missing when the PC was offline.
   */
  pairing?: string;
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: string): Uint8Array {
  const b = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i += 1) out[i] = b.charCodeAt(i);
  return out;
}

export function isValidKey(key: string): boolean {
  try {
    return /^[A-Za-z0-9_-]{43}$/.test(key) && fromB64url(key).length === 32;
  } catch {
    return false;
  }
}

export function newSyncKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

function read<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): boolean {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** This device's sync secret, if it has one and it belongs to `licenceId` (when given). */
export function loadSyncSecret(licenceId?: string): SyncSecret | null {
  const s = read<SyncSecret>(STORE_KEY);
  if (!s || !isValidKey(s.key) || !s.licenceId) return null;
  if (licenceId && s.licenceId !== licenceId) return null;
  return s;
}

const secretListeners = new Set<() => void>();

/** Called when this device gets (or changes) its sync key. */
export function onSyncSecretChanged(listener: () => void): () => void {
  secretListeners.add(listener);
  return () => secretListeners.delete(listener);
}

export function saveSyncSecret(secret: SyncSecret): boolean {
  if (!isValidKey(secret.key)) throw new Error('Not a sync key');
  const ok = write(STORE_KEY, secret);
  if (ok) for (const l of secretListeners) l();
  return ok;
}

/** The sync secret for this licence: the stored one, or a new one made now (the first device). */
export function ensureSyncSecret(licenceId: string): SyncSecret {
  const existing = loadSyncSecret();
  if (existing && existing.licenceId === licenceId) return existing;
  if (existing && existing.licenceId !== licenceId) {
    throw new Error(
      'This device holds the sync key of another licence. Ask support before adding devices.',
    );
  }
  const fresh: SyncSecret = { key: newSyncKey(), licenceId };
  if (!saveSyncSecret(fresh)) {
    throw new Error('This browser does not let the app keep data, so it cannot add devices.');
  }
  return fresh;
}

/** The address the QR code carries. The key is in the fragment only. */
export function joinUrl(base: string, req: JoinRequest): string {
  const q = new URLSearchParams({
    [JOIN_PARAM]: req.licenceId,
    from: req.fromDevice,
    name: req.pharmacy,
  });
  const frag = new URLSearchParams({ k: req.key });
  if (req.pairing) frag.set('p', req.pairing);
  return `${base.replace(/\/+$/, '')}/?${q.toString()}#${frag.toString()}`;
}

const PAIRING_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Reads a join link (the page's own search and hash). Null when it is not one or is damaged. */
export function parseJoin(search: string, hash: string): JoinRequest | null {
  const q = new URLSearchParams(search);
  const licenceId = q.get(JOIN_PARAM);
  if (!licenceId) return null;
  const frag = new URLSearchParams(hash.replace(/^#/, ''));
  const key = frag.get('k') ?? '';
  if (!isValidKey(key)) return null;
  const pairing = frag.get('p') ?? '';
  return {
    licenceId,
    key,
    fromDevice: q.get('from') ?? '',
    pharmacy: (q.get('name') ?? '').slice(0, 120),
    ...(PAIRING_RE.test(pairing) ? { pairing } : {}),
  };
}

const PAIRING_KEY = 'dawa.sync.pairing';
/** A pairing token is good for a day at the cloud; it is reused a little less long. */
const PAIRING_REUSE_MS = 23 * 3600_000;

/**
 * The PC keeps the last pairing token it made: after the vendor re-issues the licence for the new
 * device, the cloud refuses the PC's older copy, and this token lets the PC fetch the new one.
 */
export function rememberPairing(licenceId: string, token: string, atMs: number): void {
  write(PAIRING_KEY, { licenceId, token, atMs });
}

export function recentPairing(licenceId: string, nowMs: number): string | null {
  const p = read<{ licenceId: string; token: string; atMs: number }>(PAIRING_KEY);
  if (!p || p.licenceId !== licenceId || !PAIRING_RE.test(p.token)) return null;
  return nowMs - p.atMs < PAIRING_REUSE_MS ? p.token : null;
}

/** A join that was started on this device and is not finished (no licence yet, or not caught up). */
export function pendingJoin(): JoinRequest | null {
  const j = read<JoinRequest>(PENDING_KEY);
  return j && isValidKey(j.key) ? j : null;
}

export function setPendingJoin(j: JoinRequest | null): void {
  write(PENDING_KEY, j);
}

/**
 * Start-up: if the page was opened from a join QR code, keep the key on this device and take it out
 * of the address bar and history at once. Returns the join, or the one already pending.
 */
export function consumeJoinLink(
  loc: Pick<Location, 'search' | 'hash' | 'pathname'>,
  history: Pick<History, 'replaceState'>,
): JoinRequest | null {
  const j = parseJoin(loc.search, loc.hash);
  if (j) {
    history.replaceState(null, '', loc.pathname || '/');
    const mine = loadSyncSecret();
    // A device already holding another pharmacy's key is not silently switched over.
    if (!mine || mine.licenceId === j.licenceId) {
      setPendingJoin(j);
      return j;
    }
  }
  return pendingJoin();
}

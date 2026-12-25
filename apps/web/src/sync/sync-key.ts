/**
 * The pharmacy's sync key and the "add a device" link (ADR-025 §6).
 *
 * The sync key is 32 random bytes made by the first device. Every device of the pharmacy holds it;
 * the cloud never does (zero knowledge, ADR-025). It travels to a new device only inside the QR code
 * the PC shows, in the URL FRAGMENT (`#k=`), which a browser never sends to any server. On the new
 * device it is moved into this device's storage and removed from the visible address at once.
 *
 * Storage: this device's own storage, like the device key (licence/device.ts): never in the ledger,
 * never in a backup, never synced. In the desktop app that is the computer's credential store
 * (sync/device-secrets.ts).
 */

import type { PharmacyHistoryReset } from '@dawa/licensing';
import { isAndroidShell } from '../android-shell.js';
import { getSecret, setSecret, removeSecret, type SecretName } from './device-secrets.js';

export const JOIN_PARAM = 'join';
const STORE_KEY = 'dawa.sync.v1' satisfies SecretName;
const PENDING_KEY = 'dawa.sync.joining.v1';

export interface SyncSecret {
  /** base64url of the 32-byte key. */
  key: string;
  /** The licence this key belongs to (a device of another pharmacy must not use it). */
  licenceId: string;
  /** Key ids this device moved away from after a key change (ADR-026, key handoff). */
  retired?: string[];
  historyReset?: PharmacyHistoryReset;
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
  /**
   * The removals the current key's handoff carried, as the showing device knew them
   * (`deviceId|pubKey`): this device owes no key change for those (#131 review S4). It still
   * counts only those it verifies itself.
   */
  removed?: string[];
}

export function toB64url(bytes: Uint8Array): string {
  return b64url(bytes);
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

function read<T>(key: string, strict = false): T | null {
  try {
    const raw =
      isAndroidShell() && (key === PENDING_KEY || key === ERASE_JOIN_KEY)
        ? getSecret(key)
        : window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

function write(key: string, value: unknown): boolean {
  try {
    if (isAndroidShell() && (key === PENDING_KEY || key === ERASE_JOIN_KEY)) {
      if (value === null) removeSecret(key);
      else setSecret(key, JSON.stringify(value));
      return true;
    }
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** This device's sync secret, if it has one and it belongs to `licenceId` (when given). */
export function loadSyncSecret(licenceId?: string, strict = false): SyncSecret | null {
  let s: SyncSecret | null;
  try {
    const raw = getSecret(STORE_KEY);
    s = raw ? (JSON.parse(raw) as SyncSecret) : null;
  } catch (err) {
    if (strict) throw err;
    s = null;
  }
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

/** Restarts sync on this device (it picks up a licence this device re-signed, test builds). */
export function restartSync(): void {
  for (const l of secretListeners) l();
}

export function saveSyncSecret(secret: SyncSecret): boolean {
  if (!isValidKey(secret.key)) throw new Error('Not a sync key');
  let ok = true;
  try {
    setSecret(STORE_KEY, JSON.stringify(secret));
  } catch {
    ok = false;
  }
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

/**
 * The address the QR code carries. Everything but the bare `?join` flag is in the fragment, which
 * browsers never send to a server: the key, the pairing token, and also the licence id, the showing
 * device and the trading name (none secret, but none for the app host's logs either, #88).
 */
export function joinUrl(base: string, req: JoinRequest): string {
  const frag = new URLSearchParams({
    l: req.licenceId,
    f: req.fromDevice,
    n: req.pharmacy,
    k: req.key,
  });
  if (req.historyReset) frag.set('h', JSON.stringify(req.historyReset));
  if (req.pairing) frag.set('p', req.pairing);
  if (req.removed && req.removed.length > 0) {
    // Space-separated: a device id may hold any printable character but a space.
    frag.set(
      'r',
      req.removed
        .filter((x) => REMOVED_RE.test(x))
        .slice(0, MAX_JOIN_REMOVALS)
        .join(' '),
    );
  }
  return `${base.replace(/\/+$/, '')}/?${JOIN_PARAM}#${frag.toString()}`;
}

const PAIRING_RE = /^[A-Za-z0-9_-]{16,64}$/;
/**
 * A removed device as a pairing code carries it: `deviceId|pubKey`, the device id in the full
 * alphabet the relay takes (`DEVICE_ID_RE`: any printable character but a space, `|` included:
 * the key at the end anchors it).
 */
const REMOVED_RE = /^[\x21-\x7e]{1,100}\|[0-9a-f]{64}$/;
/** At most this many in a code (the same bound as the transport's). */
const MAX_JOIN_REMOVALS = 16;

/** Reads a join link (the page's own search and hash). Null when it is not one or is damaged. */
export function parseJoin(search: string, hash: string): JoinRequest | null {
  const q = new URLSearchParams(search);
  if (!q.has(JOIN_PARAM)) return null;
  const frag = new URLSearchParams(hash.replace(/^#/, ''));
  // The licence and names are in the fragment; a link made by an earlier version had them in the
  // query.
  const licenceId = frag.get('l') ?? q.get(JOIN_PARAM) ?? '';
  if (!licenceId) return null;
  const key = frag.get('k') ?? '';
  if (!isValidKey(key)) return null;
  const pairing = frag.get('p') ?? '';
  const historyRaw = frag.get('h');
  let historyReset: PharmacyHistoryReset | undefined;
  if (historyRaw && historyRaw.length <= 600) {
    try {
      // Transport verifies the signature against the installed licence before using it.
      historyReset = JSON.parse(historyRaw) as PharmacyHistoryReset;
    } catch {
      return null;
    }
  }
  const removed = (frag.get('r') ?? '')
    .split(' ')
    .filter((x) => REMOVED_RE.test(x))
    .slice(0, MAX_JOIN_REMOVALS);
  return {
    licenceId,
    key,
    fromDevice: frag.get('f') ?? q.get('from') ?? '',
    pharmacy: (frag.get('n') ?? q.get('name') ?? '').slice(0, 120),
    ...(historyReset ? { historyReset } : {}),
    ...(PAIRING_RE.test(pairing) ? { pairing } : {}),
    ...(removed.length > 0 ? { removed } : {}),
  };
}

/**
 * A join link that arrived without a usable fragment (the key, licence and pairing code): `?join`
 * is there but the rest was lost or damaged on the way (some QR readers and browsers drop or cut the
 * `#...` part when they hand a link over). Such a page must not start as a device of its own (a
 * TEST build would sign itself a licence and offer owner setup): it says the link is incomplete.
 */
export function joinLinkIncomplete(search: string, hash: string): boolean {
  return new URLSearchParams(search).has(JOIN_PARAM) && parseJoin(search, hash) === null;
}

/** A pasted join link (the whole address as the PC shows it). Null when it is not a usable one. */
export function parsePastedJoin(text: string): JoinRequest | null {
  try {
    const u = new URL(text.trim());
    return parseJoin(u.search, u.hash);
  } catch {
    return null;
  }
}

const REFUSAL_KEY = 'dawa.sync.joinRefused';
const ERASE_JOIN_KEY = 'dawa.sync.eraseAndJoin';

export interface JoinRefusal {
  message: string;
  /**
   * This device holds only set-up data (the built-in catalogue, its licence and agreement): it
   * may be erased and then join, with the same code. Never offered when it holds real data.
   */
  canErase: boolean;
  /** The join that was refused, kept only while erasing is on offer. */
  join?: JoinRequest;
}

/** Why a join link was refused on this device (shown until dismissed). */
export function joinRefusal(): JoinRefusal | null {
  return read<JoinRefusal>(REFUSAL_KEY);
}

export function clearJoinRefusal(): void {
  write(REFUSAL_KEY, null);
}

/** Op types a device that is about to join may already hold: its licence and agreement. */
export const JOIN_ALLOWED_OP_TYPES: ReadonlySet<string> = new Set([
  'licence.installed',
  'eula.accepted',
]);

/** Who writes the built-in base catalogue at first start (`seedBaseCatalogue`). */
export const SEED_ACTOR = 'usr-system-seed';

/**
 * Only a fresh device joins (ADR-025 §6, #88): one that already holds its own data would push all
 * of it (its users, products, sales, or its own copy of the catalogue) into the pharmacy, and a link
 * for another pharmacy than the one this device is licensed to is not followed. Returns the refusal
 * (and drops the pending join), or null when the join may go on.
 */
export function vetPendingJoin(state: {
  /** The licence id installed on this device, if any. */
  installedLicenceId: string | null;
  /** This device's OWN ops (type and actor); other devices' ops are what joining brings. */
  ownOps: ReadonlyArray<{ type: string; actor: string }>;
  /** Erasing is possible here (a browser; the desktop app keeps its data in a file). */
  canErase: boolean;
}): JoinRefusal | null {
  const j = pendingJoin();
  if (!j) return null;
  let refusal: JoinRefusal | null = null;
  const extra = state.ownOps.filter((o) => !JOIN_ALLOWED_OP_TYPES.has(o.type));
  if (state.installedLicenceId && state.installedLicenceId !== j.licenceId) {
    refusal = {
      message:
        'That code is for another pharmacy than the one this device is licensed to, so this device did not join it. Nothing was changed.',
      canErase: false,
    };
  } else if (extra.length > 0) {
    const setupOnly = extra.every((o) => o.actor === SEED_ACTOR);
    refusal = setupOnly
      ? {
          message:
            'This device was already started on its own (it holds the built-in list of medicines), so it cannot join as it is: that would add a second copy of the catalogue to the pharmacy.',
          canErase: state.canErase,
          ...(state.canErase ? { join: j } : {}),
        }
      : {
          message:
            "This device already has its own data (users, products or sales), so it cannot join another device's pharmacy: that would mix the two. Nothing was changed. Use a new device, or ask support.",
          canErase: false,
        };
  }
  if (refusal) {
    setPendingJoin(null);
    write(REFUSAL_KEY, refusal);
  }
  return refusal;
}

/** "Erase this device and join": noted here, carried out at the next start (`main.tsx`). */
export function requestEraseAndJoin(join: JoinRequest): void {
  write(ERASE_JOIN_KEY, join);
}

/** The join to resume after this device's data was erased, read (and cleared) once. */
export function takeEraseAndJoin(): JoinRequest | null {
  const j = read<JoinRequest>(ERASE_JOIN_KEY);
  write(ERASE_JOIN_KEY, null);
  return j && isValidKey(j.key) ? j : null;
}

export function eraseAndJoinPending(): boolean {
  return read<JoinRequest>(ERASE_JOIN_KEY) !== null;
}

/** A join that was started on this device and is not finished (no licence yet, or not caught up). */
export function pendingJoin(strict = false): JoinRequest | null {
  const j = read<JoinRequest>(PENDING_KEY, strict);
  return j && isValidKey(j.key) ? j : null;
}

export function setPendingJoin(j: JoinRequest | null): void {
  write(PENDING_KEY, j);
}

/**
 * A device already holding another pharmacy's key does not take the new link. On the desktop the
 * key is in the credential store, so this runs only after `loadDeviceSecrets`.
 */
export function acceptJoinLink(join: JoinRequest): boolean {
  const mine = loadSyncSecret();
  if (mine && mine.licenceId !== join.licenceId) return false;
  setPendingJoin(join);
  return true;
}

export function consumePastedJoinLink(
  text: string,
): 'accepted' | 'incomplete' | 'different_pharmacy' {
  const join = parsePastedJoin(text);
  if (!join) return 'incomplete';
  return acceptJoinLink(join) ? 'accepted' : 'different_pharmacy';
}

/**
 * Start-up, first thing: if the page was opened from a join QR code, take the link out of the
 * address bar and history at once, and return it. Nothing is kept yet: `acceptJoinLink` does that,
 * once this device's keys are loaded.
 */
export function takeJoinLink(
  loc: Pick<Location, 'search' | 'hash' | 'pathname'>,
  history: Pick<History, 'replaceState'>,
): JoinRequest | null {
  const j = parseJoin(loc.search, loc.hash);
  if (j) history.replaceState(null, '', loc.pathname || '/');
  return j;
}

/** `takeJoinLink` and `acceptJoinLink` together. Returns the join, or the one already pending. */
export function consumeJoinLink(
  loc: Pick<Location, 'search' | 'hash' | 'pathname'>,
  history: Pick<History, 'replaceState'>,
): JoinRequest | null {
  const j = takeJoinLink(loc, history);
  if (j && acceptJoinLink(j)) return j;
  return pendingJoin();
}

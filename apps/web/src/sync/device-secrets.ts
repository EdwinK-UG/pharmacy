/**
 * Where this device keeps its own keys: the device key (licence/device.ts), the pharmacy's sync key
 * (sync/sync-key.ts), the backup keyset and the Google Drive link (backup/keystore.ts).
 *
 * In the desktop app they are kept in the computer's credential store (Windows Credential Manager)
 * through the shell, not in the app's profile folder, so a copy of that folder does not carry them.
 * They are read once at start-up (`loadDeviceSecrets`, before anything else uses them) and kept in
 * memory; a change is sent to the credential store at once.
 *
 * In a browser, and in a desktop shell that has no credential store for them, they stay in local
 * storage as before. A value still in local storage when the desktop app starts (an older version,
 * or a change the credential store refused) is copied over, read back, and only then removed.
 */
import { isAndroidShell } from '../android-shell.js';
import type { NativeInvoke } from './fresh-start.js';

export const SECRET_NAMES = [
  'dawa.device.key.v1',
  'dawa.sync.v1',
  'dawa.backup.keyset.v1',
  'dawa.backup.drive.link.v1',
] as const;
// On a phone these recovery records can carry temporary key material too.
const PHONE_NAMES = [
  ...SECRET_NAMES,
  'dawa.sync.joining.v1',
  'dawa.sync.eraseAndJoin',
  'dawa.start-over.v1',
] as const;
export type SecretName = (typeof PHONE_NAMES)[number];
function names(): readonly SecretName[] {
  return isAndroidShell() ? PHONE_NAMES : SECRET_NAMES;
}

/** What the shell answers when this computer has no credential store for these values. */
const UNAVAILABLE = 'SECRET_STORE_UNAVAILABLE';
/**
 * Left in local storage when the credential store could not remove a value: the next start removes
 * it there, so the old value does not come back. Never handed out as a value.
 */
export const REMOVED_MARK = 'dawa-secret-removed';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface State {
  /** The shell, once the values were read from its credential store; null: local storage. */
  native: NativeInvoke | null;
  values: Map<SecretName, string>;
  /** Values in the credential store that this profile did not put there (see `LEFTOVER_KEY`). */
  leftover: Set<SecretName>;
  /** Changes on their way to the credential store, one after another. */
  queue: Promise<void>;
}

let phoneWriteFailed = false;
const state: State = {
  native: null,
  values: new Map(),
  leftover: new Set(),
  queue: Promise.resolve(),
};

function storage(): Store | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ReadAll {
  values: Record<string, string>;
  /** Names whose value is kept in the credential store but could not be read now. */
  unread: string[];
  problems: string[];
}

function asReadAll(out: unknown): ReadAll {
  const o = (out ?? {}) as Partial<ReadAll>;
  return {
    values: typeof o.values === 'object' && o.values !== null ? o.values : {},
    unread: Array.isArray(o.unread) ? o.unread.map(String) : [],
    problems: Array.isArray(o.problems) ? o.problems.map(String) : [],
  };
}

/**
 * Set once this device's values are in the credential store. Not a secret: it only says that a
 * start which cannot read the credential store must not go on without them (it would make a new
 * device key, and the old one would be lost).
 */
export const IN_STORE_MARK = 'dawa.secrets.inStore';

/**
 * The names whose value in the credential store was already there when this profile first moved
 * its values over: left by an earlier install whose app folder was deleted, or by an erase the store
 * did not fully take. They are never used (a fresh start must not take over the old device key, sync
 * key, backup keys or Drive link), and they are not removed either: a new value overwrites one when
 * this profile first keeps that value. Kept with the mark, so a later start ignores them too.
 */
export const LEFTOVER_KEY = 'dawa.secrets.leftover';

function readLeftover(ls: Store): Set<SecretName> {
  try {
    const raw: unknown = JSON.parse(ls.getItem(LEFTOVER_KEY) ?? '[]');
    return new Set(
      Array.isArray(raw)
        ? raw.filter((n): n is SecretName => (names() as readonly unknown[]).includes(n))
        : [],
    );
  } catch {
    // A damaged list: ignore every value it could have named rather than take one over.
    return new Set(names());
  }
}

function writeLeftover(ls: Store | null, leftover: ReadonlySet<SecretName>): void {
  if (!ls) return;
  if (leftover.size === 0) ls.removeItem(LEFTOVER_KEY);
  else ls.setItem(LEFTOVER_KEY, JSON.stringify([...leftover]));
}

/** This profile now keeps its own value under `name` (or none): it is no longer a leftover. */
function ownNow(name: SecretName): void {
  if (state.leftover.delete(name)) writeLeftover(storage(), state.leftover);
}

/**
 * First thing at start-up in the desktop app: reads the values from the credential store, and moves
 * over any still in local storage. In a browser, or when the shell has no credential store, nothing
 * changes and the values stay in local storage.
 *
 * Returns 'unreadable' when this device's values are in the credential store but it, or one of
 * them, cannot be read now: the caller must then not start (nothing has changed; the next start
 * tries again).
 */
export async function loadDeviceSecrets(
  invoke: NativeInvoke | null,
  ls: Store | null = storage(),
): Promise<'ok' | 'unreadable'> {
  phoneWriteFailed = false;
  state.native = null;
  state.values = new Map();
  state.leftover = new Set();
  const phone = isAndroidShell();
  if (!invoke || !ls) return phone ? 'unreadable' : 'ok';
  let stored: ReadAll | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3 && !stored; attempt += 1) {
    try {
      const reply = await invoke('secrets_read_all');
      if (
        phone &&
        (!reply ||
          typeof reply !== 'object' ||
          !('values' in reply) ||
          !reply.values ||
          typeof reply.values !== 'object' ||
          !('unread' in reply) ||
          !Array.isArray(reply.unread))
      )
        return 'unreadable';
      stored = asReadAll(reply);
    } catch (err) {
      lastError = err;
      if (errorText(err).includes(UNAVAILABLE)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!stored) {
    if (phone || marked(ls)) {
      console.warn('[dawa] credential store not read:', lastError);
      return 'unreadable';
    }
    if (!errorText(lastError).includes(UNAVAILABLE)) {
      console.warn('[dawa] credential store not read, keys stay in local storage:', lastError);
    }
    return 'ok';
  }
  if (phone && (stored.unread.length || stored.problems.length)) return 'unreadable';
  for (const p of stored.problems) console.warn('[dawa] credential store:', p);
  const isName = (n: string): n is SecretName => (names() as readonly string[]).includes(n);
  // Without the mark, this profile has never moved its values over: whatever the credential store
  // holds was left there by someone else (an earlier install whose app folder was deleted).
  const leftover = marked(ls)
    ? readLeftover(ls)
    : new Set([...Object.keys(stored.values), ...stored.unread].filter(isName));
  // A value the credential store holds but could not read now is not missing: going on without it
  // would make a new one in its place (a new device key, say) and the kept one would be lost. Unless
  // a newer copy is still in local storage, do not start. A leftover is not this profile's.
  for (const name of stored.unread) {
    if (isName(name) && !leftover.has(name) && ls.getItem(name) === null) {
      return 'unreadable';
    }
  }

  const values = new Map<SecretName, string>();
  for (const name of names()) {
    const v = stored.values[name];
    if (typeof v === 'string' && !leftover.has(name)) values.set(name, v);
  }
  // Values still in local storage are newer than the credential store's: a later change that the
  // credential store did not take, or an older version of the app. They are used, and moved over.
  const moved: SecretName[] = [];
  for (const name of names()) {
    const local = ls.getItem(name);
    if (local === REMOVED_MARK) {
      values.delete(name);
      try {
        await invoke('secrets_delete', { name });
        ls.removeItem(name);
        leftover.delete(name);
      } catch (err) {
        if (phone) return 'unreadable';
        console.warn('[dawa] credential store: could not remove', name, err);
      }
    } else if (local !== null) {
      values.set(name, local);
      try {
        await invoke('secrets_write', { name, value: local });
        moved.push(name);
      } catch (err) {
        if (phone) return 'unreadable';
        console.warn('[dawa] credential store: could not keep', name, err);
      }
    }
  }
  let readBack: ReadAll | null = null;
  if (moved.length > 0) {
    try {
      readBack = asReadAll(await invoke('secrets_read_all'));
    } catch (err) {
      console.warn('[dawa] credential store not read back, local copies kept:', err);
    }
  }
  // Only a value read back unchanged is this profile's in the credential store.
  const confirmed = moved.filter((name) => readBack?.values[name] === ls.getItem(name));
  if (phone && confirmed.length !== moved.length) return 'unreadable';
  for (const name of moved) {
    if (!confirmed.includes(name))
      console.warn('[dawa] credential store: read back differs for', name);
  }
  for (const name of confirmed) leftover.delete(name);
  // The mark (and what is not ours) before any local copy goes: a stop between the two then leaves a
  // copy that is used again, never a value in the credential store that a later start takes for a
  // leftover.
  writeLeftover(ls, leftover);
  ls.setItem(IN_STORE_MARK, '1');
  for (const name of confirmed) ls.removeItem(name);
  state.values = values;
  state.leftover = leftover;
  state.native = invoke;
  return 'ok';
}

function marked(ls: Store): boolean {
  return ls.getItem(IN_STORE_MARK) === '1';
}

/** Whether the values are kept in the credential store on this device (after `loadDeviceSecrets`). */
export function secretsInCredentialStore(): boolean {
  return state.native !== null;
}

export function getSecret(name: SecretName): string | null {
  if (state.native) return state.values.get(name) ?? null;
  if (isAndroidShell()) return null;
  const v = storage()?.getItem(name) ?? null;
  return v === REMOVED_MARK ? null : v;
}

function enqueue(work: (invoke: NativeInvoke) => Promise<void>): void {
  const invoke = state.native;
  if (!invoke) return;
  state.queue = state.queue.then(() => work(invoke)).catch(() => undefined);
}

/**
 * Keeps `value`. On the desktop it goes to the credential store at once; if the store refuses it,
 * it is kept in local storage instead and moved over at the next start. Throws when local storage
 * is unavailable in a browser (as `localStorage.setItem` does).
 */
export function setSecret(name: SecretName, value: string): void {
  if (!state.native) {
    if (isAndroidShell()) throw new Error('Android secure storage is unavailable');
    const ls = storage();
    if (!ls) throw new Error('Storage is not available');
    ls.setItem(name, value);
    return;
  }
  state.values.set(name, value);
  enqueue(async (invoke) => {
    try {
      await invoke('secrets_write', { name, value });
      ownNow(name);
    } catch (err) {
      if (isAndroidShell()) {
        if (state.values.get(name) === value) {
          phoneWriteFailed = true;
          state.values.delete(name);
          window.dispatchEvent(new Event('dawa-store-failed'));
        }
        return;
      }
      console.warn('[dawa] credential store: kept in local storage instead:', name, err);
      if (state.values.get(name) === value) {
        storage()?.setItem(name, value);
        ownNow(name);
      }
    }
  });
}

export function removeSecret(name: SecretName): void {
  if (!state.native) {
    storage()?.removeItem(name);
    return;
  }
  state.values.delete(name);
  storage()?.removeItem(name);
  enqueue(async (invoke) => {
    try {
      await invoke('secrets_delete', { name });
      ownNow(name);
    } catch (err) {
      if (isAndroidShell()) {
        if (!state.values.has(name)) {
          phoneWriteFailed = true;
          window.dispatchEvent(new Event('dawa-store-failed'));
        }
        return;
      }
      console.warn('[dawa] credential store: could not remove', name, err);
      if (!state.values.has(name)) storage()?.setItem(name, REMOVED_MARK);
    }
  });
}

/** Waits until every change sent to the credential store has been handled. */
export async function flushDeviceSecrets(): Promise<void> {
  let seen: Promise<void> | null = null;
  while (seen !== state.queue) {
    seen = state.queue;
    await seen;
  }
  if (phoneWriteFailed)
    throw new Error('Android could not save the key. Unlock the phone and reopen DawaTill.');
}

/**
 * Removes the values from the credential store (all but `keep`), for an erase. Returns what it
 * could not remove; the caller then leaves local storage alone, so the erase is tried again at the
 * next start. A shell with no credential store has nothing to remove.
 */
export async function clearDeviceSecrets(
  invoke: NativeInvoke | null,
  keep: readonly SecretName[] = [],
): Promise<string[]> {
  await flushDeviceSecrets();
  if (!invoke) return [];
  const left: string[] = [];
  for (const name of names()) {
    if (keep.includes(name)) continue;
    state.values.delete(name);
    try {
      await invoke('secrets_delete', { name });
      ownNow(name);
    } catch (err) {
      const text = errorText(err);
      if (!isAndroidShell() && text.includes(UNAVAILABLE)) return [];
      left.push(`${name}: ${text}`);
    }
  }
  return left;
}

// Each reset step has to reach the phone before the next one (including a reload).
export async function savePhoneReset(value: string | null): Promise<void> {
  const name = 'dawa.start-over.v1';
  const invoke = state.native;
  if (!isAndroidShell() || !invoke) throw new Error('Android secure storage is unavailable');
  await flushDeviceSecrets();
  if (value === null) {
    await invoke('secrets_delete', { name });
    state.values.delete(name);
  } else {
    await invoke('secrets_write', { name, value });
    state.values.set(name, value);
  }
  ownNow(name);
}

/** Test-only: back to a fresh start. */
export function resetDeviceSecretsForTest(): void {
  phoneWriteFailed = false;
  state.native = null;
  state.values = new Map();
  state.leftover = new Set();
  state.queue = Promise.resolve();
}

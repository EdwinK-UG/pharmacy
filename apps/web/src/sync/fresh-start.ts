/**
 * "Set up as a new device" for a device the owner removed, or that retired itself (ADR-026). The
 * cloud refuses its key for good, so the only way back into the pharmacy is as a NEW device: a new
 * key, a new device id, an empty ledger, and the usual join by the pharmacy's QR code.
 *
 * Two steps, like "Reset demo" (demo/reset.ts): the page that asks still has the database open, so
 * it only writes a note and reloads. The next start sees the note BEFORE anything opens the
 * database and wipes:
 *   - in the desktop shell, the native files first (`device_wipe`: the ledger and its WAL/SHM, the
 *     local network hub's store and identity), with the database and hub closed;
 *   - then this origin's private files (OPFS), IndexedDB, session storage, and LAST local storage,
 *     which holds the device key, the device id, the sync key, the removed mark and this note.
 *
 * On the desktop the computer's own window asks first (`confirm_device_wipe`), when the person
 * chooses to erase; `device_wipe` asks again only if that yes was not given or is too old. A no
 * there drops the note: nothing is erased and the device starts as before.
 *
 * Crash-safe: the note is cleared only with local storage, as the very last step. A start that is
 * interrupted part-way (power cut, closed tab, a file still held by another window) keeps the note,
 * so the next start finishes the wipe before anything else runs. Until then the device still holds
 * its old key and removed mark, so it shows the removed screen, never a half-joined state; after
 * it, it is a clean first run.
 */
import { wipeBrowserData } from '../demo/reset.js';

export const FRESH_START_KEY = 'dawa.device.freshStart';

/**
 * Set right after a completed wipe: the device waits for the pharmacy's code instead of starting on
 * its own (which would seed its own catalogue, and the join would then be refused). Cleared when a
 * join code arrives, or when the person chooses to use the device on its own.
 */
export const AWAIT_JOIN_KEY = 'dawa.device.awaitJoin';

export function awaitingJoin(ls: Pick<Storage, 'getItem'> = defaultStorage()): boolean {
  try {
    return ls.getItem(AWAIT_JOIN_KEY) === '1';
  } catch {
    return false;
  }
}

export function setAwaitingJoin(
  on: boolean,
  ls: Pick<Storage, 'setItem' | 'removeItem'> = window.localStorage,
): void {
  if (on) ls.setItem(AWAIT_JOIN_KEY, '1');
  else ls.removeItem(AWAIT_JOIN_KEY);
}

/** What the person types to confirm. */
export const FRESH_START_PHRASE = 'RESET';

export type NativeInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** What the desktop shell answers when the person says no in its own window. */
export const WIPE_DECLINED = 'WIPE_DECLINED';

/** Whether an error from the desktop shell is the person's no to erasing. */
export function wipeDeclined(e: unknown): boolean {
  return (e instanceof Error ? e.message : String(e)).includes(WIPE_DECLINED);
}

/**
 * Asks in the desktop's own window whether to erase this computer. In a browser (no shell) the
 * typed word on the page is the only check, and the answer is yes.
 */
export async function confirmWipeNatively(
  invoke: NativeInvoke | null,
  reason: 'fresh_start' | 'start_over',
): Promise<boolean> {
  if (!invoke) return true;
  return (await invoke('confirm_device_wipe', { reason })) === true;
}

/**
 * Drops the yes given in the desktop's own window, when the step after it did not go through, so
 * no later erase can use it without asking again. Nothing to do in a browser; a failure here is
 * not shown (the yes still runs out by itself).
 */
export async function forgetNativeWipeConfirm(invoke: NativeInvoke | null): Promise<void> {
  if (!invoke) return;
  try {
    await invoke('forget_device_wipe_confirm');
  } catch {
    // An older desktop shell without the command: its yes runs out by itself.
  }
}

export interface FreshStartEnv {
  localStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** The desktop shell's command call, or null in a browser. */
  invoke: NativeInvoke | null;
  /** The browser-side wipe (all or nothing): returns what it could not remove. */
  wipeBrowser: () => Promise<string[]>;
}

export function freshStartPending(
  env: Pick<FreshStartEnv, 'localStorage'> = { localStorage: defaultStorage() },
): boolean {
  try {
    return env.localStorage.getItem(FRESH_START_KEY) === '1';
  } catch {
    return false;
  }
}

/** Called on confirm: note the wish. The caller reloads; the wipe runs at the next start. */
export function requestFreshStart(
  env: Pick<FreshStartEnv, 'localStorage'> = { localStorage: defaultStorage() },
): void {
  env.localStorage.setItem(FRESH_START_KEY, '1');
}

export function confirmsFreshStart(typed: string): boolean {
  return typed.trim().toUpperCase() === FRESH_START_PHRASE;
}

/**
 * First thing at start-up. Returns:
 *  - 'none'  nothing was asked for, or the person said no in the desktop's own window (the note is
 *            dropped);
 *  - 'done'  everything is gone: this is a clean first run;
 *  - 'stuck' something could not be removed (it is listed in `stuck`); the note stays and the next
 *            start tries again. Local storage was not touched. The caller must NOT open the
 *            database then (main.tsx shows a "try again" screen instead).
 */
export async function runPendingFreshStart(
  env: FreshStartEnv = defaultEnv(),
): Promise<{ result: 'none' | 'done' | 'stuck'; stuck: string[] }> {
  if (!freshStartPending(env)) return { result: 'none', stuck: [] };
  if (env.invoke) {
    let left: string[];
    try {
      const out = await env.invoke('device_wipe');
      left = Array.isArray(out) ? out.map(String) : ['device_wipe'];
    } catch (e) {
      if (wipeDeclined(e)) {
        env.localStorage.removeItem(FRESH_START_KEY);
        return { result: 'none', stuck: [] };
      }
      left = [`device_wipe: ${e instanceof Error ? e.message : String(e)}`];
    }
    // Native files first: while any is left, local storage (the note with it) is not touched.
    if (left.length > 0) return { result: 'stuck', stuck: left };
  }
  const stuck = await env.wipeBrowser();
  if (stuck.length > 0) return { result: 'stuck', stuck };
  return { result: 'done', stuck: [] };
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  return window.localStorage;
}

export function nativeInvoke(): NativeInvoke | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: NativeInvoke };
  };
  return typeof w.__TAURI_INTERNALS__?.invoke === 'function' ? w.__TAURI_INTERNALS__.invoke : null;
}

function defaultEnv(): FreshStartEnv {
  const invoke = nativeInvoke();
  return {
    localStorage: window.localStorage,
    invoke,
    wipeBrowser: () => wipeBrowserData(),
  };
}

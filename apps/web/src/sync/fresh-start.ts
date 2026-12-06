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

export interface FreshStartEnv {
  localStorage: Pick<Storage, 'getItem' | 'setItem'>;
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
 *  - 'none'  nothing was asked for;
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
      left = [`device_wipe: ${e instanceof Error ? e.message : String(e)}`];
    }
    // Native files first: while any is left, local storage (the note with it) is not touched.
    if (left.length > 0) return { result: 'stuck', stuck: left };
  }
  const stuck = await env.wipeBrowser();
  if (stuck.length > 0) return { result: 'stuck', stuck };
  return { result: 'done', stuck: [] };
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  return window.localStorage;
}

function defaultEnv(): FreshStartEnv {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: NativeInvoke };
  };
  const invoke =
    typeof w.__TAURI_INTERNALS__?.invoke === 'function' ? w.__TAURI_INTERNALS__.invoke : null;
  return {
    localStorage: window.localStorage,
    invoke,
    wipeBrowser: () => wipeBrowserData(),
  };
}

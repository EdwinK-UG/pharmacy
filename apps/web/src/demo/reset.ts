/**
 * "Reset demo" (S2). Everything the demo keeps lives in THIS browser (the database in the origin's
 * private file system, the device key and settings in local storage). A reset erases all of it and
 * starts again: first run, then the sample data loads once more.
 *
 * The database is held open by a worker, so it cannot be deleted from the running page. The button
 * only leaves a note (`dawa-demo-reset`) and reloads; the next start sees the note BEFORE anything
 * opens the database, erases everything, and carries on. The service worker and its cached app
 * files are left alone, so the demo still opens offline.
 */

import { clearDeviceSecrets, type SecretName } from '../sync/device-secrets.js';

const FLAG = 'dawa-demo-reset';

export interface ResetEnv {
  localStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'clear'>;
  sessionStorage: Pick<Storage, 'clear'>;
  /** The origin's private file system root, if the browser has one. */
  opfsRoot: () => Promise<{
    entries: () => AsyncIterable<[string, unknown]>;
    removeEntry: (name: string, opts?: { recursive?: boolean }) => Promise<void>;
  } | null>;
  /** Names of the IndexedDB databases, and a way to delete one. */
  idbNames: () => Promise<string[]>;
  idbDelete: (name: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  /**
   * Removes this device's keys from the computer's credential store, all but `keep` (desktop app;
   * sync/device-secrets.ts). Returns what it could not remove.
   */
  clearSecrets?: (keep: readonly SecretName[]) => Promise<string[]>;
}

function browserEnv(strict = false): ResetEnv {
  return {
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    opfsRoot: async () => {
      try {
        const root = (await navigator.storage.getDirectory()) as unknown as {
          entries: () => AsyncIterable<[string, unknown]>;
          removeEntry: (name: string, opts?: { recursive?: boolean }) => Promise<void>;
        };
        return root;
      } catch (err) {
        if (strict && typeof navigator.storage?.getDirectory === 'function') throw err;
        return null;
      }
    },
    idbNames: async () => {
      const dbs =
        (await indexedDB.databases?.()) ??
        (strict ? [{ name: 'dawa-pos-search' }, { name: 'dawatill-phone-count' }] : []);
      return dbs.map((d) => d.name).filter((n): n is string => typeof n === 'string');
    },
    idbDelete: (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = req.onblocked = () => {
          if (strict) reject(new Error(`Could not close ${name}. Close other DawaTill windows.`));
          else resolve();
        };
      }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    clearSecrets: (keep) => clearDeviceSecrets(tauriInvoke(), keep),
  };
}

function tauriInvoke() {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
  return typeof w.__TAURI_INTERNALS__?.invoke === 'function' ? w.__TAURI_INTERNALS__.invoke : null;
}

/** Called by the button: note the wish and reload. */
export function requestDemoReset(env: Pick<ResetEnv, 'localStorage'> = browserEnv()): void {
  env.localStorage.setItem(FLAG, '1');
  window.location.reload();
}

export function resetIsPending(env: Pick<ResetEnv, 'localStorage'> = browserEnv()): boolean {
  return env.localStorage.getItem(FLAG) === '1';
}

/**
 * Erases the demo's data in this browser. A file may be briefly locked while the old page's worker
 * shuts down, so each entry is retried a few times. Returns the names it could not remove; when
 * there are any, NOTHING else is cleared (all or nothing).
 */
export async function wipeBrowserData(
  env: ResetEnv = browserEnv(),
  options?: {
    keepFile: string;
    clearLocalStorage: () => void;
    keepSecrets?: readonly SecretName[];
  },
): Promise<string[]> {
  const stuck: string[] = [];
  const root = await env.opfsRoot();
  if (root) {
    const names: string[] = [];
    for await (const [name] of root.entries()) names.push(name);
    for (const name of names) {
      if (name === options?.keepFile) continue;
      let removed = false;
      for (let attempt = 0; attempt < 12 && !removed; attempt++) {
        try {
          await root.removeEntry(name, { recursive: true });
          removed = true;
        } catch {
          await env.sleep(250);
        }
      }
      if (!removed) stuck.push(name);
    }
  }
  // All or nothing: if a file is still held (for example by a second tab that has the database open),
  // leave local storage and IndexedDB alone too. Clearing them under a running tab would half-reset
  // the demo; the note stays, so the next clean start finishes the job.
  if (stuck.length > 0) return stuck;
  // The keys in the computer's credential store go before local storage: if one cannot go, local
  // storage (and the note that asked for this) stays, and the next start tries again.
  const secretsLeft = env.clearSecrets ? await env.clearSecrets(options?.keepSecrets ?? []) : [];
  if (secretsLeft.length > 0) return secretsLeft;
  for (const name of await env.idbNames()) {
    // Workbox keeps app-asset cache timestamps open in the active service worker. This database
    // holds no pharmacy data and is needed by the cached app that the reset leaves in place.
    if (name !== 'workbox-expiration') await env.idbDelete(name);
  }
  env.sessionStorage.clear();
  if (options) options.clearLocalStorage();
  else env.localStorage.clear();
  return stuck;
}

export function wipeBrowserForStartOver(
  keepFile: string,
  clearLocalStorage: () => void,
  keepSecrets: readonly SecretName[],
) {
  return wipeBrowserData(browserEnv(true), { keepFile, clearLocalStorage, keepSecrets });
}

/** First thing at start-up (before the database opens): carry out a reset that was asked for. */
export async function runPendingDemoReset(env: ResetEnv = browserEnv()): Promise<void> {
  if (!resetIsPending(env)) return;
  const stuck = await wipeBrowserData(env);
  if (stuck.length > 0) {
    // Keep the note so the next start tries again, rather than half-reset the demo.
    env.localStorage.setItem(FLAG, '1');
    console.warn('[dawa] demo reset could not remove:', stuck.join(', '));
  }
}

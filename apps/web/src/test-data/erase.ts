import { isTauriRuntime } from '../pwa.js';

/**
 * "Erase practice data and start again" for staging and preview builds ONLY (ADR-016), next to the
 * sample-data loader. It wipes everything this ORIGIN holds (the SQLite file in OPFS, IndexedDB,
 * Cache Storage, service workers, local and session storage) and reloads to the first-run screen.
 *
 * Why two steps: the page that asks still has the database open (its SQLite worker holds the OPFS
 * file handles), so it cannot delete the file itself. It writes a one-line "erase pending" note and
 * reloads; the NEW page runs `applyPendingErase` BEFORE it opens the ledger (`getAppLedger`), when
 * nothing holds the file any more, and then carries on to first run.
 *
 * Production never ships this: every caller is behind `__DAWA_TEST_MODE__` (the bundler removes the
 * branches and this module), `pnpm check:dist` fails a production build that contains the markers
 * below, and both functions refuse to run when the flag is off or in the desktop shell (whose
 * database is a native file this code cannot and must not touch).
 */

/** The phrase the person types to confirm. */
export const ERASE_CONFIRM_PHRASE = 'ERASE';

const PENDING_KEY = 'dawa.test.erase.pending';

export class EraseNotAllowedError extends Error {
  constructor() {
    super('Erasing practice data is available in test builds only');
    this.name = 'EraseNotAllowedError';
  }
}

function assertAllowed(): void {
  if (!__DAWA_TEST_MODE__ || isTauriRuntime()) throw new EraseNotAllowedError();
}

/** Step 1: ask for the erase and reload. The wipe itself happens on the next start. */
export function requestErase(typed: string): void {
  assertAllowed();
  if (typed.trim() !== ERASE_CONFIRM_PHRASE) {
    throw new Error(`Type ${ERASE_CONFIRM_PHRASE} to confirm`);
  }
  window.localStorage.setItem(PENDING_KEY, '1');
  window.location.reload();
}

export function erasePending(): boolean {
  try {
    return __DAWA_TEST_MODE__ && window.localStorage.getItem(PENDING_KEY) === '1';
  } catch {
    return false;
  }
}

/** Removes every entry of the origin's private file system, retrying while the old page lets go. */
async function wipeOpfs(): Promise<void> {
  const storage = navigator.storage as StorageManager | undefined;
  if (typeof storage?.getDirectory !== 'function') return;
  const root = await storage.getDirectory();
  const names: string[] = [];
  // `keys()` is not in every TypeScript DOM lib yet.
  const iter = (root as unknown as { keys: () => AsyncIterable<string> }).keys();
  for await (const name of iter) names.push(name);
  for (const name of names) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await root.removeEntry(name, { recursive: true });
        break;
      } catch (err) {
        // The previous page's SQLite worker can hold the file for a few seconds after a reload.
        if (attempt >= 40) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}

/** Step 2: runs at start, before the database is opened. Does nothing unless an erase is pending. */
export async function applyPendingErase(): Promise<boolean> {
  if (!erasePending()) return false;
  assertAllowed();
  // Service workers and caches first, so nothing serves the old app shell or re-fills a cache.
  if ('serviceWorker' in navigator) {
    for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
  }
  if ('caches' in window) {
    for (const key of await caches.keys()) await caches.delete(key);
  }
  if (typeof indexedDB.databases === 'function') {
    for (const info of await indexedDB.databases()) {
      if (info.name) indexedDB.deleteDatabase(info.name);
    }
  }
  await wipeOpfs();
  // Last: the pending note itself goes with everything else, so a failure above retries next start.
  window.localStorage.clear();
  window.sessionStorage.clear();
  // The cache and service worker are gone: reload once more so the first-run screen is a clean page.
  window.location.reload();
  // Never resolves: the page is going away. Holding here stops the old state opening the ledger.
  return new Promise<boolean>(() => undefined);
}

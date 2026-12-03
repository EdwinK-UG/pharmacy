import { wipeBrowserData } from '../demo/reset.js';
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

/** Step 2: runs at start, before the database is opened. Does nothing unless an erase is pending. */
export async function applyPendingErase(): Promise<boolean> {
  if (!erasePending()) return false;
  assertAllowed();
  // The one wipe shared with the demo's "Reset demo" (S2): OPFS (retrying while the old page lets
  // go), IndexedDB, then session and local storage last, so the pending note goes with everything.
  const stuck = await wipeBrowserData();
  if (stuck.length > 0) {
    // All or nothing (S2): a file is still held, for example by a second tab. Nothing else was
    // cleared and the pending note is still there, so the next clean start finishes the job. Do NOT
    // reload (it would loop): say what to do.
    throw new Error(
      'Could not erase: another window or tab of this app still has the data open. Close the other windows, then reload this page and the erase will finish.',
    );
  }
  // Only after the data is gone: service workers and caches, so nothing serves the old app shell
  // or re-fills a cache (and a stuck wipe above leaves the shell cache alone, so the page still loads).
  if ('serviceWorker' in navigator) {
    for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
  }
  if ('caches' in window) {
    for (const key of await caches.keys()) await caches.delete(key);
  }
  // The cache and service worker are gone: reload once more so the first-run screen is a clean page.
  window.location.reload();
  // Never resolves: the page is going away. Holding here stops the old state opening the ledger.
  return new Promise<boolean>(() => undefined);
}

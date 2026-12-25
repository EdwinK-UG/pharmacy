import type { CountLine, CountPack } from '@dawa/core';

/**
 * Everything the phone counts is kept on the phone, in the browser's own storage, after every
 * change: a reload, a closed tab, a flat battery or no signal loses nothing. Nothing leaves the
 * phone until the counter presses "Send count" and picks where to send it.
 */

export interface PhoneState {
  version: 1;
  pack: CountPack | null;
  counter: string;
  section: string;
  /** Set when counting starts; the count file's `startedAt`. */
  startedAt: string | null;
  /** One id per section; the exports of this section carry it. */
  fileId: string;
  lines: CountLine[];
  lastSentAt: string | null;
  /** lineId -> signature of each line as it was when the count was last sent. */
  sent?: Record<string, string>;
  /** File opened on the PC. Only a person at the till can confirm the import. */
  wifiReviewPending?: boolean;
  /** When it was written (ms); the newer of the two stored copies wins. */
  savedAt?: number;
}

export function emptyState(fileId: string): PhoneState {
  return {
    version: 1,
    pack: null,
    counter: '',
    section: '',
    startedAt: null,
    fileId,
    lines: [],
    lastSentAt: null,
  };
}

const DB_NAME = 'dawatill-phone-count';
const STORE = 'kv';
const KEY = 'state';
/** The same state without the (large) pack, written synchronously on every change. */
const LS_KEY = 'dawatill.phoneCount.v1';

let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Storage is not available'));
  });
  // A failed open must be tried again next time, not remembered.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

async function idbGet(): Promise<PhoneState | null> {
  try {
    const db = await openDb();
    return await new Promise<PhoneState | null>((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY);
      req.onsuccess = () => {
        const v = req.result as PhoneState | undefined;
        resolve(v && v.version === 1 ? v : null);
      };
      req.onerror = () => reject(req.error ?? new Error('Could not read the saved count'));
    });
  } catch {
    return null;
  }
}

async function idbPut(state: PhoneState): Promise<boolean> {
  try {
    const db = await openDb();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(state, KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

function lsGet(): PhoneState | null {
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as PhoneState;
    return v.version === 1 && Array.isArray(v.lines) ? v : null;
  } catch {
    return null;
  }
}

function lsPut(state: PhoneState): boolean {
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify({ ...state, pack: null }));
    return true;
  } catch {
    return false;
  }
}

/** The newer of the two copies, with the pack from whichever has it. */
export async function loadState(): Promise<PhoneState | null> {
  const [fromDb, fromLs] = [await idbGet(), lsGet()];
  if (!fromDb) return fromLs;
  if (!fromLs) return fromDb;
  const newer = (fromLs.savedAt ?? 0) > (fromDb.savedAt ?? 0) ? fromLs : fromDb;
  return { ...newer, pack: newer.pack ?? fromDb.pack ?? null };
}

let writing: Promise<boolean> = Promise.resolve(true);
let waiting: PhoneState | null = null;

/**
 * Keeps the state. The small copy goes to localStorage at once (so closing or reloading the page
 * the next instant loses nothing); the full copy follows into IndexedDB, one write at a time, the
 * newest state last. Resolves true when at least one copy is safely stored.
 */
export function saveState(state: PhoneState): Promise<boolean> {
  const stamped: PhoneState = { ...state, savedAt: Date.now() };
  const lsOk = lsPut(stamped);
  waiting = stamped;
  const run = writing.then(async () => {
    const next = waiting;
    if (!next) return true;
    waiting = null;
    return idbPut(next);
  });
  writing = run;
  return run.then((dbOk) => lsOk || dbOk);
}

/** Ask the browser not to clear this site's data when the phone is short of space. */
export function keepStorage(): void {
  try {
    void navigator.storage?.persist?.();
  } catch {
    // A convenience only.
  }
}

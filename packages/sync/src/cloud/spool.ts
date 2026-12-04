/**
 * Where a compaction keeps the base parts it seals before it begins (ADR-026, "Relay lifecycle"):
 * the whole history, sealed, can be as large as what the pharmacy stores in the cloud (256 MB at
 * most), too much to hold in memory on a 4 GB till. The parts are written out one by one and
 * streamed up after the begin. Each part is ciphertext under the sync key.
 */
export interface PartSpool {
  /** Stores part `index` (0, 1, 2, … in order). May throw `SpoolFullError`. */
  put(index: number, bytes: Uint8Array): Promise<void>;
  /** Reads part `index` back. */
  get(index: number): Promise<Uint8Array>;
  /** Deletes every part of this run (after the upload, or when the compaction fails). */
  clear(): Promise<void>;
}

/** The device has no room for the spooled parts. `ownerMessage` is for the owner. */
export class SpoolFullError extends Error {
  readonly ownerMessage =
    'There is not enough free space on this computer to prepare the cloud update. Free some ' +
    'space and try again.';
  constructor(override readonly cause: unknown) {
    super('Not enough free space to spool the compaction');
    this.name = 'SpoolFullError';
  }
}

/** Another compaction or rekey is already running on this device (another tab, a double click). */
export class CompactionRunningError extends Error {
  constructor() {
    super('A cloud update is already running on this device');
    this.name = 'CompactionRunningError';
  }
}

/** Parts in memory: fine for tests and small pharmacies. */
export function memoryPartSpool(): PartSpool {
  const parts = new Map<number, Uint8Array>();
  return {
    put: (i, b) => {
      parts.set(i, b);
      return Promise.resolve();
    },
    get: (i) => {
      const b = parts.get(i);
      return b ? Promise.resolve(b) : Promise.reject(new Error('A spooled part is missing'));
    },
    clear: () => {
      parts.clear();
      return Promise.resolve();
    },
  };
}

// ---------------------------------------------------------------- one run per device

/** The lock that lets one compaction run at a time per device (every tab of the origin). */
export const COMPACTION_LOCK = 'dawa-compaction';

interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable: true },
    fn: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

const heldHere = new Set<string>();

/**
 * Runs `fn` holding the device-wide lock `name`, or throws `CompactionRunningError` at once if
 * it is held (by another tab: Web Locks, `navigator.locks`; where there is none, within this
 * process). Two runs never share, overwrite or delete each other's spooled parts.
 */
export async function singleFlight<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(name, { ifAvailable: true }, async (lock) => {
      if (lock === null) throw new CompactionRunningError();
      return fn();
    });
  }
  if (heldHere.has(name)) throw new CompactionRunningError();
  heldHere.add(name);
  try {
    return await fn();
  } finally {
    heldHere.delete(name);
  }
}

// ---------------------------------------------------------------- OPFS

/** The slice of the Origin Private File System this needs (browsers and the desktop webview). */
interface OpfsFile {
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface OpfsWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}
interface OpfsFileHandle {
  getFile(): Promise<OpfsFile>;
  createWritable(): Promise<OpfsWritable>;
}
interface OpfsDirectory {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirectory>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
}

async function opfsRoot(): Promise<OpfsDirectory | null> {
  const nav = (
    globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }
  ).navigator;
  if (typeof nav?.storage?.getDirectory !== 'function') return null;
  try {
    return (await nav.storage.getDirectory()) as OpfsDirectory;
  } catch {
    return null;
  }
}

async function removeQuietly(dir: OpfsDirectory, name: string): Promise<void> {
  try {
    await dir.removeEntry(name, { recursive: true });
  } catch {
    // Nothing there.
  }
}

const isQuotaError = (e: unknown): boolean =>
  typeof e === 'object' &&
  e !== null &&
  ((e as { name?: unknown }).name === 'QuotaExceededError' ||
    (e as { code?: unknown }).code === 22);

/**
 * Deletes every spooled part left in OPFS by a run that never finished (the app was closed or
 * crashed mid-compaction: up to 256 MB). Call it at app start. It skips, and reports false, while a
 * compaction is running in another tab.
 */
export async function sweepOpfsSpool(folder = COMPACTION_LOCK): Promise<boolean> {
  const root = await opfsRoot();
  if (!root) return true;
  try {
    await singleFlight(COMPACTION_LOCK, () => removeQuietly(root, folder));
    return true;
  } catch (e) {
    if (e instanceof CompactionRunningError) return false;
    throw e;
  }
}

/**
 * Parts in the Origin Private File System (the web app and the desktop app's webview both have
 * it), in a folder of their own for this run, under `folder`. Creating it first deletes whatever an
 * earlier, unfinished run left there: call it only while holding the compaction lock (the
 * transport does, around `spool`). Null where OPFS is not available; `opfsOrMemorySpool` falls
 * back to memory.
 */
export async function opfsPartSpool(folder = COMPACTION_LOCK): Promise<PartSpool | null> {
  const root = await opfsRoot();
  if (!root) return null;
  await removeQuietly(root, folder);
  const run = `run-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')}`;
  const dir = async () =>
    (await root.getDirectoryHandle(folder, { create: true })).getDirectoryHandle(run, {
      create: true,
    });
  const name = (i: number) => `part-${String(i).padStart(6, '0')}`;
  return {
    async put(i, bytes) {
      let w: OpfsWritable | null = null;
      try {
        w = await (await (await dir()).getFileHandle(name(i), { create: true })).createWritable();
        await w.write(bytes);
        await w.close();
      } catch (e) {
        try {
          await w?.abort?.(e);
        } catch {
          // Already closed.
        }
        if (isQuotaError(e)) throw new SpoolFullError(e);
        throw e;
      }
    },
    async get(i) {
      const file = await (await (await dir()).getFileHandle(name(i))).getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    async clear() {
      try {
        await (await root.getDirectoryHandle(folder)).removeEntry(run, { recursive: true });
      } catch {
        // Nothing stored.
      }
    },
  };
}

/** OPFS where there is one, else memory: the value for the transport's `spool` option. */
export async function opfsOrMemorySpool(): Promise<PartSpool> {
  return (await opfsPartSpool()) ?? memoryPartSpool();
}

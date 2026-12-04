/**
 * Where a compaction keeps the base parts it seals before it begins (ADR-026, "Relay lifecycle"):
 * the whole history, sealed, can be as large as what the pharmacy stores in the cloud (256 MB at
 * most), too much to hold in memory on a 4 GB till. The parts are written out one by one and
 * streamed up after the begin. Each part is ciphertext under the sync key.
 */
export interface PartSpool {
  /** Stores part `index` (0, 1, 2, … in order). */
  put(index: number, bytes: Uint8Array): Promise<void>;
  /** Reads part `index` back. */
  get(index: number): Promise<Uint8Array>;
  /** Deletes every stored part (after the upload, or when the compaction fails). */
  clear(): Promise<void>;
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

/** The slice of the Origin Private File System this needs (browsers and the desktop webview). */
interface OpfsFile {
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface OpfsWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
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

/**
 * Parts in the Origin Private File System (the web app and the desktop app's webview both have
 * it), under one folder that `clear` removes. Null where OPFS is not available: the caller then
 * passes another spool (the desktop shell's file system) or accepts memory.
 */
export async function opfsPartSpool(folder = 'dawa-compaction'): Promise<PartSpool | null> {
  const nav = (
    globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }
  ).navigator;
  if (typeof nav?.storage?.getDirectory !== 'function') return null;
  let root: OpfsDirectory;
  try {
    root = (await nav.storage.getDirectory()) as OpfsDirectory;
  } catch {
    return null;
  }
  const dir = () => root.getDirectoryHandle(folder, { create: true });
  const name = (i: number) => `part-${String(i).padStart(6, '0')}`;
  return {
    async put(i, bytes) {
      const w = await (
        await (await dir()).getFileHandle(name(i), { create: true })
      ).createWritable();
      await w.write(bytes);
      await w.close();
    },
    async get(i) {
      const file = await (await (await dir()).getFileHandle(name(i))).getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    async clear() {
      try {
        await root.removeEntry(folder, { recursive: true });
      } catch {
        // Nothing stored.
      }
    },
  };
}

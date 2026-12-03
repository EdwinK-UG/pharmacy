import type { NdaEntry } from '@dawa/core/nda-dictionary';
import type { NdaWorkerRequest, NdaWorkerResponse } from './nda-search.worker.js';

/**
 * The app's handle on the NDA drug dictionary. Nothing loads until `loadNdaDictionary` or
 * `searchNda` is first called (a screen that creates products does that when its field is
 * focused), so the dictionary costs the start-up nothing. Everything is local: the data is a
 * bundled chunk read by a worker.
 */

export type NdaStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface NdaInfo {
  /** e.g. `nda-human-2024-02`. */
  version: string;
  size: number;
}

type Search = (query: string, limit: number) => Promise<NdaEntry[]>;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let status: NdaStatus = 'idle';
let info: NdaInfo | null = null;
let ready: Promise<NdaInfo> | null = null;
let override: Search | null = null;
const listeners = new Set<() => void>();

function setStatus(next: NdaStatus): void {
  status = next;
  for (const l of [...listeners]) l();
}

export function ndaStatus(): NdaStatus {
  return status;
}

export function ndaInfo(): NdaInfo | null {
  return info;
}

export function subscribeNda(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

type RequestBody = NdaWorkerRequest extends infer R
  ? R extends unknown
    ? Omit<R, 'id'>
    : never
  : never;

function call<T>(req: RequestBody): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL('./nda-search.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (ev: MessageEvent<NdaWorkerResponse>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error));
    });
    worker.addEventListener('error', () => {
      for (const p of pending.values()) p.reject(new Error('The drug dictionary could not load'));
      pending.clear();
    });
  }
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: (v) => resolve(v as T), reject });
    worker?.postMessage({ ...req, id });
  });
}

/** Starts loading the dictionary (once). Resolves when it is ready to search. */
export function loadNdaDictionary(): Promise<NdaInfo> {
  if (override) return Promise.resolve({ version: 'test', size: 0 });
  if (ready) return ready;
  setStatus('loading');
  ready = call<NdaInfo>({ kind: 'init' }).then(
    (i) => {
      info = i;
      setStatus('ready');
      return i;
    },
    (err: unknown) => {
      ready = null; // a later focus tries again
      setStatus('error');
      throw err instanceof Error ? err : new Error(String(err));
    },
  );
  return ready;
}

/** Entries that match what was typed (brand, generic, strength, form or NDA number), best first. */
export async function searchNda(query: string, limit = 8): Promise<NdaEntry[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  if (override) return override(q, limit);
  await loadNdaDictionary();
  return call<NdaEntry[]>({ kind: 'search', query: q, limit });
}

let allEntries: Promise<NdaEntry[]> | null = null;

/**
 * The whole register, decoded once in the worker and copied to the page once, for the invoice
 * reader's "did you mean" suggestions. Empty in tests that replace the worker with `setNdaSearchForTests`.
 */
export function loadAllNdaEntries(): Promise<NdaEntry[]> {
  if (override) return Promise.resolve([]);
  allEntries ??= loadNdaDictionary()
    .then(() => call<NdaEntry[]>({ kind: 'entries' }))
    .catch((err: unknown) => {
      allEntries = null;
      throw err instanceof Error ? err : new Error(String(err));
    });
  return allEntries;
}

/** Tests: replace the worker with an in-memory search. Pass null to restore. */
export function setNdaSearchForTests(search: Search | null): void {
  override = search;
  if (search) {
    info = { version: 'test', size: 0 };
    setStatus('ready');
  }
}

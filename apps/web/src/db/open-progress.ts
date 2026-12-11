import { useSyncExternalStore } from 'react';

/** How far the rebuild after an app update has got while the ledger opens (review #164, NIT 7). */
export interface OpenProgress {
  done: number;
  total: number;
}

let current: OpenProgress | null = null;
const listeners = new Set<() => void>();

export function setOpenProgress(progress: OpenProgress | null): void {
  current = progress;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOpenProgress(): OpenProgress | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );
}

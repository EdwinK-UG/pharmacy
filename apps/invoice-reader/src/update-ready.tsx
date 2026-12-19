import { useState, useSyncExternalStore } from 'react';

/**
 * A newer version of the reader that the browser has downloaded and is keeping ready.
 *
 * The reader keeps a copy of itself on the device so it opens offline. When the site has a newer
 * version, the browser downloads it but holds it back while any tab or installed window still uses
 * the old one, so without a word the old version could stay in use for days. main.tsx records the
 * waiting version here, and UpdateReadyBar offers to switch to it.
 */
type ApplyUpdate = (reloadPage?: boolean) => Promise<void>;

let waiting: ApplyUpdate | null = null;
const listeners = new Set<() => void>();

export function setUpdateWaiting(apply: ApplyUpdate | null): void {
  waiting = apply;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const isWaiting = (): boolean => waiting !== null;

export function UpdateReadyBar() {
  const ready = useSyncExternalStore(subscribe, isWaiting, () => false);
  const [later, setLater] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!ready || later) return null;
  return (
    <div
      role="status"
      data-testid="update-ready"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-slate-200 bg-white px-4 py-3 shadow-lg"
    >
      <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-800">
          A new version of the reader is ready. Save or export the invoice you are on first.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded-md px-3 py-2 text-sm text-slate-700 hover:bg-slate-100"
            onClick={() => setLater(true)}
          >
            Later
          </button>
          <button
            type="button"
            disabled={busy}
            className="rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            onClick={() => {
              setBusy(true);
              void waiting?.(true).finally(() => setBusy(false));
            }}
          >
            {busy ? 'Reloading...' : 'Reload'}
          </button>
        </div>
      </div>
    </div>
  );
}

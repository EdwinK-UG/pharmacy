import { useOpenProgress } from './open-progress.js';

/** Shown under "Opening the ledger…" while an update rebuilds the records; nothing otherwise. */
export function OpenProgressLine() {
  const progress = useOpenProgress();
  if (!progress || progress.total <= 0) return null;
  return (
    <div className="mt-3 w-56 space-y-1" data-testid="ledger-open-progress">
      <p className="text-xs">Updating your records after the app update</p>
      <progress className="h-2 w-full" max={progress.total} value={progress.done} />
      <p className="text-xs">{Math.floor((100 * progress.done) / progress.total)}%</p>
    </div>
  );
}

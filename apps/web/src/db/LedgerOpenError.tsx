/** Part of the desktop app's message when another DawaTill holds the ledger (db.rs ALREADY_OPEN). */
const ALREADY_OPEN_PREFIX = 'DawaTill is already open on this computer';

export function LedgerOpenError({ detail }: { detail: string }) {
  if (detail.includes(ALREADY_OPEN_PREFIX)) {
    // Not a private window: another DawaTill has the data. Say that, and let the owner try again
    // once it is closed (PR #169 review).
    return (
      <div role="alert" className="ds-fullscreen space-y-3 p-6 text-st-expired-ink">
        <p>{detail.slice(detail.indexOf(ALREADY_OPEN_PREFIX))}</p>
        <button
          type="button"
          data-testid="ledger-open-retry"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white"
        >
          Try again
        </button>
      </div>
    );
  }
  return (
    <div role="alert" className="ds-fullscreen space-y-2 p-6 text-st-expired-ink">
      <p>
        DawaTill could not store data in this window. Private or Incognito windows can't keep the
        pharmacy's data. Open DawaTill in a normal window.
      </p>
      <p className="text-xs text-fg-3">{detail}</p>
    </div>
  );
}

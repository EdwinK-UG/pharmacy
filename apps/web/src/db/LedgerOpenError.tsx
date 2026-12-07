export function LedgerOpenError({ detail }: { detail: string }) {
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

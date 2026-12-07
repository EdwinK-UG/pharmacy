import { useEffect } from 'react';
import { getSyncService, onRemoteChanges } from '../sync/service.js';
import { Button } from '../ui/components.js';

/**
 * Shown in place of first-run setup on a device that joined a pharmacy whose users have not arrived
 * yet (join-guard.ts): it must not make a second owner. It checks again whenever other devices'
 * changes land, and on "Try again".
 */
export function AwaitingPharmacyData({ onRetry }: { onRetry: () => Promise<void> }) {
  useEffect(() => onRemoteChanges(() => void onRetry()), [onRetry]);
  return (
    <div className="ds-fullscreen flex items-center justify-center p-4">
      <div
        className="ds-card w-full max-w-md space-y-3 p-6 text-sm text-fg-2"
        data-testid="awaiting-pharmacy-data"
      >
        <h1 className="text-lg font-semibold text-fg-1">
          This device has not got the pharmacy&rsquo;s data yet
        </h1>
        <p>
          Its users, products and sales come from the pharmacy&rsquo;s other devices. Keep it
          online, make sure another device of the pharmacy is online with DawaTill open, then try
          again.
        </p>
        <Button
          data-testid="awaiting-pharmacy-data-retry"
          onClick={() =>
            void (async () => {
              await getSyncService()?.run();
              await onRetry();
            })()
          }
        >
          Try again
        </Button>
      </div>
    </div>
  );
}

/**
 * A newer device asked to remove an older one (ADR-026): removed after 24 hours unless cancelled.
 * The older device shows this banner on every screen; Cancel needs the owner PIN.
 */
import type { RemovalRequestInfo } from '@dawa/sync';
import { useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getDeviceKeys } from '../licence/device.js';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { Banner, Button, Modal } from '../ui/components.js';
import { cancelWithOwnerPin, requestForThisDevice } from './removal-requests.js';
import { getSyncService, useSyncStatus } from './service.js';

const time = (ms: number) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' });

/** The banner's words (kept short): who asked, and when it happens unless cancelled. */
export function RemovalRequestNotice({
  request,
  onCancel,
}: {
  request: RemovalRequestInfo;
  onCancel: () => void;
}) {
  return (
    <Banner tone="expired" data-testid="removal-request-banner">
      <span>
        {request.by} asked to remove this device. It will be removed after {time(request.until)}{' '}
        unless you cancel.
      </span>
      <Button size="sm" className="ml-2" data-testid="removal-request-cancel" onClick={onCancel}>
        Cancel
      </Button>
    </Banner>
  );
}

export function RemovalRequestBanner() {
  const { deviceId } = useLicence();
  const sync = useSyncStatus();
  const [cancelling, setCancelling] = useState<RemovalRequestInfo | null>(null);
  const mine = requestForThisDevice(sync.removalRequests, deviceId, getDeviceKeys().publicKeyHex);
  // The dialog stays open after a cancel (the banner itself goes at once).
  if (!mine && !cancelling) return null;
  return (
    <>
      {mine && <RemovalRequestNotice request={mine} onCancel={() => setCancelling(mine)} />}
      {cancelling && (
        <CancelRemovalModal request={cancelling} onClose={() => setCancelling(null)} />
      )}
    </>
  );
}

/** Cancel a pending removal with the owner PIN (any owner: the signed-in user may be staff). */
export function CancelRemovalModal({
  request,
  onClose,
}: {
  request: RemovalRequestInfo;
  onClose: () => void;
}) {
  const auth = useAuth();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const cancel = async () => {
    setBusy(true);
    setError(null);
    try {
      const service = getSyncService();
      if (!service) throw new Error('Sync is not running on this device. Connect and try again.');
      const { bus } = await getAppLedger();
      const outcome = await cancelWithOwnerPin({
        auth,
        cancel: (id) => service.cancelRemovalRequest(id),
        dispatch: (cmd, ctx) => bus.dispatch(cmd as never, ctx),
        request,
        pin,
      });
      if (outcome === 'wrong_pin') {
        setPin('');
        setError('Wrong owner PIN.');
        return;
      }
      setDone(
        outcome === 'cancelled'
          ? `Cancelled. ${request.deviceId} stays.`
          : outcome === 'removed'
            ? `Too late: ${request.deviceId} was already removed.`
            : 'There was nothing to cancel: that request had lapsed or was already finished.',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label="Cancel the removal" size="sm" data-testid="cancel-removal-panel">
      <form
        className="space-y-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void cancel();
        }}
      >
        {done ? (
          <Banner tone="brand" data-testid="cancel-removal-done">
            {done}
          </Banner>
        ) : (
          <>
            <p className="text-fg-2">Enter the owner PIN to keep {request.deviceId}.</p>
            <input
              data-testid="cancel-removal-pin"
              type="password"
              inputMode="numeric"
              maxLength={6}
              placeholder="Owner PIN"
              autoComplete="off"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
              className="ds-input font-mono"
            />
          </>
        )}
        {error && <Banner tone="expired">{error}</Banner>}
        <div className="flex justify-end gap-2">
          {!done && (
            <Button
              type="submit"
              variant="primary"
              data-testid="cancel-removal-confirm"
              disabled={busy || pin.length < 4}
            >
              Cancel the removal
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      </form>
    </Modal>
  );
}

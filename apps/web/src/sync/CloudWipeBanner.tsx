/**
 * A wipe of the pharmacy's cloud copy waits 24 hours (ADR-026, Wipe). Every till shows this banner
 * on every screen meanwhile; Cancel needs the owner PIN.
 */
import { useState } from 'react';
import { useAuth } from '../auth/context.js';
import { Banner, Button, Modal } from '../ui/components.js';
import { cancelWipeWithOwnerPin, pendingWipeText } from './cloud-wipe.js';
import { getSyncService, useSyncStatus } from './service.js';

export function CloudWipeNotice({
  by,
  due,
  onCancel,
}: {
  by: string;
  due: number;
  onCancel: () => void;
}) {
  return (
    <Banner tone="expired" data-testid="cloud-wipe-banner">
      <span>{pendingWipeText(by, due)}</span>
      <Button size="sm" className="ml-2" data-testid="cloud-wipe-cancel" onClick={onCancel}>
        Cancel
      </Button>
    </Banner>
  );
}

export function CloudWipeBanner() {
  const sync = useSyncStatus();
  const [cancelling, setCancelling] = useState(false);
  const wipe = sync.pendingWipe;
  // The dialog stays open after a cancel (the banner itself goes at once).
  if (!wipe && !cancelling) return null;
  return (
    <>
      {wipe && <CloudWipeNotice by={wipe.by} due={wipe.due} onCancel={() => setCancelling(true)} />}
      {cancelling && <CancelWipeModal onClose={() => setCancelling(false)} />}
    </>
  );
}

function CancelWipeModal({ onClose }: { onClose: () => void }) {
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
      const outcome = await cancelWipeWithOwnerPin({
        auth,
        cancel: () => service.cancelWipe(),
        pin,
      });
      if (outcome === 'wrong_pin') {
        setPin('');
        setError('Wrong owner PIN.');
        return;
      }
      setDone(
        outcome === 'cancelled'
          ? 'Cancelled. The cloud copy stays.'
          : 'There was nothing to cancel: it was already cancelled or done.',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label="Cancel deleting the cloud copy" size="sm" data-testid="cancel-wipe-panel">
      <form
        className="space-y-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void cancel();
        }}
      >
        {done ? (
          <Banner tone="brand" data-testid="cancel-wipe-done">
            {done}
          </Banner>
        ) : (
          <>
            <p className="text-fg-2">Enter the owner PIN to keep the cloud copy.</p>
            <input
              data-testid="cancel-wipe-pin"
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
              data-testid="cancel-wipe-confirm"
              disabled={busy || pin.length < 4}
            >
              Keep the cloud copy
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

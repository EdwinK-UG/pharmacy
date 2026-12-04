/**
 * Runs sync for this device (ADR-025 §6), between the licence gate and the rest of the app.
 *
 * Sync starts when all of these hold: a licence verified for THIS device that includes cloud sync
 * (the staging test licence always does), this device's sync key for that licence, and a relay
 * (the cloud relay registers one). Otherwise the app works exactly as one device, as before.
 *
 * A device that is JOINING an existing pharmacy shows "Getting your pharmacy's data" until its first
 * full round finished: before that it has no users, and the app would otherwise offer first-run setup
 * (a second owner, a second catalogue) on a device that is about to receive the real ones.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { Banner, Button } from '../ui/components.js';
import { getRelayFactory, licenceIncludesSync } from './relay.js';
import {
  getSyncService,
  startSyncService,
  stopSyncService,
  useSyncStatus,
  unsyncableDeviceId,
} from './service.js';
import {
  fromB64url,
  loadSyncSecret,
  pendingJoin,
  saveSyncSecret,
  setPendingJoin,
} from './sync-key.js';

export function SyncProvider({ children }: { children: ReactNode }) {
  const { status } = useLicence();
  const [joining, setJoining] = useState(() => pendingJoin());
  const [problem, setProblem] = useState<string | null>(null);
  const sync = useSyncStatus();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const factory = getRelayFactory();
      // Pull works on a read-only (lapsed) licence too: data is never held hostage.
      if (!factory || !status?.licenceId) return;
      const handle = await getAppLedger();
      const readout = await handle.bus.readLicence();
      const licence = readout?.licence;
      if (!licence || !licenceIncludesSync(licence)) return;
      // A join for THIS licence turns into this device's sync key now that the licence is installed.
      const join = pendingJoin();
      if (join && join.licenceId === licence.licenceId && !loadSyncSecret(licence.licenceId)) {
        saveSyncSecret({ key: join.key, licenceId: join.licenceId });
      }
      const secret = loadSyncSecret(licence.licenceId);
      if (!secret) return;
      const refusal = unsyncableDeviceId(handle.deviceId);
      if (refusal) {
        setProblem(refusal);
        return;
      }
      const relay = await factory({
        deviceId: handle.deviceId,
        licence,
        licenceJson: JSON.stringify(licence),
        syncKey: fromB64url(secret.key),
      });
      if (cancelled) return;
      startSyncService({ db: handle.db, bus: handle.bus, deviceId: handle.deviceId, relay });
    })().catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      stopSyncService();
    };
    // Restart when the licence changes (a new revision, a renewal).
  }, [status?.licenceId, status?.state, status?.canWrite]);

  // The join is finished once a round completed with nothing blocking it.
  useEffect(() => {
    if (joining && sync.state === 'idle' && sync.lastSyncedAt !== null && !sync.block) {
      setPendingJoin(null);
      setJoining(null);
    }
  }, [joining, sync.state, sync.lastSyncedAt, sync.block]);

  if (!joining) return <>{children}</>;
  return (
    <div className="ds-fullscreen flex items-center justify-center p-4">
      <div className="w-full max-w-md space-y-4" data-testid="join-catch-up">
        <h1 className="text-lg font-semibold text-fg-1">
          Getting {joining.pharmacy || 'your pharmacy'}&rsquo;s data
        </h1>
        <p className="text-sm text-fg-2">
          This device is joining the pharmacy. It is downloading the products, stock, sales and
          users from your other devices. Keep it online and the app open.
        </p>
        {sync.state === 'off' ? (
          <Banner tone="brand">Starting&hellip;</Banner>
        ) : (
          <p className="text-sm text-fg-2" data-testid="join-progress" role="status">
            {sync.offline
              ? 'No internet. It continues when this device is online.'
              : `${String(sync.received)} changes received so far…`}
          </p>
        )}
        {(problem ?? sync.block) && (
          <Banner tone="expired">{problem ?? sync.block?.message}</Banner>
        )}
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => void getSyncService()?.run()}>
            Try again now
          </Button>
          <Button
            variant="ghost"
            data-testid="cancel-join"
            onClick={() => {
              setPendingJoin(null);
              setJoining(null);
            }}
          >
            Use this device on its own
          </Button>
        </div>
      </div>
    </div>
  );
}

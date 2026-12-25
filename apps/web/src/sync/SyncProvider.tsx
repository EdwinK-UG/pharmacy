import { isAndroidShell } from '../android-shell.js';
import { flushDeviceSecrets } from '../sync/device-secrets.js';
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
import { readStoredLicence } from '@dawa/core';
import { useEffect, useState, type ReactNode } from 'react';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { Banner, Button } from '../ui/components.js';
import { getRelayFactory, licenceIncludesSync } from './relay.js';
import { setJoiningActivity } from './activity.js';
import { refreshContested } from './contested.js';
import { isHistoryProgress } from './history-status.js';
import { countJoinChanges, joinRoundComplete } from './join-progress.js';
import { phoneLinkBase, PRODUCTION_APP_ORIGIN, STAGING_APP_ORIGIN } from '../phone-link/mode.js';
import { isTauriRuntime } from '../pwa.js';
import { relayBaseUrl } from '../phone-link/relay-url.js';
import { onLanSettingsChanged } from './lan/lan-link.js';
import {
  startLanService,
  stopLanService,
  useLanStatus,
  type LanContext,
} from './lan/lan-service.js';
import {
  getSyncService,
  notifyRemoteChanges,
  onRemoteChanges,
  startSyncService,
  stopSyncService,
  useSyncStatus,
  unsyncableDeviceId,
} from './service.js';
import {
  onSyncSecretChanged,
  fromB64url,
  loadSyncSecret,
  toB64url,
  pendingJoin,
  saveSyncSecret,
  setPendingJoin,
} from './sync-key.js';
import { JoinRefusalBanner } from './JoinRefusal.js';

export function SyncProvider({ children }: { children: ReactNode }) {
  const { status, install } = useLicence();
  const [secretVersion, setSecretVersion] = useState(0);
  // A newer licence revision installed by sync itself (same id and state): restart with it.
  const [licenceVersion, setLicenceVersion] = useState(0);
  // What the local network needs once cloud sync is set up (ADR-027), and a counter for its
  // settings (a hub code scanned, the hub switched on or off): those restart it, not the cloud.
  const [lanCtx, setLanCtx] = useState<LanContext | null>(null);
  const [lanVersion, setLanVersion] = useState(0);
  const [joining, setJoining] = useState(() => pendingJoin());
  const [problem, setProblem] = useState<string | null>(null);
  const sync = useSyncStatus();
  const lan = useLanStatus();
  const checkingHistory = isHistoryProgress(sync.block);
  const catchUpProblem = (checkingHistory ? null : sync.block?.message) ?? problem ?? lan.problem;
  const catchUpProgress = (checkingHistory ? sync.block?.message : null) ?? lan.historyProgress;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Pull works on a read-only (lapsed) licence too: data is never held hostage.
      if (!status?.licenceId) return;
      // The cloud relay is loaded only on a device that may sync (its code is not in the till's
      // start-up bundle). Tests register their own first.
      const factory = getRelayFactory() ?? (await import('./cloud-relay.js')).createCloudRelay;
      const handle = await getAppLedger();
      const readout = await handle.bus.readLicence();
      const licence = readout?.licence;
      if (!licence || !licenceIncludesSync(licence)) return;
      // A join for THIS licence turns into this device's sync key now that the licence is installed.
      const join = pendingJoin();
      if (join && join.licenceId === licence.licenceId && !loadSyncSecret(licence.licenceId)) {
        saveSyncSecret({
          key: join.key,
          licenceId: join.licenceId,
          ...(join.historyReset ? { historyReset: join.historyReset } : {}),
        });
      }
      if (isAndroidShell()) await flushDeviceSecrets();
      const secret = loadSyncSecret(licence.licenceId);
      if (!secret) return;
      const refusal = unsyncableDeviceId(handle.deviceId);
      if (refusal) {
        setProblem(refusal);
        return;
      }
      // The licence exactly as installed: its signature is over those bytes.
      const stored = await readStoredLicence(handle.db);
      if (!stored) return;
      const { formerDevicesFromLedger } = await import('./cloud-relay.js');
      const former = await formerDevicesFromLedger(handle.db, licence, handle.trustedKeys);
      const relay = await factory({
        deviceId: handle.deviceId,
        licence,
        formerDevices: former,
        licenceJson: stored.rawJson,
        syncKey: fromB64url(secret.key),
        retiredKids: secret.retired ?? [],
        historyReset: secret.historyReset,
        // Joined by QR with this very key: what the pairing device knew of it (#131 review S4).
        ...(join?.removed && join.licenceId === licence.licenceId && join.key === secret.key
          ? { inheritedRemovals: join.removed }
          : {}),
        // The key changed (ADR-026, key handoff): kept before the transport goes on (the save is
        // synchronous); sync restarts with it. A failed save is said: on the next start this
        // device follows the handoff again and gets the same key.
        onRekey: (key, retired) => {
          if (
            !saveSyncSecret({
              key: toB64url(key),
              licenceId: licence.licenceId,
              retired,
              ...(secret.historyReset ? { historyReset: secret.historyReset } : {}),
            })
          ) {
            throw new Error('The new sync key could not be saved on this device.');
          }
          if (isAndroidShell()) return flushDeviceSecrets();
        },
      });
      if (cancelled) return;
      startSyncService({
        db: handle.db,
        bus: handle.bus,
        deviceId: handle.deviceId,
        relay,
        licence,
        licenceId: licence.licenceId,
        signed: licence,
        onOldLicence: async () => {
          // The cloud gives the newer revision to a till that proves it holds an older one (#88).
          const { fetchNewerLicence } = await import('./cloud-relay.js');
          const newer = await fetchNewerLicence({
            licenceId: licence.licenceId,
            deviceId: handle.deviceId,
            currentLicence: stored.rawJson,
            syncKey: secret.key,
          }).catch(() => null);
          if (!newer) {
            // No newer revision, but the ledger may since hold an older one listing a till that
            // was removed (its old batches still verify): start again with that list.
            const now = await formerDevicesFromLedger(handle.db, licence, handle.trustedKeys);
            if (now.length <= former.length) return false;
            setLicenceVersion((v) => v + 1);
            return true;
          }
          await install(newer);
          setLicenceVersion((v) => v + 1);
          return true;
        },
      });
      setLanCtx({
        db: handle.db,
        bus: handle.bus,
        deviceId: handle.deviceId,
        licence,
        licenceJson: stored.rawJson,
        syncKey: fromB64url(secret.key),
        // A hub's code signed under a key this device handed off from still names that hub; on a
        // key change this effect runs again (secretVersion), so the LAN restarts under the new key.
        retiredKids: secret.retired ?? [],
        historyReset: secret.historyReset,
        // The hub PC passes its tills' own pushes on to this cloud (ADR-027 §5).
        cloudBaseUrl: relayBaseUrl(),
        formerDevices: former,
        trustedKeys: handle.trustedKeys,
        allowTestLicence: __DAWA_TEST_MODE__,
        onRemoteChanges: notifyRemoteChanges,
        cloud: () => relay,
        installLicence: async (json) => {
          await install(json);
          setLicenceVersion((v) => v + 1);
        },
        // The link a phone opens: the web app's address, never the desktop shell's own origin.
        appOrigin: phoneLinkBase(
          window.location.origin,
          isTauriRuntime(),
          __DAWA_TEST_MODE__ ? STAGING_APP_ORIGIN : PRODUCTION_APP_ORIGIN,
        ),
      });
    })().catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      stopSyncService();
      setLanCtx(null);
    };
    // Restart when the licence changes (a new revision, a renewal).
  }, [status?.licenceId, status?.state, status?.canWrite, secretVersion, licenceVersion, install]);

  // Sync on the pharmacy's own network, when this PC is the hub or a hub's code was scanned
  // (ADR-027). It does nothing otherwise, and runs its own rounds beside the cloud's.
  useEffect(() => {
    if (!lanCtx) return;
    startLanService(lanCtx);
    return () => stopLanService();
  }, [lanCtx, lanVersion]);
  useEffect(() => onLanSettingsChanged(() => setLanVersion((v) => v + 1)), []);

  // Contested barcodes (the till warns on them): at start and whenever other devices' changes land.
  useEffect(() => {
    void refreshContested();
    return onRemoteChanges(() => void refreshContested());
  }, []);

  // The first "Add a device" on this device makes the sync key: start syncing at once.
  useEffect(() => onSyncSecretChanged(() => setSecretVersion((v) => v + 1)), []);

  useEffect(() => {
    setJoiningActivity(joining !== null);
    return () => setJoiningActivity(false);
  }, [joining]);

  // The join is finished once a round completed with nothing blocking it AND the pharmacy's users
  // are here. A round that brought nothing (the other devices not uploaded yet, an empty or refused
  // history) must not end it: with no users the app would offer to set up a second owner.
  const [nothingYet, setNothingYet] = useState(false);
  const [received, setReceived] = useState<number | null>(null);
  const roundComplete = joinRoundComplete(sync, lan);
  useEffect(() => {
    if (!joining) return;
    let cancelled = false;
    const read = () => {
      void (async () => {
        const { db, deviceId } = await getAppLedger();
        const count = await countJoinChanges(db, deviceId);
        if (!cancelled) setReceived((previous) => Math.max(previous ?? 0, count));
      })().catch(() => undefined);
    };
    read();
    const off = onRemoteChanges(read);
    return () => {
      cancelled = true;
      off();
    };
  }, [joining, sync.received]);

  useEffect(() => {
    if (!joining || !roundComplete) return;
    let cancelled = false;
    void (async () => {
      const handle = await getAppLedger();
      const user = await handle.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
      if (cancelled) return;
      if (user) {
        setPendingJoin(null);
        if (isAndroidShell()) await flushDeviceSecrets();
        if (!cancelled) setJoining(null);
      } else {
        setNothingYet(true);
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [joining, roundComplete, sync.lastSyncedAt, lan.lastSyncedAt]);

  if (!joining) {
    return (
      <>
        <JoinRefusalBanner />
        {children}
        {sync.replaying && (
          // The database is busy for a few seconds: nothing can be sold meanwhile, so say so
          // rather than let a scan hang (it only starts when no cart is open, ADR-025).
          <div
            role="status"
            data-testid="sync-replaying"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
          >
            <div
              className="ds-glass w-64 space-y-3 rounded-xl p-5 text-sm font-medium text-fg-1"
              data-level="3"
            >
              <p>Updating from other devices&hellip;</p>
              {sync.replayProgress && sync.replayProgress.total > 0 && (
                <>
                  <progress
                    className="h-2 w-full"
                    data-testid="sync-replay-progress"
                    max={sync.replayProgress.total}
                    value={sync.replayProgress.done}
                  />
                  <p className="text-xs font-normal text-fg-2">
                    {Math.floor((100 * sync.replayProgress.done) / sync.replayProgress.total)}%
                  </p>
                </>
              )}
            </div>
          </div>
        )}
      </>
    );
  }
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
            {sync.offline && !lan.connected
              ? 'No internet. It continues when this device is online.'
              : received === null
                ? 'Checking saved progress…'
                : `${String(received)} changes received so far…`}
          </p>
        )}
        {nothingYet && !catchUpProblem && !catchUpProgress && (
          <Banner tone="low" data-testid="join-nothing-yet">
            Nothing has arrived from the pharmacy yet. Make sure another of its devices is online
            with DawaTill open. This device keeps trying.
          </Banner>
        )}
        {catchUpProblem && <Banner tone="expired">{catchUpProblem}</Banner>}
        {!catchUpProblem && catchUpProgress && <Banner tone="brand">{catchUpProgress}</Banner>}
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => void getSyncService()?.run()}>
            Try again now
          </Button>
        </div>
      </div>
    </div>
  );
}

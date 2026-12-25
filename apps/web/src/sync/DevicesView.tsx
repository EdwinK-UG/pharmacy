import { isAndroidShell } from '../android-shell.js';
import { flushDeviceSecrets } from '../sync/device-secrets.js';
/**
 * Devices & sync (ADR-025 §6): how this device stands with the others, which devices the licence
 * lists, and "Add a phone or another computer".
 */
import {
  formatUgx,
  listSyncConflicts,
  saleReversalConflictDetails,
  ugx,
  wholesaleReturnConflictDetails,
} from '@dawa/core';
import { mayRemoveDevice, type Licence } from '@dawa/licensing';
import type { PairingStatus, RemovalRequestInfo } from '@dawa/sync';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { renderSVG } from 'uqr';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { phoneLinkBase, PRODUCTION_APP_ORIGIN, STAGING_APP_ORIGIN } from '../phone-link/mode.js';
import { isTauriRuntime } from '../pwa.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { Banner, Button, Modal } from '../ui/components.js';
import { PhoneJoin } from './PhoneJoin.js';
import { LocalNetworkCard } from './lan/LocalNetworkCard.js';
import { isHistoryProgress } from './history-status.js';
import { licenceIncludesSync } from './relay.js';
import {
  keyAfterRestoreText,
  notAppliedChangeText,
  notSignedChangeText,
  saleNumberConflictText,
  wholesaleReturnConflictText,
} from './conflict-text.js';
import { canChangeSyncKey } from './remove-device.js';
import { ChangeKeyModal, RemoveDeviceModal, RetireDeviceModal } from './RemoveDeviceModal.js';
import { CancelRemovalModal } from './RemovalRequestBanner.js';
import { describeSyncStatus, getSyncService, useSyncStatus } from './service.js';
import { useStorageSafety } from './storage.js';
import {
  ensureSyncSecret,
  joinUrl,
  loadSyncSecret,
  restartSync,
  type SyncSecret,
} from './sync-key.js';
import { actorId } from '../auth/session.js';
import { deviceStatusText, deviceSyncState, type DeviceSyncState } from './device-state.js';

interface DeviceRow {
  deviceId: string;
  pubKey: string;
  activatedAt: string | null;
  lastSeenMs: number | null;
  syncState: DeviceSyncState;
}

/** Wall time of the newest op a device wrote, from its HLC (`<13-digit ms>-...`). */
async function lastSeenByDevice(): Promise<Map<string, number>> {
  const { db } = await getAppLedger();
  const out = new Map<string, number>();
  let after = '';
  for (;;) {
    const next = await db
      .selectFrom('ops')
      .select('device_id')
      .where('device_id', '>', after)
      .orderBy('device_id', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!next) return out;
    const last = await db
      .selectFrom('ops')
      .select('hlc')
      .where('device_id', '=', next.device_id)
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst();
    const ms = Number(last?.hlc.slice(0, 13));
    if (Number.isFinite(ms)) out.set(next.device_id, ms);
    after = next.device_id;
  }
}

/** Open clashes in plain words (ADR-025 §2). */
async function describeConflicts(): Promise<string[]> {
  const { db } = await getAppLedger();
  const open = await listSyncConflicts(db);
  const name = async (id: string | null) =>
    id
      ? ((
          await db
            .selectFrom('products')
            .select('brand_name')
            .where('id', '=', id)
            .executeTakeFirst()
        )?.brand_name ?? id)
      : '?';
  const out: string[] = [];
  for (const c of open) {
    if (c.kind === 'barcode_code') {
      out.push(
        `Barcode ${c.code} was given to two products: ${await name(c.winner_product_id)} keeps it, and the till will not add it by scan until this is fixed. Give ${await name(c.loser_product_id)} its own barcode on the Products screen (or move the barcode to it).`,
      );
    } else if (c.kind === 'sale_reversal') {
      // One sale voided or refunded on two devices (R1-M1): stock and the books count it once.
      const d = await saleReversalConflictDetails(db, c);
      const done = (k: 'void' | 'refund') => (k === 'void' ? 'voided' : 'refunded');
      const how =
        d.first === d.second
          ? `${done(d.first)} on two devices`
          : `${done(d.first)} on one device and ${done(d.second)} on another`;
      out.push(
        `Sale ${d.saleNumber} was ${how} while they were offline. Only the first counts. If device ${c.device_id} also paid the customer ${formatUgx(ugx(d.uncountedCashUgx))}, its cash will be short by that much.`,
      );
    } else if (c.kind === 'wholesale_return') {
      // The same goods of an invoice taken back on two devices (ADR-031): goods kept, money once.
      out.push(
        wholesaleReturnConflictText(await wholesaleReturnConflictDetails(db, c), c.device_id),
      );
    } else if (c.kind === 'sale_number') {
      // Two sales given one number: the later one is kept under its own name.
      const later =
        (
          await db
            .selectFrom('sales')
            .select('number')
            .where('id', '=', c.loser_id)
            .executeTakeFirst()
        )?.number ?? c.code;
      out.push(saleNumberConflictText(c.code, later, c.device_id));
    } else if (
      c.kind === 'not_permitted' ||
      c.kind === 'not_signed' ||
      c.kind === 'signing_key_restored'
    ) {
      // A change from another device that this device did not apply (ADR-033, ADR-035), or a
      // signing key set after a restore (ADR-035).
      const who = c.winner_id
        ? ((
            await db
              .selectFrom('users')
              .select('display_name')
              .where('id', '=', c.winner_id)
              .executeTakeFirst()
          )?.display_name ?? 'a user')
        : 'a user';
      out.push(
        c.kind === 'not_permitted'
          ? notAppliedChangeText(c.code, who, c.device_id)
          : c.kind === 'not_signed'
            ? notSignedChangeText(c.code, who, c.device_id)
            : keyAfterRestoreText(who, c.device_id),
      );
    } else {
      out.push(
        `Two shelves were named ${c.code}. One kept it; the other is now called "${c.loser_id}": rename it.`,
      );
    }
  }
  return out;
}

/** A code shown here was tried by another device (#88): kept until the owner dismisses it. */
const CONTESTED_KEY = 'dawa.sync.contestedCode';
interface ContestedNote {
  at: string;
  claimedBy?: string;
}
function readContested(): ContestedNote | null {
  try {
    const raw = localStorage.getItem(CONTESTED_KEY);
    return raw ? (JSON.parse(raw) as ContestedNote) : null;
  } catch {
    return null;
  }
}
function writeContested(note: ContestedNote | null): void {
  try {
    if (note) localStorage.setItem(CONTESTED_KEY, JSON.stringify(note));
    else localStorage.removeItem(CONTESTED_KEY);
  } catch {
    // Private window: the warning shows only while the code is open.
  }
}

export function DevicesView() {
  const auth = useAuth();
  const { status, deviceId } = useLicence();
  const sync = useSyncStatus();
  const storage = useStorageSafety();
  const [licence, setLicence] = useState<Licence | null>(null);
  const [rows, setRows] = useState<DeviceRow[]>([]);
  const [adding, setAdding] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [contested, setContested] = useState<ContestedNote | null>(() => readContested());
  const onContested = useCallback(() => setContested(readContested()), []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    void (async () => {
      const { bus } = await getAppLedger();
      const l = (await bus.readLicence())?.licence ?? null;
      setLicence(l);
      setConflicts(await describeConflicts());
      const seen = await lastSeenByDevice();
      // Whether each device really got the pharmacy's data (its signed beacon on the relay).
      const beacons = (await getSyncService()?.beacons()) ?? null;
      const devices = l?.devices ?? [];
      const firstActivatedAt =
        devices
          .map((d) => d.activatedAt)
          .filter((at) => at !== null)
          .sort()[0] ?? null;
      const nowMs = Date.now();
      setRows(
        devices.map((d) => ({
          deviceId: d.deviceId,
          pubKey: d.pubKey,
          activatedAt: d.activatedAt,
          lastSeenMs: seen.get(d.deviceId) ?? null,
          syncState: deviceSyncState({
            deviceId: d.deviceId,
            activatedAt: d.activatedAt,
            firstActivatedAt,
            beacons,
            nowMs,
          }),
        })),
      );
    })();
  }, [status?.licenceId, sync.lastSyncedAt]);

  const available = licence !== null && licenceIncludesSync(licence);
  const [removing, setRemoving] = useState<DeviceRow | null>(null);
  const [cancelling, setCancelling] = useState<RemovalRequestInfo | null>(null);
  const [retiring, setRetiring] = useState(false);
  const [changingKey, setChangingKey] = useState(false);
  // Removing a device is the owner's (ADR-026); the command layer checks it again.
  const isOwner = auth.user?.role === 'owner' && sync.state !== 'off';
  // Devices the owner removed here or on another device: the cloud already blocks them.
  const removedHere = useMemo(
    () => new Map((getSyncService()?.removalNotices() ?? []).map((n) => [n.deviceId, n])),
    // Refreshed after each round (notices come with the pulled changes) and after a removal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sync.lastSyncedAt, removing],
  );
  const d = describeSyncStatus(sync, now);

  return (
    <div className="mx-auto max-w-3xl space-y-5 p-4" data-testid="devices-view">
      <header>
        <h2 className="text-lg font-semibold text-fg-1">Devices &amp; sync</h2>
        <p className="text-sm text-fg-2">
          Every device of the pharmacy works offline and keeps the same stock, sales, products and
          users once it is online again.
        </p>
      </header>
      {isAndroidShell() && licence && auth.user?.role === 'owner' && (
        <details className="ds-card space-y-2 p-4" data-testid="phone-join-settings">
          <summary className="font-semibold">Scan join code</summary>
          <PhoneJoin current={licence} />
        </details>
      )}

      <section className="ds-card space-y-2 p-4">
        <h3 className="text-sm font-semibold text-fg-1">This device</h3>
        <p className="text-sm" data-testid="sync-status-text">
          {d.label}
        </p>
        {sync.block && !isHistoryProgress(sync.block) && (
          <Banner tone="expired">{sync.block.message}</Banner>
        )}
        {sync.keyChangeWarning && (
          <Banner tone="expired" data-testid="key-change-warning">
            {sync.keyChangeWarning}
          </Banner>
        )}
        {sync.state !== 'off' && (
          <Button
            size="sm"
            variant="secondary"
            data-testid="sync-now"
            onClick={() => void getSyncService()?.runNow()}
          >
            Sync now
          </Button>
        )}
        {storage.warning && (
          <Banner tone="low" data-testid="storage-warning">
            {storage.warning}
          </Banner>
        )}
        <p className="text-xs text-fg-3">Device id: {deviceId ?? '…'}</p>
        {isOwner &&
          auth.can('settings.manage') &&
          available &&
          licence &&
          licence.devices.length > 1 && (
            <Button
              size="sm"
              variant="secondary"
              data-testid="retire-device"
              onClick={() => setRetiring(true)}
            >
              Retire this device
            </Button>
          )}
        {isOwner && available && licence && canChangeSyncKey(licence) && (
          <Button
            size="sm"
            variant="secondary"
            data-testid="change-sync-key"
            onClick={() => setChangingKey(true)}
          >
            Change the sync key
          </Button>
        )}
        {sync.offline && sync.detail && (
          <p className="text-xs text-fg-3" data-testid="sync-detail">
            Last error: {sync.detail}
          </p>
        )}
      </section>

      {available &&
        (isAndroidShell() && !loadSyncSecret(licence.licenceId) ? (
          <p className="ds-card p-4 text-sm text-fg-2">
            Join the pharmacy first. Then use Local network to connect to the PC over Wi-Fi.
          </p>
        ) : (
          <LocalNetworkCard />
        ))}

      {contested && (
        <Banner tone="expired" data-testid="sync-contested-code">
          <p>
            On {new Date(contested.at).toLocaleString()} another device tried a code shown here
            {contested.claimedBy ? (
              <>
                {' '}
                (it had been scanned by <span className="font-mono">{contested.claimedBy}</span>)
              </>
            ) : null}
            . Someone may have photographed the screen. Ask DawaTill to change the pharmacy&rsquo;s
            sync key (Change the sync key, above) once the devices you want are added.
          </p>
          <Button
            size="sm"
            className="mt-2"
            data-testid="sync-contested-dismiss"
            onClick={() => {
              writeContested(null);
              setContested(null);
            }}
          >
            Done, the key was changed
          </Button>
        </Banner>
      )}

      {conflicts.length > 0 && (
        <section className="ds-card space-y-2 p-4" data-testid="sync-conflicts">
          <h3 className="text-sm font-semibold text-fg-1">Needs attention</h3>
          <p className="text-xs text-fg-2">
            Two devices made the same change differently while offline. The first one was kept;
            check each item below.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {conflicts.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="ds-card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-fg-1">
            Devices on this licence ({rows.length} of {licence?.seats ?? '?'} seats)
          </h3>
          {auth.can('settings.manage') && (
            <Button size="sm" data-testid="add-device" onClick={() => setAdding(true)}>
              Add a phone or another computer
            </Button>
          )}
        </div>
        <ul className="divide-y divide-border-1 text-sm">
          {rows.map((r) => (
            <li key={r.deviceId} className="flex flex-wrap justify-between gap-2 py-2">
              <span className="font-mono text-xs">
                {r.deviceId}
                {r.deviceId === deviceId ? ' (this device)' : ''}
              </span>
              <span
                className="text-xs text-fg-3"
                data-testid={`device-${removedHere.has(r.deviceId) ? 'removed' : 'state'}-${r.deviceId}`}
              >
                {deviceStatusText(
                  r.syncState,
                  r.deviceId === deviceId,
                  removedHere.has(r.deviceId),
                  r.lastSeenMs,
                )}
              </span>
              {(() => {
                const req = sync.removalRequests.find(
                  (q) => q.deviceId === r.deviceId && q.pubKey === r.pubKey,
                );
                return req && !removedHere.has(r.deviceId) ? (
                  <span
                    className="flex w-full flex-wrap items-center gap-2 text-xs text-fg-2"
                    data-testid={`removal-requested-${r.deviceId}`}
                  >
                    {req.by} asked to remove it: removed after{' '}
                    {new Date(req.until).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' })}{' '}
                    unless cancelled.
                    <Button size="sm" variant="secondary" onClick={() => setCancelling(req)}>
                      Cancel
                    </Button>
                  </span>
                ) : null;
              })()}
              {!removedHere.has(r.deviceId) && sync.removalProblems[r.deviceId] && (
                <span
                  className="w-full text-xs text-st-expired-ink"
                  data-testid={`removal-problem-${r.deviceId}`}
                >
                  Could not remove it: {sync.removalProblems[r.deviceId]}
                </span>
              )}
              {!removedHere.has(r.deviceId) &&
                isOwner &&
                licence &&
                r.deviceId !== deviceId &&
                deviceId &&
                !sync.removalRequests.some((q) => q.deviceId === r.deviceId) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`remove-device-${r.deviceId}`}
                    onClick={() => setRemoving(r)}
                  >
                    Remove this device
                  </Button>
                )}
            </li>
          ))}
        </ul>
      </section>

      {changingKey && <ChangeKeyModal onClose={() => setChangingKey(false)} />}
      {removing && licence && (
        <RemoveDeviceModal
          licence={licence}
          target={removing}
          onClose={() => setRemoving(null)}
          // Added before this device: a request, removed after 24 hours unless cancelled.
          wait={!!deviceId && !mayRemoveDevice(licence, deviceId, removing, 'lost').ok}
        />
      )}
      {cancelling && (
        <CancelRemovalModal request={cancelling} onClose={() => setCancelling(null)} />
      )}
      {retiring && licence && deviceId && (
        <RetireDeviceModal
          licence={licence}
          deviceId={deviceId}
          onClose={() => setRetiring(false)}
        />
      )}
      {adding && licence && (
        <AddDeviceModal
          licence={licence}
          available={available}
          fromDevice={deviceId ?? ''}
          onClose={() => setAdding(false)}
          onContested={onContested}
        />
      )}
    </div>
  );
}

/** How long the add-device code is shown: the cloud's pairing token lasts as long (ADR-026). */
const PAIRING_SHOW_MS = 10 * 60_000;
/** How often the PC asks what became of the code it shows. */
const PAIRING_POLL_MS = 5_000;

function AddDeviceModal({
  licence,
  available,
  fromDevice,
  onClose,
  onContested,
}: {
  licence: Licence;
  available: boolean;
  fromDevice: string;
  onClose: () => void;
  /** Another device tried the code: the page shows the stored warning too. */
  onContested: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<SyncSecret | null>(null);
  // The cloud hands the new device its licence only with a pairing token this PC registered
  // (ADR-026): single-use and short-lived, so the code is hidden again when it expires.
  const [pairing, setPairing] = useState<string | null | 'none'>(null);
  // What this device knows the current key keeps out: the new device owes no key change for those
  // (#131 review S4).
  const [removed, setRemoved] = useState<string[]>([]);
  const [expired, setExpired] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    setExpired(false);
    setPairing(null);
    void (async () => {
      const { bus, deviceId } = await getAppLedger();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
      };
      const shown = (keyCreated: boolean, pairingIssued: boolean) => ({
        type: 'sync.device_code_shown' as const,
        payload: { shownAt: new Date().toISOString(), keyCreated, pairingIssued },
      });
      // Allowed in the command layer before the key or a token is made (#88), then recorded.
      try {
        await bus.assertMayDispatch(shown(false, false), ctx);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        return;
      }
      let made: SyncSecret;
      const keyCreated = !loadSyncSecret(licence.licenceId);
      try {
        made = ensureSyncSecret(licence.licenceId);
        if (isAndroidShell()) await flushDeviceSecrets();
        if (!cancelled) setSecret(made);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        return;
      }
      // Sync starts when the key is first made, so wait a moment for it.
      let token: string | null = null;
      const until = Date.now() + 15_000;
      while (!cancelled && !token && Date.now() < until) {
        const service = getSyncService();
        if (service) {
          try {
            token = await service.createPairingToken();
          } catch {
            // offline or refused: try again until the time is up
          }
        }
        if (!token) await new Promise((r) => setTimeout(r, 1_000));
      }
      // Showing the code is audited (#88): if the record cannot be written, it is not shown.
      try {
        await bus.dispatch(shown(keyCreated, token !== null), ctx);
      } catch (e) {
        if (!cancelled) {
          setError(
            `The code was not shown because showing it could not be recorded: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        return;
      }
      if (cancelled) return;
      setRemoved((await getSyncService()?.keyRemovals()) ?? []);
      if (cancelled) return;
      setPairing(token ?? 'none');
      // Hidden again when the token expires: a photo of the screen is no use after that.
      window.setTimeout(() => {
        if (!cancelled) setExpired(true);
      }, PAIRING_SHOW_MS);
    })();
    return () => {
      cancelled = true;
    };
  }, [available, licence.licenceId, attempt]);
  // While the code is up, ask the cloud what became of it (#88): once a device has claimed it the
  // code is hidden, and if another device tried it too, the owner is warned.
  const contestedSeen = useRef<{ refused: number; at: string } | null>(null);
  const [claim, setClaim] = useState<PairingStatus | null>(null);
  useEffect(() => {
    setClaim(null);
    contestedSeen.current = null;
    if (typeof pairing !== 'string' || pairing === 'none') return;
    let stop = false;
    const check = async () => {
      const status = await getSyncService()
        ?.pairingStatus(pairing)
        .catch(() => null);
      if (!stop && status) setClaim(status);
    };
    void check();
    const timer = window.setInterval(() => void check(), PAIRING_POLL_MS);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [pairing]);
  const claimed = claim !== null && (claim.state === 'claimed' || claim.state === 'used');
  // Kept beyond this dialog: the owner may close it before reading the warning. Written only when
  // more attempts are seen (not on every poll), with the time first seen: a dismissal sticks
  // unless someone tries the code again.
  useEffect(() => {
    if (!claim || claim.refused <= (contestedSeen.current?.refused ?? 0)) return;
    const at = contestedSeen.current?.at ?? new Date().toISOString();
    contestedSeen.current = { refused: claim.refused, at };
    writeContested({ at, ...(claim.device ? { claimedBy: claim.device } : {}) });
    onContested();
  }, [claim, onContested]);
  // TEST builds (staging): the test licence's key is public, so this PC adds the device that
  // claimed its code to the test licence itself, in place of the vendor, and hands the new
  // revision to the cloud for the device to fetch (ADR-016). Never on a real licence.
  const { install } = useLicence();
  const testJoined = useRef<string | null>(null);
  useEffect(() => {
    if (!__DAWA_TEST_MODE__ || claim?.state !== 'claimed' || !claim.device || !claim.pubKey) return;
    if (!secret || testJoined.current === `${claim.device}|${claim.pubKey}`) return;
    testJoined.current = `${claim.device}|${claim.pubKey}`;
    const device = { deviceId: claim.device, pubKey: claim.pubKey };
    void (async () => {
      const { joinTestDevice } = await import('./test-join.js');
      const { postLicenceRevision } = await import('./cloud-relay.js');
      const outcome = await joinTestDevice({
        current: licence,
        device,
        nowMs: Date.now(),
        install,
        post: (json) =>
          postLicenceRevision({
            licenceJson: json,
            licenceId: licence.licenceId,
            syncKey: secret.key,
          }),
      });
      // Restart on a retried hand-over too: the licence was installed on an earlier try whose
      // hand-over failed, so sync is still running on the old revision.
      if (outcome !== 'not-test') restartSync();
    })().catch((e: unknown) => {
      testJoined.current = null;
      setError(
        `Could not add the device to the test licence: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
  }, [claim, licence, secret, install]);
  const url = useMemo(() => {
    if (!secret || pairing === null || expired || claimed) return null;
    return joinUrl(
      phoneLinkBase(
        window.location.origin,
        isTauriRuntime(),
        __DAWA_TEST_MODE__ ? STAGING_APP_ORIGIN : PRODUCTION_APP_ORIGIN,
      ),
      {
        ...secret,
        fromDevice,
        pharmacy: getActiveTenantIdentity().tradingName,
        ...(pairing !== 'none' ? { pairing } : {}),
        ...(removed.length > 0 ? { removed } : {}),
      },
    );
  }, [secret, pairing, expired, claimed, fromDevice, removed]);
  // The device was added (the licence now lists one more): the code has done its job.
  const [devicesAtOpen] = useState(() => licence.devices.length);
  const added = licence.devices.length > devicesAtOpen;
  const shownUrl = added ? null : url;
  const qr = useMemo(
    () => (shownUrl ? renderSVG(shownUrl, { ecc: 'M', border: 2 }) : null),
    [shownUrl],
  );
  const seatsFree = licence.seats - licence.devices.length;

  return (
    <Modal label="Add a phone or another computer" size="sm" data-testid="add-device-panel">
      <div className="space-y-4">
        {!available ? (
          <Banner tone="low">
            Cloud sync is not part of this licence yet. Ask DawaTill to add it, then come back here.
          </Banner>
        ) : (
          <>
            {claim !== null && claim.refused > 0 && (
              <Banner tone="expired" data-testid="add-device-code-tried">
                Another device also tried to use this code. If only your own phone or computer
                scanned it, someone may have photographed the screen. They cannot join with it, but
                the code also carries the pharmacy&rsquo;s sync key: once your device is added, ask
                DawaTill to change the pharmacy&rsquo;s sync key.
              </Banner>
            )}
            {claimed && !added && (
              <p className="text-sm text-fg-2" data-testid="add-device-claimed">
                Scanned by device <span className="font-mono">{claim.device}</span>. Check the new
                device shows the same name on its screen. It joins once DawaTill adds it to the
                licence.
              </p>
            )}
            {added ? (
              <Banner tone="brand" data-testid="add-device-added">
                The new device is on the licence. It downloads the pharmacy&rsquo;s data now; this
                code is no longer shown.
              </Banner>
            ) : expired ? (
              <div className="space-y-2" data-testid="add-device-expired">
                <p className="text-sm text-fg-2">
                  This code has expired (it lasts 10 minutes and works once). Show a new one when
                  the device is ready to scan it.
                </p>
                <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
                  Show a new code
                </Button>
              </div>
            ) : (
              !url &&
              !error && (
                <p className="text-sm text-fg-2" data-testid="add-device-preparing">
                  Preparing the code&hellip;
                </p>
              )
            )}
            {pairing === 'none' && (
              <Banner tone="low" data-testid="add-device-offline">
                This computer could not reach the DawaTill cloud, so the new device cannot fetch its
                licence by itself: paste the licence there when DawaTill sends it.
              </Banner>
            )}
            {qr && (
              <div
                className="mx-auto w-60 rounded-lg bg-white p-2"
                role="img"
                aria-label="QR code to add a device"
                data-testid="add-device-qr"
                // uqr renders plain SVG from the address; no user input reaches it unescaped.
                dangerouslySetInnerHTML={{ __html: qr }}
              />
            )}
            <ol className="list-decimal space-y-1 pl-5 text-sm text-fg-2">
              <li>On the new phone or computer, scan this code with the camera.</li>
              <li>
                It shows its activation request. Press <strong>Send activation request</strong>{' '}
                there: DawaTill adds the device to your licence.
              </li>
              <li>
                When it is added, the device gets its licence and downloads the pharmacy&rsquo;s
                data. Then everyone signs in there with their usual PIN.
              </li>
            </ol>
            {seatsFree <= 0 && (
              <Banner tone="low">
                All {licence.seats} seats are in use. DawaTill can add a seat or remove an old
                device.
              </Banner>
            )}
            <details className="text-sm">
              <summary className="cursor-pointer text-fg-2">Cannot scan? Show the link</summary>
              <p className="mt-1 text-xs text-fg-3">
                Open this address on the new device. It holds the key: send it only to yourself,
                never to a group.
              </p>
              <textarea
                readOnly
                data-testid="add-device-link"
                aria-label="Link to add a device"
                value={shownUrl ?? ''}
                rows={3}
                onFocus={(e) => e.currentTarget.select()}
                className="mt-1 w-full rounded-lg border border-border-1 p-2 font-mono text-[11px] break-all"
              />
            </details>
            <Banner tone="brand">
              This code holds your pharmacy&rsquo;s sync key. Show it only to your own devices.
            </Banner>
          </>
        )}
        {error && <Banner tone="expired">{error}</Banner>}
        <div className="flex justify-end">
          <Button variant="secondary" onClick={onClose} data-testid="add-device-close">
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}

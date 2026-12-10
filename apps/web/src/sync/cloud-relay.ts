/**
 * The cloud relay for this device (ADR-025 §4, ADR-026): the Worker's per-pharmacy Durable Object,
 * end-to-end encrypted with the pharmacy's sync key. Registered at start-up; `SyncProvider` uses it
 * once a licence with cloud sync and the sync key are on this device.
 */
import { isScrubPlaceholder, readPatientScrubWitnesses } from '@dawa/core';
import {
  createDeviceProof,
  deviceKeyAgreement,
  REMOVAL_ASK_MAX_MS,
  REMOVAL_WAIT_MS,
  signRemovalAsk,
  signRemovalRequest,
  type RemovalAsk,
  verifyLicence,
  type Licence,
  type LicenceDevice,
} from '@dawa/licensing';
import {
  asOpRelay,
  createCloudTransport,
  deriveSyncKeys,
  erasureCompacted,
  ledgerScrub,
  newestErasure,
  fetchLicenceForDevice,
  lanProxyFetch,
  memoryStateStore,
  KEY_REMOVALS_STATE,
  newSyncKey,
  SYNC_KID_HEADER,
  SYNC_PATHS,
  opfsOrMemorySpool,
  sweepOpfsSpool,
  type ChainedSyncOp,
  type DeviceProofSigner,
  type HeadFinding,
  type OpRelay,
} from '@dawa/sync';
import type { HubRoute } from './lan/hub-route.js';
import { hasRemovedHistoryBound, ledgerHeads } from './heads.js';
import {
  noticeSaver,
  readTransportState,
  savedRemovalNotices,
  sendRemovalNotice,
  writeTransportState,
} from './remove-device.js';
import { getAppLedger } from '../db/client.js';
import { getDeviceKeys } from '../licence/device.js';
import { relayBaseUrl } from '../phone-link/relay-url.js';
import { quietForMs } from './activity.js';
import { setRelayFactory, type RelayContext } from './relay.js';
import { fromB64url } from './sync-key.js';
import type { LiveRelay } from './service.js';

export function signerFor(deviceId: string, licenceId: string): DeviceProofSigner {
  return (purpose, bind) =>
    Promise.resolve(
      createDeviceProof({
        deviceId,
        secretKeyHex: getDeviceKeys().secretKeyHex,
        licenceId,
        purpose,
        nowMs: Date.now(),
        bind,
      }),
    );
}

/** This device's own ops after `afterSeq`, as stored (the relay refills a gap it reports). */
async function readOwnOps(deviceId: string, afterSeq: number, limit: number) {
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('ops')
    .selectAll()
    .where('device_id', '=', deviceId)
    .where('seq', '>', afterSeq)
    .orderBy('seq', 'asc')
    .limit(limit)
    .execute();
  return rows.map(
    (r): ChainedSyncOp => ({
      id: r.id,
      tenantId: r.tenant_id,
      branchId: r.branch_id,
      deviceId: r.device_id,
      seq: r.seq,
      hlc: r.hlc,
      actorUserId: r.actor_user_id,
      approverUserId: r.approver_user_id,
      type: r.type,
      payload: JSON.parse(r.payload) as unknown,
      schemaVersion: r.schema_version,
      prevHash: r.prev_hash,
      hash: r.hash,
    }),
  );
}

/**
 * Devices listed by any licence revision this ledger has installed (the `licence.installed` ops,
 * from every device) but not by the current one: a till removed since. Its batches were signed
 * while it was listed, so they must still verify (ADR-026). The signed bound is checked against
 * this ledger separately. Each revision is checked against the trusted keys again.
 */
export async function formerDevicesFromLedger(
  db: Awaited<ReturnType<typeof getAppLedger>>['db'],
  current: Pick<Licence, 'devices' | 'licenceId' | 'removed'>,
  trustedKeys: readonly string[],
  allowTestLicence = __DAWA_TEST_MODE__,
): Promise<LicenceDevice[]> {
  const rows = await db
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'licence.installed')
    .execute();
  const listed = new Set(current.devices.map((d) => `${d.deviceId}|${d.pubKey}`));
  const out = new Map<string, LicenceDevice>();
  for (const r of rows) {
    let json: string;
    try {
      json = (JSON.parse(r.payload) as { licenceJson: string }).licenceJson;
    } catch {
      continue;
    }
    const v = verifyLicence(json, trustedKeys, { allowTestLicence });
    if (!v.ok || v.licence.licenceId !== current.licenceId) continue;
    for (const d of v.licence.devices) {
      const k = `${d.deviceId}|${d.pubKey}`;
      if (!listed.has(k)) out.set(k, d);
    }
  }
  return [...out.values()];
}

let swept = false;

export async function createCloudRelay(ctx: RelayContext): Promise<LiveRelay> {
  if (!swept) {
    swept = true;
    // Parts a crashed compaction left on disk (up to 256 MB) are deleted once per app start, when
    // sync starts; this skips itself while another tab is compacting (#98).
    void sweepOpfsSpool().catch(() => undefined);
  }
  const { db } = await getAppLedger();
  const memory = memoryStateStore();
  const kept = (key: string) => key === KEY_REMOVALS_STATE || key.startsWith('removed-history:');
  const transport = createCloudTransport({
    baseUrl: relayBaseUrl(),
    // Keep removed-history checkpoints and the current key's removal handoff across starts.
    state: {
      get: (key) => (kept(key) ? readTransportState(db, key) : memory.get(key)),
      set: (key, value) =>
        kept(key) ? writeTransportState(db, key, value) : memory.set(key, value),
    },
    // Bound: a browser refuses `fetch` called on another object ("Illegal invocation").
    fetch: (request) => fetch(request),
    webSocket: (url) => new WebSocket(url) as never,
    // Polling slows down on a device nobody is using (R2-P7).
    quietMs: () => quietForMs(),
    // A compaction or rekey buffers its parts on disk (OPFS), not in memory: the sealed history
    // can reach 256 MB (#98).
    spool: opfsOrMemorySpool,
  });
  await transport.init({
    // Removal notices verified before (ADR-026): enforced from the start; new ones are kept.
    savedNotices: await savedRemovalNotices(db).catch(() => []),
    onNotices: noticeSaver(db),
    syncKey: ctx.syncKey,
    licenceJson: ctx.licenceJson,
    licence: ctx.licence,
    deviceId: ctx.deviceId,
    signer: signerFor(ctx.deviceId, ctx.licence.licenceId),
    formerDevices: ctx.formerDevices ?? [],
    // The current revision's removal bounds: a removed key's ops beyond its bound are refused,
    // the same on every till (ADR-026).
    removedBounds: ctx.licence.removed ?? [],
    historyReset: ctx.historyReset,
    hasHistoryBound: (device, seq, hash) => hasRemovedHistoryBound(db, device, seq, hash),
    readHistoryErases: (opId) => readPatientScrubWitnesses(db, opId),
    readOwnOps: (afterSeq, limit) => readOwnOps(ctx.deviceId, afterSeq, limit),
    // An erased patient's upsert is stored as its placeholder (ADR-024): batches list it as
    // scrubbed, so the relay takes it in place of the original it recorded as erased.
    isScrubbed: (op) => op.type === 'patient.upserted' && isScrubPlaceholder(op.payload),
    // The key handoff (ADR-026, part c): the new key is wrapped to this device's own key.
    keyAgreement: (eph) => Promise.resolve(deviceKeyAgreement(getDeviceKeys().secretKeyHex, eph)),
    retiredKids: ctx.retiredKids ?? [],
    onRekey: (key) => ctx.onRekey?.(key, transport.retiredKids),
  });
  if (ctx.inheritedRemovals && ctx.inheritedRemovals.length > 0) {
    await transport.inheritKeyRemovals(ctx.inheritedRemovals).catch(() => undefined);
  }
  const relay = asOpRelay(transport);
  // The same relay reached through the hub PC (ADR-027 §5): a transport of its own, made once per
  // hub connection, that sends only this device's pushes over it. Nothing it is told is kept
  // (no notices saved, no key followed): its answers are provisional (P2).
  let viaHub: { connection: unknown; relay: Promise<Pick<OpRelay, 'relayId' | 'push'>> } | null =
    null;
  const throughHub = (route: HubRoute): Promise<Pick<OpRelay, 'relayId' | 'push'>> => {
    if (viaHub?.connection !== route.connection) {
      const made = (async () => {
        const proxied = createCloudTransport({
          baseUrl: relayBaseUrl(),
          state: memoryStateStore(),
          fetch: lanProxyFetch(route.hubDeviceId, route.connection),
          maxAttempts: 1,
          autoRetry: false,
        });
        await proxied.init({
          savedNotices: await savedRemovalNotices(db).catch(() => []),
          syncKey: ctx.syncKey,
          licenceJson: ctx.licenceJson,
          licence: ctx.licence,
          deviceId: ctx.deviceId,
          signer: signerFor(ctx.deviceId, ctx.licence.licenceId),
          formerDevices: ctx.formerDevices ?? [],
          removedBounds: ctx.licence.removed ?? [],
          historyReset: ctx.historyReset,
          readOwnOps: (afterSeq, limit) => readOwnOps(ctx.deviceId, afterSeq, limit),
          isScrubbed: (op) => op.type === 'patient.upserted' && isScrubPlaceholder(op.payload),
          retiredKids: ctx.retiredKids ?? [],
        });
        const r = asOpRelay(proxied);
        return { relayId: r.relayId, push: r.push };
      })();
      viaHub = { connection: route.connection, relay: made };
      made.catch(() => {
        if (viaHub?.relay === made) viaHub = null;
      });
    }
    return viaHub.relay;
  };
  return {
    throughHub,
    kind: relay.kind,
    // One log per pharmacy, Worker and sync key (ADR-026): the engine keeps its position per
    // relay id, so a new key or server starts from the beginning (ADR-025 §3).
    relayId: relay.relayId,
    push: (deviceId, ops) => relay.push(deviceId, ops),
    pull: (cursor, limit, options) => relay.pull(cursor, limit, options),
    // "Something new": the relay's socket, or a poll when there is none (ADR-026).
    subscribe: (onNew) => relay.subscribe(() => onNew()),
    createPairingToken: () => transport.createPairingToken(),
    checkHeads: async (): Promise<HeadFinding[]> => {
      // Compare first (it checks this till's last beacon was kept), then publish the new one.
      const beacons = await transport.readBeacons();
      const asked = beacons.flatMap((b) =>
        Object.entries(b.devices).map(([device, h]) => ({ device, seq: h.seq })),
      );
      const { db } = await getAppLedger();
      const local = await ledgerHeads(db, asked);
      const findings = await transport.compareBeacons(local);
      await transport.publishBeacon(local.view);
      return findings;
    },
    readBeacons: async () =>
      (await transport.readBeacons()).map((b) => ({
        deviceId: b.deviceId,
        at: b.at,
        holds: Object.entries(b.devices)
          .filter(([, h]) => h.seq > 0)
          .map(([d]) => d),
      })),
    pairingStatus: (token) => transport.pairingStatus(token),
    removeDevice: (target, reason, heads, wait) =>
      sendRemovalNotice({
        ...(wait ? { wait } : {}),
        transport,
        licenceId: ctx.licence.licenceId,
        by: ctx.deviceId,
        secretKeyHex: getDeviceKeys().secretKeyHex,
        target,
        reason,
        // Dated by the relay's clock: a till whose clock is wrong can still remove a device.
        now: () => transport.relayNow(),
        ...(heads?.own ? { own: heads.own } : {}),
        ...(heads?.localView !== undefined ? { localView: heads.localView } : {}),
      }),
    removalNotices: () => transport.removalNotices(),
    // The ask is signed here (owner PIN taken in the dialog); the target verifies it.
    askToSend: (target, reason, until, waitFrom, request) => {
      const now = transport.relayNow();
      return transport.askToSend(
        signRemovalAsk(
          {
            v: 1,
            kind: 'ask',
            licenceId: ctx.licence.licenceId,
            deviceId: target.deviceId,
            pubKey: target.pubKey,
            reason,
            by: ctx.deviceId,
            // After a 24-hour request: dated no earlier than its end, with the relay's stamp.
            at: new Date(
              waitFrom ? Math.max(now, Date.parse(waitFrom) + REMOVAL_WAIT_MS) : now,
            ).toISOString(),
            // `until` comes from this device's clock: keep its length, on the relay's.
            until: new Date(
              Math.min(now + Math.max(0, until - Date.now()), now + REMOVAL_ASK_MAX_MS),
            ).toISOString(),
            ...(waitFrom ? { waitFrom } : {}),
            ...(waitFrom && request !== undefined
              ? { request: request as RemovalAsk['request'] }
              : {}),
          },
          getDeviceKeys().secretKeyHex,
        ),
      );
    },
    removalStatus: (deviceId) => transport.removalStatus(deviceId),
    removalRequested: () => transport.removalRequested,
    noticesDatedAhead: () => transport.noticesDatedAhead,
    followRekey: () => transport.followRekey(),
    keyRemovals: () => transport.keyRemovals(),
    keyId: () => transport.kid,
    // A rekey is a compaction under a new key: every op goes through the ledger's scrub, so an
    // erased patient's original is never re-sealed and the relay records it as erased (R2-M2).
    rekey: async () => {
      const newest = await newestErasure(db);
      await transport.rekey(newSyncKey(), ledgerScrub(db));
      await erasureCompacted(db, newest);
    },
    compactErased: async () => {
      await transport.compact({ scrub: ledgerScrub(db) });
    },
    // Signed here (owner PIN taken in the dialog), bound to the licence, dated by the relay's
    // clock; the relay keeps it, and the notice that finishes it carries it.
    requestRemoval: (target, reason) =>
      transport.requestRemoval(
        signRemovalRequest(
          {
            v: 1,
            kind: 'request',
            licenceId: ctx.licence.licenceId,
            deviceId: target.deviceId,
            pubKey: target.pubKey,
            reason,
            by: ctx.deviceId,
            at: new Date(transport.relayNow()).toISOString(),
          },
          getDeviceKeys().secretKeyHex,
        ),
      ),
    cancelRemovalRequest: (deviceId) => transport.cancelRemovalRequest(deviceId),
    removalRequests: () => transport.removalRequests,
  };
}

/**
 * For a device joining a pharmacy: the newest licence revision the cloud holds, if it lists THIS
 * device (after the vendor added it). Null while it does not. The caller verifies and installs it.
 */
export async function fetchJoinLicence(input: {
  licenceId: string;
  deviceId: string;
  /** From the QR code (or the PC's own last one). */
  pairingToken: string;
  /** The pharmacy's sync key (base64url), for its key id. */
  syncKey: string;
}): Promise<string | null> {
  const { kid } = await deriveSyncKeys(fromB64url(input.syncKey), input.licenceId);
  return fetchLicenceForDevice({
    baseUrl: relayBaseUrl(),
    licenceId: input.licenceId,
    deviceId: input.deviceId,
    pairingToken: input.pairingToken,
    // The relay checks the request against this key before the code is claimed (#88).
    pubKey: getDeviceKeys().publicKeyHex,
    kid,
    signer: signerFor(input.deviceId, input.licenceId),
    fetch: (request) => fetch(request),
  });
}

/**
 * For a till whose licence the vendor re-issued (a device was added or removed): the newest
 * revision the cloud holds, fetched with this till's own (older) copy as proof (#88). Null when the
 * cloud has none newer that lists this device.
 */
export async function fetchNewerLicence(input: {
  licenceId: string;
  deviceId: string;
  /** The licence file as installed on this device. */
  currentLicence: string;
  /** The pharmacy's sync key (base64url), for its key id. */
  syncKey: string;
}): Promise<string | null> {
  const { kid } = await deriveSyncKeys(fromB64url(input.syncKey), input.licenceId);
  return fetchLicenceForDevice({
    baseUrl: relayBaseUrl(),
    licenceId: input.licenceId,
    deviceId: input.deviceId,
    currentLicence: input.currentLicence,
    kid,
    signer: signerFor(input.deviceId, input.licenceId),
    fetch: (request) => fetch(request),
  });
}

export function registerCloudRelay(): void {
  setRelayFactory(createCloudRelay);
}

/**
 * Hands a licence revision to the relay (`POST revision`): it keeps the newest it has seen, so a
 * joining device can fetch it. Used by TEST builds, whose PC re-signs the test licence with the
 * new device (ADR-016); a real licence is posted by the vendor's tool. Throws on a refusal.
 */
export async function postLicenceRevision(input: {
  licenceJson: string;
  licenceId: string;
  /** The pharmacy's sync key (base64url), for its key id: test licences are routed by it. */
  syncKey: string;
}): Promise<void> {
  const { kid } = await deriveSyncKeys(fromB64url(input.syncKey), input.licenceId);
  const res = await fetch(new URL(SYNC_PATHS.revision, relayBaseUrl()).toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SYNC_KID_HEADER]: kid },
    body: input.licenceJson,
  });
  if (!res.ok) throw new Error(`The cloud refused the licence revision (${String(res.status)})`);
}

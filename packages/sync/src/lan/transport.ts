/**
 * A till's side of the local relay (ADR-027 §3): the cloud transport, unchanged, signing v2 proofs
 * for the hub (its relay id and the channel's challenge) and talking over a channel; the relay
 * adapter the engine uses (push and pull only: beacons, tickets, removal, compaction, wipe and
 * rekey never go over the LAN); presenting removal notices to the hub; and comparing a relay's
 * heads with this till's own ledger.
 */
import { TEST_KEY_ID, TEST_LICENCE_ID, verifyLicence, type Licence } from '@dawa/licensing';
import type { OpRelay } from '../index.js';
import {
  memoryStateStore,
  relayIdOf,
  asOpRelay,
  createCloudTransport,
  SyncBatchError,
  type CloudSyncTransport,
  type SyncStateStore,
} from '../cloud/transport.js';
import {
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  toB64u,
  type HeadsResponse,
} from '../cloud/protocol.js';
import type { DeviceProofSigner } from '../cloud/crypto.js';
import { LAN_NOTICES_PATH, LAN_PROOF_PURPOSE, lanBaseUrl, lanRequestBinding } from './hub.js';
import type { LanConnection } from './webrtc.js';

export interface LanTransportInput {
  hubDeviceId: string;
  licenceId: string;
  kid: string;
  connection: Pick<LanConnection, 'fetch' | 'challenge' | 'fetchOn'>;
  historyState?: SyncStateStore;
}

/** The hub's relay id (what proofs must name), the same on every till and on the hub. */
export function lanRelayId(hubDeviceId: string, licenceId: string, kid: string): Promise<string> {
  return relayIdOf(lanBaseUrl(hubDeviceId), licenceId, kid);
}

/**
 * How a LAN relay's engine runs (ADR-027 §3): a new hub epoch keeps the projection checkpoint, and
 * a round stops starting relay calls after 60 s (a hub that answers slowly cannot hold it).
 */
export const LAN_ENGINE_OPTIONS = {
  discardCheckpointOnReset: false,
  roundTimeoutMs: 60_000,
} as const;

/**
 * The cloud transport for a hub: its own origin (so its own cursor), one attempt per request (the
 * next round tries again), and v2 proofs bound to the hub and the current channel's challenge.
 * The caller then `init`s it as for the cloud.
 */
export async function createLanTransport(input: LanTransportInput): Promise<CloudSyncTransport> {
  const relayId = await lanRelayId(input.hubDeviceId, input.licenceId, input.kid);
  // The challenge the request about to go was signed for: it goes on that channel or not at all.
  // One challenge serves every request on a channel (no per-request nonce, ADR-027 §4): a request
  // replayed on its own channel is one the till itself sent there, and each relay operation is
  // idempotent (a push already held answers `duplicate`; pull, held and heads only read; a notice
  // already held is not taken twice), so a replay changes nothing. On any other channel, or to
  // any other hub, the proof does not verify.
  let signedFor: string | null = null;
  const conn = input.connection;
  const memory = memoryStateStore();
  const state = (key: string) =>
    key.startsWith('removed-history:') ? (input.historyState ?? memory) : memory;
  return createCloudTransport({
    baseUrl: lanBaseUrl(input.hubDeviceId),
    state: { get: (key) => state(key).get(key), set: (key, value) => state(key).set(key, value) },
    fetch: (r) => (conn.fetchOn && signedFor !== null ? conn.fetchOn(signedFor, r) : conn.fetch(r)),
    maxAttempts: 1,
    autoRetry: false,
    // The hub's notice set is replaced on every page; never kept as global notices (M5/M7).
    replaceNotices: true,
    proof: {
      purpose: LAN_PROOF_PURPOSE,
      binding: async (method, pathAndQuery, body) => {
        signedFor = await conn.challenge();
        return lanRequestBinding(relayId, signedFor, method, pathAndQuery, body);
      },
    },
  });
}

/**
 * A newer revision of this till's licence that the hub served (ADR-027 §4: the cloud's "fetch the
 * newer revision" path, offline): returned only when it verifies under a trusted vendor key, is
 * this pharmacy's, and is newer than `current`. The app installs it and starts sync again.
 */
export function newerServedLicence(
  transport: Pick<CloudSyncTransport, 'servedLicence'>,
  input: {
    current: Pick<Licence, 'licenceId' | 'revision'>;
    /** This device and its current key: the newer licence must still list it so. */
    device: { deviceId: string; pubKey: string };
    trustedKeys: readonly string[];
    allowTestLicence?: boolean;
  },
): { json: string; licence: Licence } | null {
  const json = transport.servedLicence();
  if (!json) return null;
  const v = verifyLicence(json, input.trustedKeys, {
    allowTestLicence: input.allowTestLicence ?? false,
  });
  if (!v.ok) return null;
  // The test key signs only the public test licence (ADR-016), as the hub and the cloud check.
  if (v.keyId === TEST_KEY_ID && v.licence.licenceId !== TEST_LICENCE_ID) return null;
  if (v.licence.licenceId !== input.current.licenceId) return null;
  // One that drops this device (or lists another key for it) is not installed from the LAN: the
  // device would cut itself off on a hub's word; the cloud path decides that.
  if (
    !v.licence.devices.some(
      (d) => d.deviceId === input.device.deviceId && d.pubKey === input.device.pubKey,
    )
  ) {
    return null;
  }
  if (v.licence.revision <= input.current.revision) return null;
  return { json, licence: v.licence };
}

/**
 * The LAN relay would not take a removal this till holds as global, and serves that device's ops
 * past it (ADR-027 M9). A LAN status ("The local network did not take a removal"), not a sync
 * block: the till keeps syncing through the cloud.
 */
export class LanRemovalNotTakenError extends Error {
  constructor(readonly deviceIds: string[]) {
    super('The local network did not take a removal');
    this.name = 'LanRemovalNotTakenError';
  }
}

/** How long a notice the hub did not take waits before it is presented again. */
const PRESENT_AGAIN_MS = 60_000;

/**
 * The engine's view of a LAN relay: push and pull only (no `subscribe`: the channel's own head
 * notice wakes the till), under the transport kind `lan-hub`. Before it pulls it presents the
 * global notices the hub's last served set lacks (M9), so the hub drops what it holds past them.
 */
export function lanOpRelay(
  transport: CloudSyncTransport,
  now: () => number = () => Date.now(),
): OpRelay {
  const relay = asOpRelay(transport);
  const triedAt = new Map<string, number>();
  return {
    kind: 'lan-hub',
    get relayId() {
      return relay.relayId;
    },
    push: (deviceId, ops) => relay.push(deviceId, ops),
    pull: async (cursor, limit, options) => {
      const missing = transport.fixedNoticesMissingFromRelay();
      const t = now();
      const due = missing.filter((n) => {
        const at = triedAt.get(`${n.deviceId}|${n.pubKey}`);
        return at === undefined || t - at >= PRESENT_AGAIN_MS;
      });
      if (due.length > 0) {
        for (const n of due) triedAt.set(`${n.deviceId}|${n.pubKey}`, t);
        try {
          await transport.presentRemovalNotices(LAN_NOTICES_PATH, due);
        } catch {
          // Refused or rate-limited: the pull below says whether it matters.
        }
      }
      try {
        return await relay.pull(cursor, limit, options);
      } catch (e) {
        // A batch past a removal this till holds as global, on the LAN: the hub did not take or
        // enforce it. Always the LAN status, never a sync block (review M-1).
        if (e instanceof SyncBatchError && e.reason.code === 'beyond_removal') {
          // Only the device whose op went past a bound this till holds as global.
          const device = e.reason.deviceId;
          const relevant = transport.fixedNotices().filter((n) => n.deviceId === device);
          if (relevant.length > 0) {
            throw new LanRemovalNotTakenError([...new Set(relevant.map((n) => n.deviceId))]);
          }
        }
        throw e;
      }
    },
  };
}

/**
 * Presents this till's removal notices to the hub (ADR-027 §4, `POST notices`): the hub keeps them
 * provisional until the cloud confirms them. At most 16 a call.
 */
export async function presentNotices(
  input: LanTransportInput & {
    licenceJson: string;
    deviceId: string;
    signer: DeviceProofSigner;
  },
  notices: readonly unknown[],
): Promise<number> {
  const relayId = await lanRelayId(input.hubDeviceId, input.licenceId, input.kid);
  const body = new TextEncoder().encode(JSON.stringify({ notices: notices.slice(0, 16) }));
  const proof = await input.signer(
    LAN_PROOF_PURPOSE,
    await lanRequestBinding(
      relayId,
      await input.connection.challenge(),
      'POST',
      LAN_NOTICES_PATH,
      body,
    ),
  );
  const res = await input.connection.fetch(
    new Request(new URL(LAN_NOTICES_PATH, lanBaseUrl(input.hubDeviceId)).toString(), {
      method: 'POST',
      headers: {
        [SYNC_LICENCE_HEADER]: toB64u(new TextEncoder().encode(input.licenceJson)),
        [SYNC_DEVICE_HEADER]: proof,
        [SYNC_KID_HEADER]: input.kid,
        'content-type': 'application/json',
      },
      body,
    }),
  );
  if (!res.ok) throw new Error(`The local relay refused the notices (${String(res.status)})`);
  return ((await res.json()) as { accepted?: number }).accepted ?? 0;
}

export interface HeadMismatch {
  deviceId: string;
  seq: number;
  /** What the relay says is the hash at `seq`, and what this ledger holds there. */
  relayHash: string;
  ledgerHash: string;
}

/**
 * A relay's heads against this till's own ledger (ADR-027 §4, S18): for every device whose head
 * seq the ledger holds, the relay's hash must be the ledger's op hash there. A mismatch is a fork
 * (report it like a beacon `fork`). It catches heads that disagree with this till; it does NOT
 * catch a hub that consistently serves different tills different histories.
 */
export async function headsAgainstLedger(
  heads: Pick<HeadsResponse, 'devices' | 'hashes'>,
  ledgerHashAt: (deviceId: string, seq: number) => Promise<string | null>,
): Promise<HeadMismatch[]> {
  const out: HeadMismatch[] = [];
  for (const [deviceId, seq] of Object.entries(heads.devices)) {
    const relayHash = heads.hashes[deviceId];
    if (relayHash === undefined || seq <= 0) continue;
    const ledgerHash = await ledgerHashAt(deviceId, seq);
    if (ledgerHash !== null && ledgerHash !== relayHash) {
      out.push({ deviceId, seq, relayHash, ledgerHash });
    }
  }
  return out;
}

/**
 * A till's side of the local relay (ADR-027 §3): the cloud transport, unchanged, signing v2 proofs
 * for the hub (its relay id and the channel's challenge) and talking over a channel; the relay
 * adapter the engine uses (push and pull only: beacons, tickets, removal, compaction, wipe and
 * rekey never go over the LAN); presenting removal notices to the hub; and comparing a relay's
 * heads with this till's own ledger.
 */
import type { OpRelay } from '../index.js';
import {
  memoryStateStore,
  relayIdOf,
  asOpRelay,
  createCloudTransport,
  type CloudSyncTransport,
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
  connection: Pick<LanConnection, 'fetch' | 'challenge'>;
}

/** The hub's relay id (what proofs must name), the same on every till and on the hub. */
export function lanRelayId(hubDeviceId: string, licenceId: string, kid: string): Promise<string> {
  return relayIdOf(lanBaseUrl(hubDeviceId), licenceId, kid);
}

/**
 * The cloud transport for a hub: its own origin (so its own cursor), one attempt per request (the
 * next round tries again), and v2 proofs bound to the hub and the current channel's challenge.
 * The caller then `init`s it as for the cloud.
 */
export async function createLanTransport(input: LanTransportInput): Promise<CloudSyncTransport> {
  const relayId = await lanRelayId(input.hubDeviceId, input.licenceId, input.kid);
  return createCloudTransport({
    baseUrl: lanBaseUrl(input.hubDeviceId),
    state: memoryStateStore(),
    fetch: input.connection.fetch,
    maxAttempts: 1,
    autoRetry: false,
    // The hub's notice set is replaced on every page; never kept as global notices (M5/M7).
    replaceNotices: true,
    proof: {
      purpose: LAN_PROOF_PURPOSE,
      binding: async (method, pathAndQuery, body) =>
        lanRequestBinding(relayId, await input.connection.challenge(), method, pathAndQuery, body),
    },
  });
}

/**
 * The engine's view of a LAN relay: push and pull only (no `subscribe`: the channel's own head
 * notice wakes the till), under the transport kind `lan-hub`.
 */
export function lanOpRelay(transport: CloudSyncTransport): OpRelay {
  const relay = asOpRelay(transport);
  return {
    kind: 'lan-hub',
    get relayId() {
      return relay.relayId;
    },
    push: (deviceId, ops) => relay.push(deviceId, ops),
    pull: (cursor, limit, options) => relay.pull(cursor, limit, options),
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

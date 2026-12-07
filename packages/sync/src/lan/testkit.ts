/**
 * Test helpers for the local relay (ADR-027): a made-up pharmacy with an ephemeral vendor key (no
 * key material is ever committed), licensed devices, and cloud transports wired to a `LanHub`.
 */
import {
  createDeviceProof,
  generateDeviceKeyPair,
  generateKeyPair,
  issueLicence,
  signLicence,
  signRemovalNotice,
  type Licence,
  type LicenceDevice,
  type RemovalNotice,
} from '@dawa/licensing';
import { deriveSyncKeys, newSyncKey } from '../cloud/crypto.js';
import {
  createCloudTransport,
  memoryStateStore,
  type CloudInit,
  type CloudSyncTransport,
} from '../cloud/transport.js';
import {
  LAN_NOTICES_PATH,
  LAN_PROOF_PURPOSE,
  LanHub,
  lanBaseUrl,
  lanRequestBinding,
  memoryHubStore,
  memoryMarks,
  type LanHubOptions,
} from './hub.js';

/** A made-up pharmacy (TEST data only). */
export const LAN_TEST_TENANT = {
  legalName: 'TEST PHARMACY LIMITED',
  tradingName: 'Test Pharmacy',
  premisesLicenceNo: 'TEST/0001',
  address: 'Test Street',
  tin: null,
} as const;

export interface TestDevice {
  deviceId: string;
  publicKeyHex: string;
  secretKeyHex: string;
}

export interface TestPharmacy {
  vendor: { publicKeyHex: string; secretKeyHex: string };
  syncKey: Uint8Array;
  kid: string;
  devices: TestDevice[];
  /** The licence listing `devices`, at `revision`, with `extra` changes. */
  licence(opts?: {
    revision?: number;
    devices?: TestDevice[];
    features?: string[];
    validUntil?: string;
    licenceId?: string;
  }): Licence;
}

export async function testPharmacy(
  deviceIds: string[],
  licenceId = 'lic_LANTEST0001',
): Promise<TestPharmacy> {
  const vendor = generateKeyPair();
  const syncKey = newSyncKey();
  const { kid } = await deriveSyncKeys(syncKey, licenceId);
  const devices = deviceIds.map((deviceId) => ({ deviceId, ...generateDeviceKeyPair() }));
  const base = issueLicence(
    {
      licenceId,
      type: 'perpetual',
      tenant: { ...LAN_TEST_TENANT },
      licenceProfile: 'wholesale_and_retail',
      seats: 10,
      features: ['cloud-sync'],
      nowMs: Date.UTC(2026, 11, 1),
    },
    vendor.secretKeyHex,
  );
  return {
    vendor,
    syncKey,
    kid,
    devices,
    licence(opts = {}) {
      const { sig: _sig, ...body } = base;
      const listed: LicenceDevice[] = (opts.devices ?? devices).map((d) => ({
        deviceId: d.deviceId,
        pubKey: d.publicKeyHex,
        fingerprintHash: 'a'.repeat(64),
        activatedAt: '2026-12-01T08:00:00Z',
      }));
      return signLicence(
        {
          ...body,
          licenceId: opts.licenceId ?? body.licenceId,
          devices: listed,
          revision: opts.revision ?? 1,
          features: opts.features ?? body.features,
          ...(opts.validUntil
            ? { type: 'subscription' as const, validUntil: opts.validUntil, maintenanceUntil: null }
            : {}),
        },
        vendor.secretKeyHex,
      );
    },
  };
}

export function testHub(pharmacy: TestPharmacy, over: Partial<LanHubOptions> = {}): LanHub {
  return new LanHub({
    store: memoryHubStore(),
    marks: memoryMarks(),
    licenceId: pharmacy.licence().licenceId,
    kid: pharmacy.kid,
    hubDeviceId: 'pc-hub01',
    trustedKeys: [pharmacy.vendor.publicKeyHex],
    allowTestLicence: false,
    ...over,
  });
}

/**
 * A cloud transport whose requests go to `hub` as one channel carries them: one challenge for the
 * client's life, and v2 proofs bound to the hub's relay id and that challenge (ADR-027 §4).
 */
export async function lanClient(
  hub: LanHub,
  pharmacy: TestPharmacy,
  device: TestDevice,
  over: {
    licence?: Licence;
    syncKey?: Uint8Array;
    /** The device's clock, for its proofs (the hub must not care). */
    clock?: () => number;
    /** Sees each request before the hub (and may replace the hub's answer). */
    fetch?: (r: Request, send: (r: Request) => Promise<Response>) => Promise<Response>;
    /** Sign for this challenge, or this relay id, instead of the channel's (attack tests). */
    signChallenge?: string;
    signRelayId?: string;
    /** Sign the cloud's v1 binding instead (attack tests). */
    signV1?: boolean;
    baseUrl?: string;
    /** More of `init` (removal bounds, notices, the ledger's own ops). */
    init?: Partial<CloudInit>;
  } = {},
): Promise<CloudSyncTransport> {
  const licence = over.licence ?? pharmacy.licence();
  const challenge = hub.newChallenge();
  const relayId = over.signRelayId ?? (await hub.relayId());
  const send = (r: Request) => hub.handle(r, { challenge });
  const t = createCloudTransport({
    baseUrl: over.baseUrl ?? lanBaseUrl('pc-hub01'),
    state: memoryStateStore(),
    fetch: over.fetch ? (r) => over.fetch?.(r, send) ?? send(r) : send,
    sleep: () => Promise.resolve(),
    maxAttempts: 1,
    autoRetry: false,
    ...(over.signV1
      ? {}
      : {
          proof: {
            purpose: LAN_PROOF_PURPOSE,
            binding: (method: string, pq: string, body: Uint8Array) =>
              lanRequestBinding(relayId, over.signChallenge ?? challenge, method, pq, body),
          },
        }),
  });
  await t.init({
    syncKey: over.syncKey ?? pharmacy.syncKey,
    licenceJson: JSON.stringify(licence),
    licence,
    deviceId: device.deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: device.deviceId,
          secretKeyHex: device.secretKeyHex,
          licenceId: licence.licenceId,
          purpose,
          nowMs: (over.clock ?? Date.now)(),
          bind,
        }),
      ),
    ...over.init,
  });
  return t;
}

/** A removal notice of `target` signed by `by` (TEST keys). */
export function testNotice(
  ph: TestPharmacy,
  by: TestDevice,
  target: TestDevice,
  lastSeq: number,
  lastHash: string,
): RemovalNotice {
  return signRemovalNotice(
    {
      v: 1,
      licenceId: ph.licence().licenceId,
      deviceId: target.deviceId,
      pubKey: target.publicKeyHex,
      lastSeq,
      lastHash,
      reason: 'lost',
      by: by.deviceId,
      at: '2026-12-05T10:00:00Z',
    },
    by.secretKeyHex,
  );
}

/** Presents notices to the hub (`POST notices`) as `d`, as a till's LAN service does. */
export async function presentTo(
  hub: LanHub,
  ph: TestPharmacy,
  d: TestDevice,
  notices: unknown[],
): Promise<{ accepted: number }> {
  const t = await lanClient(hub, ph, d);
  const r = await (
    t as unknown as { send(m: string, p: string, b?: Uint8Array): Promise<Response> }
  ).send('POST', LAN_NOTICES_PATH, new TextEncoder().encode(JSON.stringify({ notices })));
  return (await r.json()) as { accepted: number };
}

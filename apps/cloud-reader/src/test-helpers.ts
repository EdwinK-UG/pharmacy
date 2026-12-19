import {
  createDeviceProof,
  generateDeviceKeyPair,
  generateKeyPair,
  keyIdOf,
  signLicence,
  type LicenceBody,
} from '@dawa/licensing';
import { DEVICE_PROOF_PURPOSE, requestBinding, type CloudReadKind } from '@dawa/cloud-reading';
import type { Deps } from './index.js';
import type { ProviderName, VisionProvider, VisionRequest, VisionResult } from './provider.js';
import { memoryUsageStore } from './usage.js';

export const NOW = Date.UTC(2026, 11, 4, 9, 0, 0);
export const vendor = generateKeyPair();
export const device = generateDeviceKeyPair();

export function licenceBody(over: Partial<LicenceBody> = {}): LicenceBody {
  return {
    v: 1,
    licenceId: 'lic_PILOTONE0001',
    type: 'perpetual',
    tenant: {
      legalName: 'Pilot Pharmacy One',
      tradingName: 'Pilot One',
      premisesLicenceNo: 'TEST/1',
      address: 'Kampala',
      tin: null,
    },
    licenceProfile: 'retail_pharmacy',
    branches: 1,
    seats: 2,
    features: ['pos', 'receiving'],
    maintenanceUntil: null,
    validUntil: null,
    brandPackHash: null,
    showAttribution: true,
    devices: [
      {
        deviceId: 'dev-1',
        pubKey: device.publicKeyHex,
        fingerprintHash: 'a'.repeat(64),
        activatedAt: '2026-12-01T08:00:00Z',
      },
    ],
    issuedAt: '2026-12-01T08:00:00Z',
    revision: 1,
    kid: keyIdOf(vendor.publicKeyHex),
    ...over,
  };
}

export function signed(over: Partial<LicenceBody> = {}): string {
  return JSON.stringify(signLicence(licenceBody(over), vendor.secretKeyHex));
}

/** A proof bound to `images` (default: the one test JPEG) for a read of `kind`. */
export async function proofFor(
  licenceId = 'lic_PILOTONE0001',
  nowMs = NOW,
  deviceId = 'dev-1',
  images: Uint8Array[] = [JPEG],
  kind: CloudReadKind = 'pack',
  nonce?: string,
): Promise<string> {
  return createDeviceProof({
    deviceId,
    secretKeyHex: device.secretKeyHex,
    licenceId,
    purpose: DEVICE_PROOF_PURPOSE,
    nowMs,
    bind: await requestBinding(kind, images),
    ...(nonce ? { nonce } : {}),
  });
}

/** A minimal JPEG (the magic bytes are all the Worker checks before the provider sees it). */
const FORM_IMAGES = new WeakMap<FormData, Uint8Array[]>();
export const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9,
]);

export function form(opts: {
  licence?: string | null;
  images?: Uint8Array[];
  session?: string;
  fileType?: string;
  /** The cloud reader the app asks for (form field `provider`). */
  provider?: string;
  /** Form field `mode` ("max" for cloud reading Max) and `reviewer`. */
  mode?: string;
  reviewer?: string;
}): FormData {
  const f = new FormData();
  if (opts.licence !== null)
    f.set('licence', opts.licence ?? signed({ features: ['pos', 'cloud-reading'] }));
  for (const img of opts.images ?? [JPEG]) {
    f.append(
      'image',
      new Blob([img as BlobPart], { type: opts.fileType ?? 'image/jpeg' }),
      'p.jpg',
    );
  }
  if (opts.session) f.set('session', opts.session);
  if (opts.provider !== undefined) f.set('provider', opts.provider);
  if (opts.mode !== undefined) f.set('mode', opts.mode);
  if (opts.reviewer !== undefined) f.set('reviewer', opts.reviewer);
  FORM_IMAGES.set(f, opts.images ?? [JPEG]);
  return f;
}

/** `proof`: undefined = a good proof for these images; null = none; a string = as given. */
export async function post(path: string, body: FormData, proof?: string | null): Promise<Request> {
  const kind: CloudReadKind = path.endsWith('/invoice')
    ? 'invoice'
    : path.endsWith('/prescription')
      ? 'prescription'
      : 'pack';
  const given =
    proof === undefined
      ? await proofFor('lic_PILOTONE0001', NOW, 'dev-1', FORM_IMAGES.get(body) ?? [JPEG], kind)
      : proof;
  const headers: Record<string, string> = {};
  if (given) headers['x-dawa-device'] = given;
  return new Request(`https://reader.test${path}`, { method: 'POST', body, headers });
}

export interface Harness {
  deps: Deps;
  logs: Record<string, unknown>[];
  calls: VisionRequest[];
  /** Which provider took each call, in order. */
  providersCalled: ProviderName[];
  usage: ReturnType<typeof memoryUsageStore>;
  script: (fn: (req: VisionRequest, n: number) => VisionResult) => void;
}

export function harness(): Harness {
  const logs: Record<string, unknown>[] = [];
  const calls: VisionRequest[] = [];
  const providersCalled: ProviderName[] = [];
  const usage = memoryUsageStore();
  let fn: (req: VisionRequest, n: number) => VisionResult = () => ({
    ok: true,
    text: '{}',
    latencyMs: 5,
  });
  // Both cloud readers answer through the same script; each call is recorded with its provider.
  const fake = (name: ProviderName): VisionProvider => ({
    name,
    read(req) {
      calls.push(req);
      providersCalled.push(name);
      return Promise.resolve(fn(req, calls.length - 1));
    },
  });
  return {
    deps: {
      providers: { gemini: fake('gemini'), deepseek: fake('deepseek') },
      usage,
      now: () => NOW,
      log: (e) => logs.push(e),
    },
    providersCalled,
    logs,
    calls,
    usage,
    script: (f) => {
      fn = f;
    },
  };
}

export const ok = (obj: unknown): VisionResult => ({
  ok: true,
  text: JSON.stringify(obj),
  latencyMs: 5,
});

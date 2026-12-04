import {
  CLOUD_IMAGE_LONG_EDGE,
  CLOUD_READ_PATHS,
  CLOUD_READER_DEFAULT_URL,
  CLOUD_READER_STAGING_URL,
  CLOUD_TIMEOUT_MS,
  DEVICE_PROOF_PURPOSE,
  requestBinding,
  type CloudErrorBody,
  type CloudInvoiceResponse,
  type CloudPackResponse,
  type CloudPrescriptionResponse,
  type CloudReadKind,
} from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import { setLastAllowance } from './choice.js';
import { CloudReadError, type CloudFailure } from './policy.js';
import { resizeToJpeg } from './resize.js';

/** What the client needs from this installation. */
export interface CloudIdentity {
  /** The raw signed licence file (JSON text). */
  licenceJson: string;
  licenceId: string;
  deviceId: string;
  deviceSecretKeyHex: string;
}

export interface CloudClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  /** Test hook: skip the canvas resize (tests have no image decoder). */
  resize?: (blob: Blob, longEdge: number) => Promise<Blob>;
}

export function cloudReaderBaseUrl(): string {
  const configured = (import.meta.env as Record<string, string | undefined>)[
    'VITE_CLOUD_READER_URL'
  ];
  const fallback = __DAWA_TEST_MODE__ ? CLOUD_READER_STAGING_URL : CLOUD_READER_DEFAULT_URL;
  return (configured?.trim() || fallback).replace(/\/+$/, '');
}

const KNOWN_CODES: ReadonlySet<string> = new Set<CloudFailure>([
  'invalid_request',
  'licence_invalid',
  'not_entitled',
  'allowance_exhausted',
  'rate_limited',
  'too_large',
  'refused',
  'provider_error',
  'server',
]);

async function post<T extends CloudPackResponse | CloudInvoiceResponse | CloudPrescriptionResponse>(
  kind: CloudReadKind,
  images: readonly Blob[],
  identity: CloudIdentity,
  sessionId: string | null,
  opts: CloudClientOptions,
): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const resize = opts.resize ?? resizeToJpeg;
  const longEdge = CLOUD_IMAGE_LONG_EDGE[kind];
  const form = new FormData();
  form.set('licence', identity.licenceJson);
  if (sessionId) form.set('session', sessionId);
  const sent: Blob[] = [];
  for (const img of images) sent.push(await resize(img, longEdge));
  for (const img of sent) form.append('image', img, 'photo.jpg');
  // The device signature covers THESE photos (and a fresh nonce): it is good for this call only.
  const bind = await requestBinding(
    kind,
    await Promise.all(sent.map(async (b) => new Uint8Array(await b.arrayBuffer()))),
  );
  const proof = createDeviceProof({
    deviceId: identity.deviceId,
    secretKeyHex: identity.deviceSecretKeyHex,
    licenceId: identity.licenceId,
    purpose: DEVICE_PROOF_PURPOSE,
    nowMs: now(),
    bind,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS[kind]);
  let res: Response;
  try {
    res = await doFetch(`${opts.baseUrl ?? cloudReaderBaseUrl()}${CLOUD_READ_PATHS[kind]}`, {
      method: 'POST',
      body: form,
      headers: { 'x-dawa-device': proof },
      signal: controller.signal,
      // No cookies or credentials: the licence and the device signature are the only identity.
      credentials: 'omit',
    });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw new CloudReadError('timeout', 'Cloud reading took too long');
    }
    throw new CloudReadError('network', 'Cloud reading could not connect');
  } finally {
    clearTimeout(timer);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new CloudReadError('bad_response', 'Cloud reading answered something unreadable');
  }
  if (!res.ok) {
    const e = body as Partial<CloudErrorBody> | null;
    if (e?.allowance) setLastAllowance(e.allowance);
    const code = e?.error?.code;
    throw new CloudReadError(
      code && KNOWN_CODES.has(code) ? code : 'server',
      e?.error?.message ?? 'Cloud reading failed',
      e?.allowance,
    );
  }
  const ok = body as { kind?: string } | null;
  if (!ok || ok.kind !== kind) {
    throw new CloudReadError('bad_response', 'Cloud reading answered something unexpected');
  }
  setLastAllowance((body as T).meta.allowance);
  return body as T;
}

/** Reads one pack (up to 3 photos). */
export function readPackInCloud(
  photos: readonly Blob[],
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
): Promise<CloudPackResponse> {
  return post<CloudPackResponse>('pack', photos, identity, null, opts);
}

/** Reads invoice page(s). Pages of one invoice share `sessionId`, so they count once. */
export function readInvoiceInCloud(
  pages: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
): Promise<CloudInvoiceResponse> {
  return post<CloudInvoiceResponse>('invoice', pages, identity, sessionId, opts);
}

/**
 * Reads a prescription (up to 3 photos of one prescription, all counted once). The caller has
 * already checked the patient's consent to online reading (ADR-024): this only sends. The Worker
 * keeps neither the photos nor the answer.
 */
export function readPrescriptionInCloud(
  photos: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
): Promise<CloudPrescriptionResponse> {
  return post<CloudPrescriptionResponse>('prescription', photos, identity, sessionId, opts);
}

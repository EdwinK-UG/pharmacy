import {
  CLOUD_HEALTH_PATH,
  CLOUD_IMAGE_LONG_EDGE,
  CLOUD_MATCH_PATH,
  CLOUD_MATCH_TIMEOUT_MS,
  CLOUD_MAX_TIMEOUT_MS,
  CLOUD_READ_PATHS,
  CLOUD_READER_DEFAULT_URL,
  CLOUD_READER_STAGING_URL,
  CLOUD_TIMEOUT_MS,
  DEVICE_PROOF_PURPOSE,
  matchBinding,
  requestBinding,
  type CloudErrorBody,
  type CloudHealth,
  type CloudInvoiceResponse,
  type CloudMatchLine,
  type CloudMatchResponse,
  type CloudPackResponse,
  type CloudPrescriptionResponse,
  type CloudReadKind,
  type CloudReaderProvider,
} from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import { setLastAllowance } from './choice.js';
import { getCloudMaxAvailable, getDeviceCloudProvider, setCloudMaxAvailable } from './mode.js';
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
  /**
   * Which cloud reader to ask for. Defaults to this computer's pick (Settings > Reading); the
   * server uses it only when it allows a choice, otherwise its own setting decides.
   */
  provider?: CloudReaderProvider | null;
  /**
   * Invoices only: read with cloud reading Max (each page read, then checked; ADR-040). The server
   * refuses it while Max is off there. Counts as three pages.
   */
  max?: boolean;
  /** Who checks a Max read: the same cloud reader, or the other one (if the server allows a choice). */
  reviewer?: 'same' | 'other';
}

export interface CloudReaderConfig {
  configuredUrl?: string | undefined;
  testMode?: boolean | undefined;
}

let defaultCloudConfig: CloudReaderConfig = {};

/**
 * Sets the host app's build-time cloud reader configuration (`__DAWA_TEST_MODE__` and
 * `VITE_CLOUD_READER_URL`). Host apps call this on startup because `@dawa/reader-kit` is
 * precompiled and does not see Vite's per-app `define` replacements.
 */
export function configureCloudReader(config: CloudReaderConfig): void {
  defaultCloudConfig = { ...config };
}

/** Resets configured defaults (for unit tests). */
export function resetCloudReaderConfig(): void {
  defaultCloudConfig = {};
}

export function cloudReaderBaseUrl(opts?: CloudReaderConfig): string {
  const configured = opts?.configuredUrl ?? defaultCloudConfig.configuredUrl;
  const testMode = opts?.testMode ?? defaultCloudConfig.testMode ?? false;
  const fallback = testMode ? CLOUD_READER_STAGING_URL : CLOUD_READER_DEFAULT_URL;
  return (configured?.trim() || fallback).replace(/\/+$/, '');
}

const KNOWN_CODES: ReadonlySet<string> = new Set<CloudFailure>([
  'invalid_request',
  'licence_invalid',
  'not_entitled',
  'allowance_exhausted',
  'rate_limited',
  'too_large',
  'max_off',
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
  /** Runs after the photos are ready and just before they are sent, and again when the answer is back. */
  gate?: { beforeSend: () => Promise<void>; afterReceive: () => Promise<void> },
): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const resize = opts.resize ?? resizeToJpeg;
  const longEdge = CLOUD_IMAGE_LONG_EDGE[kind];
  const form = new FormData();
  form.set('licence', identity.licenceJson);
  if (sessionId) form.set('session', sessionId);
  const provider = opts.provider === undefined ? getDeviceCloudProvider() : opts.provider;
  if (provider) form.set('provider', provider);
  const max = kind === 'invoice' && opts.max === true;
  if (max) {
    form.set('mode', 'max');
    if (opts.reviewer) form.set('reviewer', opts.reviewer);
  }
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
  await gate?.beforeSend();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    max ? CLOUD_MAX_TIMEOUT_MS : CLOUD_TIMEOUT_MS[kind],
  );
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
  const available = (body as T).meta.maxAvailable;
  if (typeof available === 'boolean') setCloudMaxAvailable(available);
  await gate?.afterReceive();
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

/**
 * Reads invoice page(s). Pages of one invoice share `sessionId`, so they count once. A Max read
 * that the server refuses because Max is off there is read again at once with normal cloud
 * reading (nothing was counted), and the option is hidden from then on.
 */
export async function readInvoiceInCloud(
  pages: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
): Promise<CloudInvoiceResponse> {
  try {
    return await post<CloudInvoiceResponse>('invoice', pages, identity, sessionId, opts);
  } catch (err) {
    if (!opts.max || !(err instanceof CloudReadError) || err.code !== 'max_off') throw err;
    setCloudMaxAvailable(false);
    return post<CloudInvoiceResponse>('invoice', pages, identity, sessionId, {
      ...opts,
      max: false,
    });
  }
}

/**
 * Asks the reader server whether it offers cloud reading Max (`GET /health`, no licence needed)
 * and remembers the answer. Keeps the last answer when the server cannot be reached.
 */
export async function refreshCloudMaxAvailable(
  opts: Pick<CloudClientOptions, 'fetch' | 'baseUrl'> = {},
): Promise<boolean> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') return getCloudMaxAvailable();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await doFetch(`${opts.baseUrl ?? cloudReaderBaseUrl()}${CLOUD_HEALTH_PATH}`, {
      method: 'GET',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) return getCloudMaxAvailable();
    const body = (await res.json()) as Partial<CloudHealth> | null;
    const on = body?.maxReading === true;
    setCloudMaxAvailable(on);
    return on;
  } catch {
    return getCloudMaxAvailable();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cloud reading Max, step 3 (ADR-040): for the lines of a Max read that this pharmacy's own product
 * search could not settle, the cloud reader picks one of each line's candidates (at most five of
 * the pharmacy's own products: name, strength, form and pack sizes only; never a price, a stock
 * level or a patient) or none. Text only; the photos are not sent again. Allowed once per Max page
 * read in the same session. Staff still confirm every line.
 */
export async function matchInvoiceInCloud(
  lines: readonly CloudMatchLine[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
): Promise<CloudMatchResponse> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const provider = opts.provider === undefined ? getDeviceCloudProvider() : opts.provider;
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      licence: identity.licenceJson,
      session: sessionId,
      ...(provider ? { provider } : {}),
      lines,
    }),
  );
  const proof = createDeviceProof({
    deviceId: identity.deviceId,
    secretKeyHex: identity.deviceSecretKeyHex,
    licenceId: identity.licenceId,
    purpose: DEVICE_PROOF_PURPOSE,
    nowMs: now(),
    bind: await matchBinding(bytes),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_MATCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await doFetch(`${opts.baseUrl ?? cloudReaderBaseUrl()}${CLOUD_MATCH_PATH}`, {
      method: 'POST',
      body: bytes,
      headers: { 'content-type': 'application/json', 'x-dawa-device': proof },
      signal: controller.signal,
      credentials: 'omit',
    });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw new CloudReadError('timeout', 'Product matching took too long');
    }
    throw new CloudReadError('network', 'Product matching could not connect');
  } finally {
    clearTimeout(timer);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new CloudReadError('bad_response', 'Product matching answered something unreadable');
  }
  if (!res.ok) {
    const e = body as Partial<CloudErrorBody> | null;
    const code = e?.error?.code;
    throw new CloudReadError(
      code && KNOWN_CODES.has(code) ? code : 'server',
      e?.error?.message ?? 'Product matching failed',
    );
  }
  const ok = body as Partial<CloudMatchResponse> | null;
  if (!ok || ok.kind !== 'match' || !Array.isArray(ok.picks)) {
    throw new CloudReadError('bad_response', 'Product matching answered something unexpected');
  }
  return ok as CloudMatchResponse;
}

/**
 * What a prescription read needs to prove before and after it talks to the cloud (ADR-024 section 9):
 * the patient's consent to online reading, read from the ledger each time. There is no way to call
 * the prescription read without it.
 */
export interface PrescriptionReadGate {
  patientId: string;
  /** Reads the consent from the ledger right now (and that the record is not erased). */
  consentGranted: (patientId: string) => Promise<boolean>;
}

/**
 * Reads a prescription (up to 3 photos of one prescription, all counted once), **only with the
 * patient's consent**: it is re-read from the ledger immediately before the photos are sent
 * (`consent_required` if it is gone) and again when the answer comes back (`consent_withdrawn`: the
 * answer is dropped and never reaches the caller). The Worker cannot know consent; this is where it
 * is enforced. The Worker keeps neither the photos nor the answer.
 */
export function readPrescriptionInCloud(
  photos: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  gate: PrescriptionReadGate,
  opts: CloudClientOptions = {},
): Promise<CloudPrescriptionResponse> {
  return post<CloudPrescriptionResponse>('prescription', photos, identity, sessionId, opts, {
    beforeSend: async () => {
      if (!(await gate.consentGranted(gate.patientId))) {
        throw new CloudReadError(
          'consent_required',
          'The patient has not agreed to online reading of their prescriptions',
        );
      }
    },
    afterReceive: async () => {
      if (!(await gate.consentGranted(gate.patientId))) {
        throw new CloudReadError(
          'consent_withdrawn',
          'The patient withdrew consent while the prescription was being read: the answer was discarded',
        );
      }
    },
  });
}

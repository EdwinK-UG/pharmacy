import {
  CLOUD_READ_PATHS,
  CLOUD_TIMEOUT_MS,
  LINK_PATHS,
  MAX_IMAGE_BYTES,
  MAX_INVOICE_PAGES,
  MAX_PACK_PHOTOS,
  MAX_PRESCRIPTION_PHOTOS,
  type CloudErrorBody,
  type CloudErrorCode,
  type CloudInvoiceResponse,
  type CloudMeta,
  type CloudPackResponse,
  type CloudPrescriptionResponse,
  type CloudReadKind,
  requestBinding,
  toB64,
} from '@dawa/cloud-reading';
import { SYNC_PATHS } from '@dawa/sync';
import { authorize, type Denied, type Granted } from './entitlement.js';
import { readSettings, type Env, type Settings } from './env.js';
import {
  MAX_TOKENS,
  PACK_PROMPT,
  PROMPT_VERSION,
  RX_PROMPT,
  RX_PROMPT_VERSION,
  RX_SYSTEM_PROMPT,
} from './prompts.js';
import { mergePrescriptionPages, normalizePrescription } from './rx-sanity.js';
import { invoicePromptFor, parseInvoiceReply, promptVersionFor } from './invoice-read.js';
import {
  createAnthropicProvider,
  createBedrockProvider,
  extractJsonObject,
  type VisionProvider,
  type VisionResult,
} from './provider.js';
import {
  mergeInvoicePages,
  mergePackReads,
  normalizeInvoicePage,
  normalizePackAnswer,
  type InvoicePage,
  type PackPhotoRead,
} from './sanity.js';
import { CORS, json } from './http.js';
import { handleLink } from './link/routes.js';
import { handleSync } from './sync/routes.js';
import { kvUsageStore, unboundUsageStore, type UsageStore } from './usage.js';

/** Everything the handler needs from outside, so a test can replace the provider and the clock. */
export interface Deps {
  provider: VisionProvider | null;
  usage: UsageStore;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

function fail(
  status: number,
  code: CloudErrorCode,
  message: string,
  extra: Partial<CloudErrorBody> = {},
): Response {
  const body: CloudErrorBody = { error: { code, message }, ...extra };
  return json(status, body);
}

function denied(d: Denied): Response {
  return fail(d.status, d.code, d.message, d.allowance ? { allowance: d.allowance } : {});
}

const isJpeg = (b: Uint8Array): boolean =>
  b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

interface ParsedRequest {
  licence: string | null;
  sessionId: string | null;
  images: Uint8Array[];
}

function maxImages(kind: CloudReadKind): number {
  return kind === 'pack'
    ? MAX_PACK_PHOTOS
    : kind === 'prescription'
      ? MAX_PRESCRIPTION_PHOTOS
      : MAX_INVOICE_PAGES;
}

async function parse(request: Request, kind: CloudReadKind): Promise<ParsedRequest | Response> {
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('multipart/form-data')) {
    return fail(400, 'invalid_request', 'Send multipart/form-data with the licence and the images');
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  const max = maxImages(kind) * MAX_IMAGE_BYTES + 100_000;
  if (declared > max) return fail(413, 'too_large', 'The upload is too large');
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, 'invalid_request', 'The upload could not be read');
  }
  const licence = form.get('licence');
  const session = form.get('session');
  const images: Uint8Array[] = [];
  for (const part of form.getAll('image')) {
    if (typeof part === 'string') return fail(400, 'invalid_request', 'An image is not a file');
    if (part.size > MAX_IMAGE_BYTES) return fail(413, 'too_large', 'An image is too large');
    const bytes = new Uint8Array(await part.arrayBuffer());
    if (!isJpeg(bytes)) return fail(400, 'invalid_request', 'Images must be JPEG');
    images.push(bytes);
  }
  const limit = maxImages(kind);
  if (images.length === 0) return fail(400, 'invalid_request', 'Send at least one image');
  if (images.length > limit) {
    return fail(
      400,
      'invalid_request',
      `At most ${String(limit)} ${kind === 'invoice' ? 'pages' : 'photos'} per read`,
    );
  }
  const sessionId =
    typeof session === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(session) ? session : null;
  return { licence: typeof licence === 'string' ? licence : null, sessionId, images };
}

function metaOf(
  model: string,
  started: number,
  now: number,
  images: number,
  granted: Granted,
  promptVersion: string,
): CloudMeta {
  return {
    model,
    latencyMs: Math.max(0, now - started),
    images,
    promptVersion,
    allowance: granted.allowance,
  };
}

/** Runs the model on each image (at most `parallel` at a time) and keeps the order. */
async function readAll(
  provider: VisionProvider,
  images: Uint8Array[],
  model: string,
  prompt: string,
  maxTokens: number,
  timeoutMs: number,
  parallel: number,
  disableThinking: boolean,
  system?: string,
): Promise<VisionResult[]> {
  const out: VisionResult[] = new Array<VisionResult>(images.length);
  for (let i = 0; i < images.length; i += parallel) {
    const slice = images.slice(i, i + parallel);
    const results = await Promise.all(
      slice.map((img) =>
        provider.read({
          model,
          prompt,
          imageBase64: toB64(img),
          maxTokens,
          timeoutMs,
          disableThinking,
          ...(system ? { system } : {}),
        }),
      ),
    );
    results.forEach((r, j) => {
      out[i + j] = r;
    });
  }
  return out;
}

/**
 * A short code for why one image gave nothing usable, for the log: `timeout`, `max_tokens`,
 * `no_text`, `api_529` (the model service's HTTP status), `unreachable`, `refusal`, or
 * `unparsable` (the model answered, but not in a shape the reader could use). Never any text.
 */
export function failureReason(r: VisionResult): string {
  if (r.ok) return 'unparsable';
  if (r.reason === 'api_status' && r.status) return `api_${String(r.status)}`;
  return r.reason ?? r.kind;
}

function providerFailure(results: VisionResult[]): Response {
  const refused = results.some((r) => !r.ok && r.kind === 'refusal');
  if (refused) return fail(422, 'refused', 'The reader declined to read this image');
  return fail(
    502,
    'provider_error',
    'The reader could not read this just now. Try again, or read on this computer.',
  );
}

async function handleRead(
  request: Request,
  kind: CloudReadKind,
  settings: Settings,
  deps: Deps,
): Promise<Response> {
  if (!deps.provider) return fail(500, 'server', 'The reader is not set up yet');
  const parsed = await parse(request, kind);
  if (parsed instanceof Response) return parsed;
  const nowMs = deps.now();
  const granted = await authorize({
    licenceJson: parsed.licence,
    deviceProof: request.headers.get('x-dawa-device'),
    kind,
    sessionId: parsed.sessionId,
    pages: parsed.images.length,
    bind: await requestBinding(kind, parsed.images),
    nowMs,
    settings,
    usage: deps.usage,
  });
  if (!granted.ok) {
    deps.log({ kind, status: granted.status, code: granted.code, images: parsed.images.length });
    return denied(granted);
  }

  const started = deps.now();
  const model =
    kind === 'pack'
      ? settings.packModel
      : kind === 'prescription'
        ? settings.rxModel
        : settings.invoiceModel;
  const timeoutMs = kind === 'pack' ? CLOUD_TIMEOUT_MS.pack - 1500 : CLOUD_TIMEOUT_MS[kind] - 3000;
  const results = await readAll(
    deps.provider,
    parsed.images,
    model,
    kind === 'pack'
      ? PACK_PROMPT
      : kind === 'prescription'
        ? RX_PROMPT
        : invoicePromptFor(settings.invoiceFormat),
    MAX_TOKENS[kind],
    timeoutMs,
    kind === 'pack' ? 3 : 4,
    kind === 'pack' || (kind === 'invoice' && settings.invoiceThinking === 'disabled'),
    kind === 'prescription' ? RX_SYSTEM_PROMPT : undefined,
  );
  let badRows = 0;
  const answers = results.map((r) => {
    if (!r.ok) return null;
    if (kind === 'pack' || kind === 'prescription') return extractJsonObject(r.text);
    const reply = parseInvoiceReply(r.text, settings.invoiceFormat);
    if (!reply) return null;
    badRows += reply.badRows;
    return reply.answer;
  });
  const usable = answers.filter((a): a is Record<string, unknown> => a !== null);
  // For each image that gave nothing usable: why (a short code) and how long the model took, so a
  // fall back on the till can be explained from the Worker logs. Empty when every image was read.
  const failed = results.flatMap((r, i) =>
    answers[i] === null
      ? [
          {
            image: i + 1,
            reason: failureReason(r),
            ms: r.latencyMs,
            // The model service's own error type and message (keys removed), so an api_400 says why.
            ...(!r.ok && r.apiError ? { apiError: r.apiError } : {}),
          },
        ]
      : [],
  );
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    // Counts, timings, failure codes and the service's cleaned error text only: never an image,
    // an answer, a key, a licence or a pharmacy.
    deps.log({
      kind,
      status,
      images: parsed.images.length,
      okImages: usable.length,
      ms: deps.now() - started,
      model,
      ...(deps.provider?.name ? { provider: deps.provider.name } : {}),
      ...(failed.length > 0 ? { failed, maxTokens: MAX_TOKENS[kind] } : {}),
      ...extra,
    });

  if (usable.length === 0) {
    // Hand the free read back only when the model never ran (error, timeout, refusal). When it
    // answered something unusable, the call was paid for, so it stays counted.
    if (results.every((r) => !r.ok)) await granted.refund();
    log(results.some((r) => !r.ok && r.kind === 'refusal') ? 422 : 502, {
      outcome: results.map(failureReason).join(','),
    });
    return providerFailure(results);
  }

  const meta = metaOf(
    model,
    started,
    deps.now(),
    parsed.images.length,
    granted,
    kind === 'prescription' ? RX_PROMPT_VERSION : promptVersionFor(kind, settings.invoiceFormat),
  );
  if (kind === 'pack') {
    const reads: PackPhotoRead[] = usable.map(normalizePackAnswer);
    const merged = mergePackReads(reads, nowMs);
    const body: CloudPackResponse = { kind: 'pack', ...merged, meta };
    log(200);
    return json(200, body);
  }

  if (kind === 'prescription') {
    const failed: number[] = [];
    const read = answers.flatMap((a, i) => {
      if (a === null) {
        failed.push(i);
        return [];
      }
      return [normalizePrescription(a, nowMs)];
    });
    const merged = mergePrescriptionPages(read);
    const notes = [...merged.notes];
    if (failed.length > 0) {
      notes.push(
        `Photo ${failed.map((p) => String(p + 1)).join(', ')} could not be read. Enter that part by hand.`,
      );
    }
    const body: CloudPrescriptionResponse = { kind: 'prescription', ...merged, notes, meta };
    // Counts and timings only: no name, drug, date or text from the prescription is ever logged.
    log(200);
    return json(200, body);
  }

  const failedPages: number[] = [];
  const pages: InvoicePage[] = [];
  answers.forEach((a, i) => {
    if (a === null) failedPages.push(i);
    else pages.push(normalizeInvoicePage(a, nowMs));
  });
  const merged = mergeInvoicePages(pages);
  const notes = [...merged.notes];
  if (failedPages.length > 0) {
    notes.push(
      `Page ${failedPages.map((p) => String(p + 1)).join(', ')} could not be read. Read it again or read it on this computer.`,
    );
  }
  if (badRows > 0) {
    notes.push(
      `${String(badRows)} row${badRows === 1 ? '' : 's'} could not be read cleanly. Check the lines marked amber.`,
    );
  }
  const body: CloudInvoiceResponse = {
    kind: 'invoice',
    header: merged.header,
    lines: merged.lines,
    totalMatches: merged.totalMatches,
    failedPages,
    notes,
    meta,
  };
  log(200, { lines: merged.lines.length });
  return json(200, body);
}

export async function handleRequest(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method === 'GET' && url.pathname === '/health') {
    return json(200, { ok: true, service: 'dawatill-cloud-reader', promptVersion: PROMPT_VERSION });
  }
  const settings = readSettings(env);
  try {
    if (url.pathname.startsWith(SYNC_PATHS.prefix)) {
      return await handleSync(request, env, settings, deps);
    }
    if (url.pathname.startsWith(LINK_PATHS.prefix)) {
      return await handleLink(request, env, settings, deps);
    }
    if (request.method === 'POST' && url.pathname === CLOUD_READ_PATHS.pack) {
      return await handleRead(request, 'pack', settings, deps);
    }
    if (request.method === 'POST' && url.pathname === CLOUD_READ_PATHS.invoice) {
      return await handleRead(request, 'invoice', settings, deps);
    }
    if (request.method === 'POST' && url.pathname === CLOUD_READ_PATHS.prescription) {
      return await handleRead(request, 'prescription', settings, deps);
    }
  } catch (err) {
    // The error's class name only (TypeError, RangeError...), never its message.
    deps.log({
      status: 500,
      outcome: 'unhandled',
      error: err instanceof Error ? err.name : typeof err,
    });
    return fail(500, 'server', 'The reader failed. Try again, or read on this computer.');
  }
  return fail(400, 'invalid_request', 'Unknown address');
}

/**
 * The model provider MODEL_PROVIDER picks, or null when its secret is missing or its settings are
 * malformed: every read then fails with "not set up" instead of reaching the wrong service. The
 * other provider's secret is never read.
 */
export function providerFor(
  env: Env,
  settings: Settings = readSettings(env),
): VisionProvider | null {
  if (settings.provider === 'bedrock') {
    const key = env.AWS_BEARER_TOKEN_BEDROCK;
    if (!key) return null;
    try {
      return createBedrockProvider(key, settings.bedrockRegion, settings.bedrockModelPrefix);
    } catch {
      return null;
    }
  }
  return env.ANTHROPIC_API_KEY ? createAnthropicProvider(env.ANTHROPIC_API_KEY) : null;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const deps: Deps = {
      provider: providerFor(env),
      // Without a bound KV namespace nothing can be counted (the free trial would be unlimited), so
      // every read fails with a clear "not set up" error until the owner binds USAGE.
      usage: env.USAGE ? kvUsageStore(env.USAGE) : unboundUsageStore(),
      now: () => Date.now(),
      log: (entry) => console.log(JSON.stringify(entry)),
    };
    return handleRequest(request, env, deps);
  },
};

/** The phone link's Durable Object class must be exported from the Worker's entry module. */
export { LinkSession } from './link/session.js';
/** Cloud sync's Durable Object class (ADR-026), likewise. */
export { TenantSync } from './sync/tenant.js';

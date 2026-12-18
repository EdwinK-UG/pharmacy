import {
  CLOUD_READ_PATHS,
  CLOUD_TIMEOUT_MS,
  LINK_PATHS,
  MAX_IMAGE_BYTES,
  MAX_INVOICE_PAGES,
  MAX_PACK_PHOTOS,
  MAX_PRESCRIPTION_PHOTOS,
  type CloudErrorBody,
  type CloudHealth,
  type CloudErrorCode,
  type CloudMeta,
  type CloudPackResponse,
  type CloudPrescriptionResponse,
  type CloudReadKind,
  CLOUD_MATCH_PATH,
  requestBinding,
} from '@dawa/cloud-reading';
import { SYNC_PATHS } from '@dawa/sync';
import { authorize, SESSION_TTL, type Denied, type Granted } from './entitlement.js';
import { parseMaxReviewer, readSettings, type Env, type Settings } from './env.js';
import { handleMatch, MAX_WEIGHT, reviewPages } from './max-routes.js';
import {
  MAX_TOKENS,
  PACK_PROMPT,
  PROMPT_VERSION,
  RX_PROMPT,
  RX_PROMPT_VERSION,
  RX_SYSTEM_PROMPT,
} from './prompts.js';
import { mergePrescriptionPages, normalizePrescription } from './rx-sanity.js';
import { freeReaderPromptFor, freeReaderPromptVersion, parseInvoiceReply } from './invoice-read.js';
import { extractJsonObject, type VisionProvider, type VisionResult } from './provider.js';
import {
  buildProviders,
  parseCloudProviderId,
  thinkingOf,
  VENDOR,
  type CloudProviderId,
  type ProviderEnv,
} from './providers.js';
import { mergePackReads, normalizePackAnswer, type PackPhotoRead } from './sanity.js';
import { CORS, json } from './http.js';
import { invoiceBodyFrom, invoiceBodyFromPages, readAll } from './read-pages.js';
import { handleLink } from './link/routes.js';
import { handleSync } from './sync/routes.js';
import { kvUsageStore, unboundUsageStore, type UsageStore } from './usage.js';

/** Everything the handler needs from outside, so a test can replace the provider and the clock. */
export interface Deps {
  /** The providers whose key is set (providers.ts). Each read picks one (pickProvider). */
  providers: Partial<Record<CloudProviderId, VisionProvider>>;
  /** Used to log each provider's thinking setting. Optional so tests can leave it out. */
  providerEnv?: ProviderEnv;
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
  /** The cloud reader the app asked for (form field `provider`), when it named one. */
  asked: string | null;
  /** Cloud reading Max asked for (form field `mode` = "max"). */
  max: boolean;
  /** Who should check a Max read (form field `reviewer`: "same" or "other"), when named. */
  reviewer: string | null;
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
  const provider = form.get('provider');
  const mode = form.get('mode');
  const reviewer = form.get('reviewer');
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
  return {
    licence: typeof licence === 'string' ? licence : null,
    sessionId,
    images,
    asked: typeof provider === 'string' && provider.trim() !== '' ? provider : null,
    max: typeof mode === 'string' && mode.trim().toLowerCase() === 'max',
    reviewer: typeof reviewer === 'string' && reviewer.trim() !== '' ? reviewer : null,
  };
}

function metaOf(
  model: string,
  provider: CloudProviderId,
  started: number,
  now: number,
  images: number,
  granted: Granted,
  promptVersion: string,
): CloudMeta {
  return {
    model,
    provider,
    latencyMs: Math.max(0, now - started),
    images,
    promptVersion,
    allowance: granted.allowance,
  };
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

/** The licence feature that ties a licence (an account type) to one cloud reader. */
const PROVIDER_FEATURE_PREFIX = 'cloud-provider:';

/** The provider a licence is tied to by a `cloud-provider:<id>` feature, if any. */
export function licenceProvider(features: readonly string[]): CloudProviderId | undefined {
  for (const f of features) {
    if (f.startsWith(PROVIDER_FEATURE_PREFIX)) {
      const id = parseCloudProviderId(f.slice(PROVIDER_FEATURE_PREFIX.length));
      if (id) return id;
    }
  }
  return undefined;
}

/**
 * Which cloud reader reads this request. Prescriptions: RX_PROVIDER only (off by default). Otherwise,
 * in order: the licence's `cloud-provider:` feature (account types), the app's pick when
 * PROVIDER_CHOICE is "on", then MODEL_PROVIDER. Null for a prescription when RX_PROVIDER is off.
 */
export function pickProvider(
  kind: CloudReadKind,
  settings: Settings,
  asked: CloudProviderId | undefined,
  features: readonly string[] = [],
): CloudProviderId | null {
  if (kind === 'prescription') return settings.rxProvider;
  return (
    licenceProvider(features) ??
    (settings.providerChoice ? asked : undefined) ??
    settings.defaultProvider
  );
}

/** Output budget per image: Gemini counts its thinking against it, so it is larger than before. */
export function maxTokensFor(kind: CloudReadKind, settings: Settings): number {
  if (kind === 'invoice') return settings.invoiceMaxTokens;
  if (kind === 'pack') return Math.max(MAX_TOKENS.pack, 4000);
  return Math.max(MAX_TOKENS.prescription, 12_000);
}

/** Tokens of every call, failed ones too (the services bill them the same). */
export function tokensOf(results: readonly VisionResult[]): {
  inputTokens: number;
  outputTokens: number;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const r of results) {
    if (r.usage) {
      inputTokens += r.usage.inputTokens;
      outputTokens += r.usage.outputTokens;
    }
  }
  return { inputTokens, outputTokens };
}

async function handleRead(
  request: Request,
  kind: CloudReadKind,
  settings: Settings,
  deps: Deps,
): Promise<Response> {
  if (kind === 'prescription' && !settings.rxProvider) {
    return fail(
      503,
      'server',
      'Reading prescriptions online is turned off. Type the prescription in.',
    );
  }
  if (Object.keys(deps.providers).length === 0) {
    return fail(500, 'server', 'The reader is not set up yet');
  }
  const parsed = await parse(request, kind);
  if (parsed instanceof Response) return parsed;
  const asked = parsed.asked === null ? undefined : parseCloudProviderId(parsed.asked);
  if (parsed.asked !== null && kind !== 'prescription' && settings.providerChoice) {
    // A pick this Worker cannot honour is refused before anything is counted.
    if (!asked || !deps.providers[asked]) {
      return fail(
        400,
        'invalid_request',
        'That cloud reader is not available. Choose another in Settings, or read on this computer.',
      );
    }
  }
  if (parsed.max) {
    // Refused before anything is counted: Max is off, or not for this kind of photo.
    if (kind !== 'invoice') {
      return fail(400, 'invalid_request', 'Cloud reading Max reads invoices only');
    }
    // A distinct code, so the app reads the invoice again with normal cloud reading.
    if (!settings.maxReading) {
      return fail(400, 'max_off', 'Cloud reading Max is turned off. Use cloud reading.');
    }
    if (!parsed.sessionId) {
      return fail(400, 'invalid_request', 'Cloud reading Max needs a read session');
    }
  }
  const nowMs = deps.now();
  const granted = await authorize({
    licenceJson: parsed.licence,
    deviceProof: request.headers.get('x-dawa-device'),
    kind,
    sessionId: parsed.sessionId,
    pages: parsed.images.length,
    ...(parsed.max ? { weight: MAX_WEIGHT } : {}),
    bind: await requestBinding(kind, parsed.images),
    nowMs,
    settings,
    usage: deps.usage,
  });
  if (!granted.ok) {
    deps.log({ kind, status: granted.status, code: granted.code, images: parsed.images.length });
    return denied(granted);
  }
  const providerId = pickProvider(kind, settings, asked, granted.licence.features);
  const provider = providerId ? deps.providers[providerId] : undefined;
  if (!providerId || !provider) {
    // Its key is not set: nothing was read, so nothing stays counted.
    await granted.refund();
    deps.log({ kind, status: 500, code: 'provider_not_set_up', provider: providerId });
    const which = providerId ? `${VENDOR[providerId]} ` : '';
    return fail(
      500,
      'server',
      `The ${which}cloud reader is not set up yet. Read on this computer.`,
    );
  }

  const started = deps.now();
  const model = settings.models[providerId];
  const timeoutMs = kind === 'pack' ? CLOUD_TIMEOUT_MS.pack - 1500 : CLOUD_TIMEOUT_MS[kind] - 3000;
  const results = await readAll(
    provider,
    parsed.images,
    model,
    kind === 'pack'
      ? PACK_PROMPT
      : kind === 'prescription'
        ? RX_PROMPT
        : freeReaderPromptFor(settings.invoiceFormat),
    maxTokensFor(kind, settings),
    timeoutMs,
    kind === 'invoice' ? settings.invoiceParallel : 3,
    kind === 'pack',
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
      provider: providerId,
      ...(deps.providerEnv ? { thinking: thinkingOf(deps.providerEnv, providerId) } : {}),
      ...tokensOf(results),
      ...(failed.length > 0 ? { failed, maxTokens: maxTokensFor(kind, settings) } : {}),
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

  const baseMeta = metaOf(
    model,
    providerId,
    started,
    deps.now(),
    parsed.images.length,
    granted,
    kind === 'prescription'
      ? RX_PROMPT_VERSION
      : kind === 'pack'
        ? PROMPT_VERSION
        : freeReaderPromptVersion(settings.invoiceFormat),
  );
  // Invoices say whether Max is on here, so the app offers it only where it works.
  const meta: CloudMeta =
    kind === 'invoice' ? { ...baseMeta, maxAvailable: settings.maxReading } : baseMeta;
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

  if (parsed.max && parsed.sessionId) {
    const reviewerId = reviewerFor(
      providerId,
      settings.providerChoice
        ? (parseMaxReviewer(parsed.reviewer) ?? settings.maxReviewer)
        : settings.maxReviewer,
      deps,
    );
    const review = await reviewPages({
      provider: deps.providers[reviewerId] ?? provider,
      model: settings.models[reviewerId],
      images: parsed.images,
      answers,
      nowMs,
      maxTokens: maxTokensFor('invoice', settings),
      parallel: settings.invoiceParallel,
    });
    const body = invoiceBodyFromPages(
      review.pages,
      badRows,
      { ...meta, mode: 'max', promptVersion: `${meta.promptVersion}+${review.promptVersion}` },
      review.notes,
    );
    // The product match that follows may run once per page read with Max in this session.
    await deps.usage.incr(
      `maxs:${granted.licence.licenceId}:${parsed.sessionId}`,
      SESSION_TTL,
      parsed.images.length,
    );
    log(200, {
      lines: body.lines.length,
      mode: 'max',
      reviewer: reviewerId,
      read: tokensOf(results),
      review: { ...tokensOf(review.results), changed: review.changed, failed: review.failed },
      ...addTokens(tokensOf(results), tokensOf(review.results)),
    });
    return json(200, body);
  }

  const body = invoiceBodyFrom(answers, badRows, nowMs, meta);
  log(200, { lines: body.lines.length });
  return json(200, body);
}

/** The reader that checks a Max read: the same one, or the other when asked and its key is set. */
function reviewerFor(read: CloudProviderId, who: 'same' | 'other', deps: Deps): CloudProviderId {
  if (who === 'same') return read;
  const other: CloudProviderId = read === 'gemini' ? 'deepseek' : 'gemini';
  return deps.providers[other] ? other : read;
}

function addTokens(
  a: { inputTokens: number; outputTokens: number },
  b: { inputTokens: number; outputTokens: number },
): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

export async function handleRequest(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method === 'GET' && url.pathname === '/health') {
    const health: CloudHealth = {
      ok: true,
      service: 'dawatill-cloud-reader',
      promptVersion: PROMPT_VERSION,
      maxReading: readSettings(env).maxReading,
    };
    return json(200, health);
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
    if (request.method === 'POST' && url.pathname === CLOUD_MATCH_PATH) {
      return await handleMatch(request, settings, deps, (asked, features) =>
        pickProvider('invoice', settings, asked, features),
      );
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

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const deps: Deps = {
      // Only the providers whose key is set are built; no other secret is read.
      providers: buildProviders(env),
      providerEnv: env,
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

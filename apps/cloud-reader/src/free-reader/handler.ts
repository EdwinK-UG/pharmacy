import {
  CLOUD_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  MAX_INVOICE_PAGES,
  type CloudInvoiceResponse,
} from '@dawa/cloud-reading';
import type { KvLike } from '../env.js';
import {
  invoicePromptFor,
  parseInvoiceFormat,
  parseInvoiceReply,
  promptVersionFor,
} from '../invoice-read.js';
import { MAX_TOKENS } from '../prompts.js';
import type { VisionProvider, VisionResult } from '../provider.js';
import { invoiceBodyFrom, readAll } from '../read-pages.js';

/**
 * The free cloud reader of the standalone Invoice Reader (ADR-036): a Pages Function on the
 * reader's own site, with no licence. It reads invoice photos with the same prompt, the same
 * parsing and the same reply as the licensed Worker, through any VisionProvider (Gemini today).
 *
 * Off unless FREE_CLOUD_READER is "on", the provider's key is set and the READER_USAGE KV store is
 * bound. Pages are counted before the model is called: a site-wide cap per day, a cap per visitor
 * per day and a site-wide cap per minute (sized for a free-tier key). A page the model never ran on
 * is handed back. The model service saying "too many requests" is passed on as `busy`, never
 * retried. Logs hold counts, timings, token use and failure codes only: never a photo, a word of an
 * answer, an address or the key.
 */

export const FREE_CLOUD_PATHS = {
  status: '/api/cloud-read/status',
  invoice: '/api/cloud-read/invoice',
} as const;

/** `free`: Google may use what is sent to improve its products. `paid`: it may not. */
export type FreeCloudTier = 'free' | 'paid';

export interface FreeReaderEnv {
  /** "on" turns the free cloud reader on. Anything else (the default): off. */
  FREE_CLOUD_READER?: string;
  /** SECRET (Pages dashboard, encrypted). Never read except to build the provider. */
  GEMINI_API_KEY?: string;
  /** The Gemini model (default DEFAULT_FREE_CLOUD_MODEL). */
  GEMINI_MODEL?: string;
  /** "free" (default) or "paid": which notice the app shows. Set "paid" with a paid key. */
  GEMINI_TIER?: string;
  /** Pages read per day across the whole site (default 50, kept below the free tier's daily limit). */
  FREE_CLOUD_DAILY_PAGES?: string;
  /** Pages read per day by one visitor (default 5). */
  FREE_CLOUD_VISITOR_DAILY_PAGES?: string;
  /** Pages read per minute across the whole site (default 4, below the free tier's per-minute limit). */
  FREE_CLOUD_PAGES_PER_MINUTE?: string;
  /** "json" (default) or "compact", as INVOICE_FORMAT on the Worker. */
  FREE_CLOUD_FORMAT?: string;
  /** Output token budget per page (default 16000: Gemini counts thinking against it). */
  FREE_CLOUD_MAX_TOKENS?: string;
  /** KV store for the counts. Without it nothing can be counted, so the reader stays off. */
  READER_USAGE?: KvLike;
}

export const DEFAULT_FREE_CLOUD_MODEL = 'gemini-4-hydrogen';

export interface FreeReaderSettings {
  enabled: boolean;
  model: string;
  tier: FreeCloudTier;
  dailyPages: number;
  visitorDailyPages: number;
  pagesPerMinute: number;
  format: ReturnType<typeof parseInvoiceFormat>;
  maxTokens: number;
}

function int(v: string | undefined, fallback: number, min = 0): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function readFreeReaderSettings(env: FreeReaderEnv): FreeReaderSettings {
  return {
    enabled:
      env.FREE_CLOUD_READER?.trim().toLowerCase() === 'on' &&
      Boolean(env.GEMINI_API_KEY) &&
      Boolean(env.READER_USAGE),
    model: env.GEMINI_MODEL?.trim() || DEFAULT_FREE_CLOUD_MODEL,
    tier: env.GEMINI_TIER?.trim().toLowerCase() === 'paid' ? 'paid' : 'free',
    dailyPages: int(env.FREE_CLOUD_DAILY_PAGES, 50),
    visitorDailyPages: int(env.FREE_CLOUD_VISITOR_DAILY_PAGES, 5),
    pagesPerMinute: int(env.FREE_CLOUD_PAGES_PER_MINUTE, 4, 1),
    format: parseInvoiceFormat(env.FREE_CLOUD_FORMAT),
    maxTokens: int(env.FREE_CLOUD_MAX_TOKENS, 16_000, MAX_TOKENS.invoice),
  };
}

export type FreeCloudErrorCode =
  | 'not_enabled'
  | 'invalid_request'
  | 'too_large'
  | 'forbidden'
  | 'daily_limit'
  | 'visitor_limit'
  | 'busy'
  | 'refused'
  | 'provider_error'
  | 'server';

export interface FreeCloudErrorBody {
  error: { code: FreeCloudErrorCode; message: string };
}

export interface FreeCloudStatus {
  enabled: boolean;
  provider: 'google';
  tier: FreeCloudTier;
  /** Pages one visitor may read per day. */
  visitorDailyPages: number;
  maxPagesPerRead: number;
}

export interface FreeReaderDeps {
  provider: VisionProvider | null;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function fail(status: number, code: FreeCloudErrorCode, message: string): Response {
  const body: FreeCloudErrorBody = { error: { code, message } };
  return json(status, body);
}

const isJpeg = (b: Uint8Array): boolean =>
  b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** Kampala date (UTC+3, no daylight saving) as YYYY-MM-DD. */
export function kampalaDay(nowMs: number): string {
  return new Date(nowMs + 3 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * The visitor's key for one day: a hash of the day and the connecting address, so the address
 * itself is never stored, and yesterday's key cannot be linked to today's.
 */
export async function visitorKey(day: string, address: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`free-reader|${day}|${address}`),
  );
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const TWO_DAYS = 2 * 24 * 3600;

async function getCount(kv: KvLike, key: string): Promise<number> {
  const v = Number.parseInt((await kv.get(key)) ?? '0', 10);
  return Number.isInteger(v) && v > 0 ? v : 0;
}

/**
 * Counts in KV. KV is eventually consistent, so two reads at the same moment may both pass a cap:
 * the caps are a guard against runaway use, not an exact meter.
 */
interface Counts {
  site: string;
  visitor: string;
  minute: string;
}

async function add(kv: KvLike, keys: Counts, pages: number, ttlMinute: number): Promise<void> {
  const [s, v, m] = await Promise.all([
    getCount(kv, keys.site),
    getCount(kv, keys.visitor),
    getCount(kv, keys.minute),
  ]);
  await Promise.all([
    kv.put(keys.site, String(Math.max(0, s + pages)), { expirationTtl: TWO_DAYS }),
    kv.put(keys.visitor, String(Math.max(0, v + pages)), { expirationTtl: TWO_DAYS }),
    kv.put(keys.minute, String(Math.max(0, m + pages)), { expirationTtl: ttlMinute }),
  ]);
}

function statusOf(settings: FreeReaderSettings): FreeCloudStatus {
  return {
    enabled: settings.enabled,
    provider: 'google',
    tier: settings.tier,
    visitorDailyPages: settings.visitorDailyPages,
    maxPagesPerRead: Math.min(MAX_INVOICE_PAGES, Math.max(1, settings.visitorDailyPages)),
  };
}

/** Same-site only: a page on another site must not spend this site's allowance. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function tokensOf(results: VisionResult[]): { inputTokens: number; outputTokens: number } {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const r of results) {
    if (r.ok && r.usage) {
      inputTokens += r.usage.inputTokens;
      outputTokens += r.usage.outputTokens;
    }
  }
  return { inputTokens, outputTokens };
}

function reasonOf(r: VisionResult): string {
  if (r.ok) return 'unparsable';
  if (r.reason === 'api_status' && r.status) return `api_${String(r.status)}`;
  return r.reason ?? r.kind;
}

export async function handleFreeReader(
  request: Request,
  env: FreeReaderEnv,
  deps: FreeReaderDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const settings = readFreeReaderSettings(env);
  if (url.pathname === FREE_CLOUD_PATHS.status) {
    if (request.method !== 'GET') return fail(405, 'invalid_request', 'Use GET');
    return json(
      200,
      statusOf({ ...settings, enabled: settings.enabled && deps.provider !== null }),
    );
  }
  if (url.pathname !== FREE_CLOUD_PATHS.invoice) {
    return fail(404, 'invalid_request', 'Unknown address');
  }
  if (request.method !== 'POST') return fail(405, 'invalid_request', 'Use POST');
  const kv = env.READER_USAGE;
  if (!settings.enabled || !kv || !deps.provider) {
    return fail(503, 'not_enabled', 'Reading in the cloud is not available. Read on this device.');
  }
  if (!sameOrigin(request)) return fail(403, 'forbidden', 'Not allowed from this page');

  // The photos.
  if (!(request.headers.get('content-type') ?? '').includes('multipart/form-data')) {
    return fail(400, 'invalid_request', 'Send the photos as multipart/form-data');
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_INVOICE_PAGES * MAX_IMAGE_BYTES + 100_000) {
    return fail(413, 'too_large', 'The photos are too large');
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, 'invalid_request', 'The upload could not be read');
  }
  const images: Uint8Array[] = [];
  for (const part of form.getAll('image')) {
    if (typeof part === 'string') return fail(400, 'invalid_request', 'A photo is not a file');
    if (part.size > MAX_IMAGE_BYTES) return fail(413, 'too_large', 'A photo is too large');
    const bytes = new Uint8Array(await part.arrayBuffer());
    if (!isJpeg(bytes)) return fail(400, 'invalid_request', 'Photos must be JPEG');
    images.push(bytes);
  }
  const maxPages = statusOf(settings).maxPagesPerRead;
  if (images.length === 0) return fail(400, 'invalid_request', 'Send at least one photo');
  if (images.length > maxPages) {
    return fail(400, 'invalid_request', `At most ${String(maxPages)} pages at a time`);
  }

  // The caps, checked and counted before the model is called.
  const nowMs = deps.now();
  const day = kampalaDay(nowMs);
  const minute = Math.floor(nowMs / 60_000);
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const keys: Counts = {
    site: `free:site:${day}`,
    visitor: `free:visitor:${day}:${await visitorKey(day, address)}`,
    minute: `free:minute:${String(minute)}`,
  };
  const pages = images.length;
  const [site, visitor, perMinute] = await Promise.all([
    getCount(kv, keys.site),
    getCount(kv, keys.visitor),
    getCount(kv, keys.minute),
  ]);
  const refuse = (status: number, code: FreeCloudErrorCode, message: string): Response => {
    deps.log({ route: 'free-invoice', status, code, pages });
    return fail(status, code, message);
  };
  if (visitor + pages > settings.visitorDailyPages) {
    return refuse(
      429,
      'visitor_limit',
      `You have used today's ${String(settings.visitorDailyPages)} free cloud pages. Read on this device, or try again tomorrow.`,
    );
  }
  if (site + pages > settings.dailyPages) {
    return refuse(
      429,
      'daily_limit',
      'The free cloud reader is full for today. Read on this device, or try again tomorrow.',
    );
  }
  if (perMinute + pages > settings.pagesPerMinute) {
    return refuse(
      429,
      'busy',
      'The free cloud reader is busy. Try again in a minute, or read on this device.',
    );
  }
  // 120 s, the shortest KV allows above a minute.
  await add(kv, keys, pages, 120);

  const started = deps.now();
  const results = await readAll(
    deps.provider,
    images,
    settings.model,
    invoicePromptFor(settings.format),
    settings.maxTokens,
    CLOUD_TIMEOUT_MS.invoice - 3000,
    // One page at a time: a free-tier key allows only a few requests a minute.
    1,
    false,
  );
  let badRows = 0;
  const answers = results.map((r) => {
    if (!r.ok) return null;
    const reply = parseInvoiceReply(r.text, settings.format);
    if (!reply) return null;
    badRows += reply.badRows;
    return reply.answer;
  });
  const okPages = answers.filter((a) => a !== null).length;
  const failed = results.flatMap((r, i) =>
    answers[i] === null
      ? [
          {
            page: i + 1,
            reason: reasonOf(r),
            ms: r.latencyMs,
            ...(!r.ok && r.apiError ? { apiError: r.apiError } : {}),
          },
        ]
      : [],
  );
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    deps.log({
      route: 'free-invoice',
      status,
      pages,
      okPages,
      ms: deps.now() - started,
      model: settings.model,
      provider: deps.provider?.name ?? 'unknown',
      ...tokensOf(results),
      ...(failed.length > 0 ? { failed } : {}),
      ...extra,
    });

  // Hand back the pages the model never ran on: the service refused the request (an HTTP error,
  // "too many requests" included) or was not reached. A timeout, a cut-off or an empty answer may
  // have been billed, so those pages stay counted.
  const neverRan = results.filter(
    (r) => !r.ok && (r.reason === 'api_status' || r.reason === 'unreachable'),
  ).length;
  if (neverRan > 0) await add(kv, keys, -neverRan, 120);

  if (okPages === 0) {
    if (results.some((r) => !r.ok && r.reason === 'api_status' && r.status === 429)) {
      log(429, { code: 'busy' });
      return fail(
        429,
        'busy',
        'Google is busy right now. Try again later, or read on this device.',
      );
    }
    if (results.some((r) => !r.ok && r.kind === 'refusal')) {
      log(422, { code: 'refused' });
      return fail(
        422,
        'refused',
        'The cloud reader declined to read this photo. Read on this device.',
      );
    }
    log(502, { code: 'provider_error' });
    return fail(
      502,
      'provider_error',
      'The cloud reader could not read this just now. Try again later, or read on this device.',
    );
  }

  const used = Math.min(settings.visitorDailyPages, visitor + pages - neverRan);
  const body: CloudInvoiceResponse = invoiceBodyFrom(answers, badRows, nowMs, {
    model: settings.model,
    latencyMs: Math.max(0, deps.now() - started),
    images: pages,
    promptVersion: promptVersionFor('invoice', settings.format),
    allowance: {
      entitled: false,
      used,
      limit: settings.visitorDailyPages,
      resetsOn: kampalaDay(nowMs + 24 * 3_600_000),
    },
  });
  log(200, { lines: body.lines.length });
  return json(200, body);
}

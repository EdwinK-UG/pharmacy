import {
  CLOUD_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  MAX_INVOICE_PAGES,
  type CloudInvoiceResponse,
} from '@dawa/cloud-reading';
import {
  freeReaderPromptFor,
  freeReaderPromptVersion,
  parseInvoiceFormat,
  parseInvoiceReply,
} from '../invoice-read.js';
import { parseGeminiThinkingLevel, type GeminiThinkingLevel } from '../gemini-provider.js';
import { MAX_TOKENS } from '../prompts.js';
import type { VisionProvider, VisionResult } from '../provider.js';
import { invoiceBodyFrom, readAll } from '../read-pages.js';
import { givePagesBack, readCounts, takePages, type D1Like, type UsageLimit } from './usage-db.js';

/**
 * The free cloud reader of the standalone Invoice Reader (ADR-036): a Pages Function on the
 * reader's own site, with no licence. It reads invoice photos with the same prompt, the same
 * parsing and the same reply as the licensed Worker, through any VisionProvider (Gemini today).
 *
 * Off unless FREE_CLOUD_READER is "on", the provider's key is set and the READER_DB database is
 * bound. Pages are counted before the model is called, each limit checked and counted in one step
 * (usage-db.ts): a site-wide cap per day, a cap per visitor per day and a site-wide cap per minute
 * (sized for a free-tier key). A page that gave the visitor nothing is handed back to the visitor,
 * and to the site's counts too when the model never ran on it. The model service saying "too many
 * requests" is passed on as `busy`, never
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
  /**
   * SECRET (Pages dashboard, encrypted). Read only to build the provider and as the key of the
   * one-way visitor hash. Never logged or sent anywhere but to Google.
   */
  GEMINI_API_KEY?: string;
  /** The Gemini model (default DEFAULT_FREE_CLOUD_MODEL). */
  GEMINI_MODEL?: string;
  /**
   * How hard the model thinks: MINIMAL, LOW (the default), MEDIUM or HIGH, or "default" to
   * leave it to the model. Not every model takes every level; a model that does not answers 400.
   */
  GEMINI_THINKING_LEVEL?: string;
  /** "free" (default) or "paid": which notice the app shows. Set "paid" with a paid key. */
  GEMINI_TIER?: string;
  /** Pages read per day across the whole site (default 50, kept below the free tier's daily limit). */
  FREE_CLOUD_DAILY_PAGES?: string;
  /** Pages read per day by one visitor (default 5). */
  FREE_CLOUD_VISITOR_DAILY_PAGES?: string;
  /**
   * Pages one visitor may send to the model per day, whether they worked or not (default twice
   * FREE_CLOUD_VISITOR_DAILY_PAGES). Never handed back for a page the model ran on, so one visitor
   * whose pages keep failing cannot use up the site's day.
   */
  FREE_CLOUD_VISITOR_DAILY_TRIES?: string;
  /** Pages read per minute across the whole site (default 4, below the free tier's per-minute limit). */
  FREE_CLOUD_PAGES_PER_MINUTE?: string;
  /** "json" (default) or "compact", as INVOICE_FORMAT on the Worker. */
  FREE_CLOUD_FORMAT?: string;
  /** Output token budget per page (default 16000: Gemini counts thinking against it). */
  FREE_CLOUD_MAX_TOKENS?: string;
  /** D1 database for the counts. Without it nothing can be counted, so the reader stays off. */
  READER_DB?: D1Like;
}

export const DEFAULT_FREE_CLOUD_MODEL = 'gemini-4-hydrogen';

/**
 * LOW unless set: reading a table off a photo needs little reasoning, and a long think made a
 * one-page read run out of time or out of output tokens. "default" leaves it to the model.
 */
export const DEFAULT_FREE_CLOUD_THINKING: GeminiThinkingLevel = 'LOW';

export function freeReaderThinkingLevel(env: FreeReaderEnv): GeminiThinkingLevel | undefined {
  const text = env.GEMINI_THINKING_LEVEL?.trim();
  if (!text) return DEFAULT_FREE_CLOUD_THINKING;
  if (text.toLowerCase() === 'default') return undefined;
  return parseGeminiThinkingLevel(text) ?? DEFAULT_FREE_CLOUD_THINKING;
}

export interface FreeReaderSettings {
  enabled: boolean;
  model: string;
  tier: FreeCloudTier;
  dailyPages: number;
  visitorDailyPages: number;
  visitorDailyTries: number;
  pagesPerMinute: number;
  format: ReturnType<typeof parseInvoiceFormat>;
  maxTokens: number;
}

function int(v: string | undefined, fallback: number, min = 0): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function readFreeReaderSettings(env: FreeReaderEnv): FreeReaderSettings {
  const visitorDailyPages = int(env.FREE_CLOUD_VISITOR_DAILY_PAGES, 5);
  return {
    enabled:
      env.FREE_CLOUD_READER?.trim().toLowerCase() === 'on' &&
      Boolean(env.GEMINI_API_KEY) &&
      Boolean(env.READER_DB),
    model: env.GEMINI_MODEL?.trim() || DEFAULT_FREE_CLOUD_MODEL,
    tier: env.GEMINI_TIER?.trim().toLowerCase() === 'paid' ? 'paid' : 'free',
    dailyPages: int(env.FREE_CLOUD_DAILY_PAGES, 50),
    visitorDailyPages,
    visitorDailyTries: int(env.FREE_CLOUD_VISITOR_DAILY_TRIES, 2 * visitorDailyPages),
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
  | 'slow'
  | 'key_invalid'
  | 'model_not_found'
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
 * The address a visitor is counted under. IPv4 is kept whole. IPv6 is cut to its /64 block, the
 * part a home or office network is given, so one network cannot pass the visitor limit by moving
 * through its many addresses. An IPv4 address written as IPv6 ("::ffff:a.b.c.d") counts as IPv4.
 * Anything that does not parse is used as it is.
 */
export function visitorAddress(raw: string): string {
  const a =
    raw
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  if (!a.includes(':')) return a;
  let text = a;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return a;
    const hi = ((b[0] ?? 0) << 8) | (b[1] ?? 0);
    const lo = ((b[2] ?? 0) << 8) | (b[3] ?? 0);
    text = `${text.slice(0, v4.index)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return a;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  const fill = tail === null ? 0 : 8 - head.length - tail.length;
  if (fill < 0 || (tail !== null && fill === 0)) return a;
  const groups = tail === null ? head : [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  const n = groups.map((g) => Number.parseInt(g, 16));
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) {
    const [p, q] = [n[6] ?? 0, n[7] ?? 0];
    return `${String(p >> 8)}.${String(p & 255)}.${String(q >> 8)}.${String(q & 255)}`;
  }
  return `${n
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/**
 * The visitor's key for one day: a keyed hash (HMAC) of the day and the visitor's address, keyed
 * with the site's secret. The address itself is never stored, yesterday's key cannot be linked to
 * today's, and without the secret the key cannot be turned back into an address by trying them all.
 */
export async function visitorKey(day: string, address: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(`free-reader-visitor|${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, utf8(`${day}|${visitorAddress(address)}`));
  return [...new Uint8Array(mac)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function statusOf(settings: FreeReaderSettings): FreeCloudStatus {
  return {
    enabled: settings.enabled,
    provider: 'google',
    tier: settings.tier,
    visitorDailyPages: settings.visitorDailyPages,
    // No read may be larger than any limit it is counted against, or it could never go through.
    maxPagesPerRead: Math.max(
      1,
      Math.min(
        MAX_INVOICE_PAGES,
        settings.visitorDailyPages,
        settings.visitorDailyTries,
        settings.pagesPerMinute,
      ),
    ),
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
    // Failed answers are counted too: Google bills (and limits) them the same.
    if (r.usage) {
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

/**
 * One failed page for the log: why, how long, Google's HTTP status, its error type, message and
 * reason code (cleaned, no key), its finish word and the tokens used. Never a word of the answer:
 * for an answer that could not be parsed, only its length.
 */
function failureOf(r: VisionResult, page: number): Record<string, unknown> {
  if (r.ok) {
    return {
      page,
      reason: 'unparsable',
      ms: r.latencyMs,
      chars: r.text.length,
      ...(r.usage ? { outputTokens: r.usage.outputTokens } : {}),
    };
  }
  return {
    page,
    reason: reasonOf(r),
    ms: r.latencyMs,
    ...(r.status ? { httpStatus: r.status } : {}),
    ...(r.apiError ? { apiError: r.apiError } : {}),
    ...(r.finishReason ? { finish: r.finishReason } : {}),
    ...(r.usage ? { outputTokens: r.usage.outputTokens } : {}),
  };
}

const apiStatus = (r: VisionResult, ...statuses: number[]): boolean =>
  !r.ok && r.reason === 'api_status' && statuses.includes(r.status ?? 0);

/** Google turned the key down: 401, 403, or a 400 whose reason names the key. */
const keyRefused = (r: VisionResult): boolean =>
  apiStatus(r, 401, 403) || (apiStatus(r, 400) && !r.ok && /API_KEY/i.test(r.apiError?.code ?? ''));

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
  const db = env.READER_DB;
  const secret = env.GEMINI_API_KEY;
  if (!settings.enabled || !db || !secret || !deps.provider) {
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

  // The caps, each checked and counted in one step, before the model is called.
  const nowMs = deps.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const day = kampalaDay(nowMs);
  const minute = Math.floor(nowMs / 60_000);
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const keepDay = nowSeconds + 2 * 24 * 3600;
  const visitorHash = await visitorKey(day, address, secret);
  const limits = {
    visitor: {
      key: `visitor:${day}:${visitorHash}`,
      cap: settings.visitorDailyPages,
      expires: keepDay,
    },
    // Pages this visitor had the model run, worked or not: handed back only when it never ran.
    tried: {
      key: `tried:${day}:${visitorHash}`,
      cap: settings.visitorDailyTries,
      expires: keepDay,
    },
    site: { key: `site:${day}`, cap: settings.dailyPages, expires: keepDay },
    minute: {
      key: `minute:${String(minute)}`,
      cap: settings.pagesPerMinute,
      expires: (minute + 2) * 60,
    },
  } satisfies Record<string, UsageLimit>;
  const keys = [limits.visitor.key, limits.tried.key, limits.site.key, limits.minute.key];
  const pages = images.length;
  const refuse = (status: number, code: FreeCloudErrorCode, message: string): Response => {
    deps.log({ route: 'free-invoice', status, code, pages });
    return fail(status, code, message);
  };
  let taken;
  try {
    taken = await takePages(
      db,
      [limits.visitor, limits.tried, limits.site, limits.minute],
      pages,
      nowSeconds,
    );
  } catch (e) {
    deps.log({
      route: 'free-invoice',
      status: 503,
      code: 'usage_store',
      error: e instanceof Error ? e.name : 'unknown',
    });
    return fail(503, 'not_enabled', 'Reading in the cloud is not available. Read on this device.');
  }
  if (!taken.ok) {
    if (taken.over.includes(limits.visitor.key)) {
      return refuse(
        429,
        'visitor_limit',
        `You have used today's ${String(settings.visitorDailyPages)} free cloud pages. Read on this device, or try again tomorrow.`,
      );
    }
    if (taken.over.includes(limits.tried.key)) {
      return refuse(
        429,
        'visitor_limit',
        'You have tried the free cloud reader enough for today. Read on this device, or try again tomorrow.',
      );
    }
    if (taken.over.includes(limits.site.key)) {
      return refuse(
        429,
        'daily_limit',
        'The free cloud reader is full for today. Read on this device, or try again tomorrow.',
      );
    }
    return refuse(
      429,
      'busy',
      'The free cloud reader is busy. Try again in a minute, or read on this device.',
    );
  }

  const started = deps.now();
  // Hands pages back; a failure here only costs the visitor some of today's allowance.
  const giveBack = async (backKeys: string[], n: number): Promise<void> => {
    try {
      await givePagesBack(db, backKeys, n);
    } catch (e) {
      deps.log({
        route: 'free-invoice',
        code: 'give_back_failed',
        error: e instanceof Error ? e.name : 'unknown',
      });
    }
  };
  let results: VisionResult[];
  let answers: (Record<string, unknown> | null)[];
  let badRows = 0;
  try {
    results = await readAll(
      deps.provider,
      images,
      settings.model,
      freeReaderPromptFor(settings.format),
      settings.maxTokens,
      CLOUD_TIMEOUT_MS.invoice - 3000,
      // One page at a time: a free-tier key allows only a few requests a minute.
      1,
      false,
    );
    answers = results.map((r) => {
      if (!r.ok) return null;
      const reply = parseInvoiceReply(r.text, settings.format);
      if (!reply) return null;
      badRows += reply.badRows;
      return reply.answer;
    });
  } catch (e) {
    // Not expected (a provider returns its failures), but a crash gives the visitor nothing. Pages
    // tried stay counted: the model may have run.
    await giveBack([limits.visitor.key], pages);
    deps.log({
      route: 'free-invoice',
      status: 500,
      code: 'server',
      pages,
      error: e instanceof Error ? e.name : 'unknown',
    });
    return fail(500, 'server', 'The cloud reader failed. Read on this device.');
  }
  const okPages = answers.filter((a) => a !== null).length;
  const failed = results.flatMap((r, i) => (answers[i] === null ? [failureOf(r, i + 1)] : []));
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    deps.log({
      route: 'free-invoice',
      status,
      pages,
      okPages,
      ms: deps.now() - started,
      model: settings.model,
      thinking: freeReaderThinkingLevel(env) ?? 'default',
      provider: deps.provider?.name ?? 'unknown',
      ...tokensOf(results),
      ...(failed.length > 0 ? { failed } : {}),
      ...extra,
    });

  // A page that gave the visitor nothing is not counted against the visitor's pages read. The
  // visitor's pages tried and the site's day and minute counts guard the key's own limits at
  // Google, so they are handed back only for a page Google never ran: it refused the request (an
  // HTTP error, "too many requests" included) or was not reached. A timeout, a cut-off, an empty
  // or unreadable answer may have used the key's allowance, so those pages stay counted there:
  // one visitor whose pages keep failing stops at their pages tried, not at the site's day.
  const neverRan = results.filter(
    (r) => !r.ok && (r.reason === 'api_status' || r.reason === 'unreachable'),
  ).length;
  const nothingBack = pages - okPages;
  if (neverRan > 0) await giveBack(keys, neverRan);
  if (nothingBack > neverRan) await giveBack([limits.visitor.key], nothingBack - neverRan);

  if (okPages === 0) {
    if (results.some(keyRefused)) {
      log(502, { code: 'key_invalid' });
      return fail(
        502,
        'key_invalid',
        'The cloud reader is not set up right: Google did not accept its key. Read on this device for now.',
      );
    }
    if (results.some((r) => apiStatus(r, 404))) {
      log(502, { code: 'model_not_found' });
      return fail(
        502,
        'model_not_found',
        'The cloud reader is not set up right: Google does not know the model it asked for. Read on this device for now.',
      );
    }
    if (results.some((r) => apiStatus(r, 429))) {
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
    if (results.every((r) => !r.ok && r.kind === 'timeout')) {
      log(504, { code: 'slow' });
      return fail(
        504,
        'slow',
        'The cloud reader took too long on this page. Try again, or read on this device.',
      );
    }
    log(502, { code: 'provider_error' });
    return fail(
      502,
      'provider_error',
      'The cloud reader could not read this just now. Try again later, or read on this device.',
    );
  }

  let used = Math.min(settings.visitorDailyPages, okPages);
  try {
    used = Math.min(
      settings.visitorDailyPages,
      (await readCounts(db, [limits.visitor.key])).get(limits.visitor.key) ?? used,
    );
  } catch {
    // The count is only shown to the visitor; the read itself succeeded.
  }
  const body: CloudInvoiceResponse = invoiceBodyFrom(answers, badRows, nowMs, {
    model: settings.model,
    latencyMs: Math.max(0, deps.now() - started),
    images: pages,
    promptVersion: freeReaderPromptVersion(settings.format),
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

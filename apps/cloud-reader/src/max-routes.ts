import {
  CLOUD_MATCH_TIMEOUT_MS,
  CLOUD_MAX_TIMEOUT_MS,
  CLOUD_TIMEOUT_MS,
  DEVICE_PROOF_PURPOSE,
  MAX_MATCH_BODY_BYTES,
  MAX_MATCH_CANDIDATES,
  MAX_MATCH_LINES,
  MAX_MATCH_TEXT,
  matchBinding,
  toB64,
  type CloudErrorBody,
  type CloudErrorCode,
  type CloudMatchCandidate,
  type CloudMatchLine,
  type CloudMatchResponse,
} from '@dawa/cloud-reading';
import { authenticate, SESSION_TTL } from './entitlement.js';
import type { Settings } from './env.js';
import { json } from './http.js';
import type { Deps } from './index.js';
import {
  applyReview,
  clean,
  MATCH_PROMPT_VERSION,
  matchPromptFor,
  parseMatch,
  parseReview,
  REVIEW_PROMPT_VERSION,
  reviewPromptFor,
} from './max.js';
import type { VisionProvider, VisionResult } from './provider.js';
import { parseCloudProviderId, type CloudProviderId } from './providers.js';
import { normalizeInvoicePage, type InvoicePage } from './sanity.js';

/**
 * Cloud reading Max (ADR-040) on the Worker: the check of each page read, and the product match.
 * Both run only when MAX_READING is "on". A Max read counts as MAX_WEIGHT pages against every limit,
 * which covers the read, the check and the one product match that may follow it.
 */
export const MAX_WEIGHT = 3;
/** Output budget of the match: short answers, but Gemini counts its thinking against it. */
export const MATCH_MAX_TOKENS = 8000;

/** Time left for the check once the read has had its share, so the app's wait is not passed. */
export const REVIEW_TIMEOUT_MS = CLOUD_MAX_TIMEOUT_MS - CLOUD_TIMEOUT_MS.invoice - 6000;

function fail(status: number, code: CloudErrorCode, message: string): Response {
  const body: CloudErrorBody = { error: { code, message } };
  return json(status, body);
}

export interface ReviewInput {
  provider: VisionProvider;
  model: string;
  images: readonly Uint8Array[];
  /** The first read of each page (null where it gave nothing usable). */
  answers: readonly (Record<string, unknown> | null)[];
  nowMs: number;
  maxTokens: number;
  parallel: number;
}

export interface ReviewOutcome {
  /** Each page after the check (the first read where the check failed); null where the read failed. */
  pages: (InvoicePage | null)[];
  /** The check's calls, for tokens in the log. */
  results: VisionResult[];
  /** How many values the check changed or called unclear. */
  changed: number;
  /** Pages whose check failed (they keep the first read). */
  failed: number;
  notes: string[];
  promptVersion: string;
}

/** Checks every page that was read, with its photo and its first read, at most `parallel` at once. */
export async function reviewPages(input: ReviewInput): Promise<ReviewOutcome> {
  const { provider, model, images, answers, nowMs, maxTokens, parallel } = input;
  const pages: (InvoicePage | null)[] = answers.map((a) =>
    a === null ? null : normalizeInvoicePage(a, nowMs),
  );
  const todo = answers.flatMap((a, i) => (a === null ? [] : [i]));
  const results: VisionResult[] = [];
  let changed = 0;
  const failedPages: number[] = [];
  const notes: string[] = [];
  for (let k = 0; k < todo.length; k += Math.max(1, parallel)) {
    const slice = todo.slice(k, k + Math.max(1, parallel));
    const out = await Promise.all(
      slice.map((i) =>
        provider.read({
          model,
          prompt: reviewPromptFor(answers[i] as Record<string, unknown>),
          imageBase64: toB64(images[i] as Uint8Array),
          maxTokens,
          timeoutMs: REVIEW_TIMEOUT_MS,
        }),
      ),
    );
    out.forEach((r, j) => {
      const i = slice[j] as number;
      results.push(r);
      const first = pages[i] as InvoicePage;
      const review = r.ok ? parseReview(r.text) : null;
      if (!review) {
        failedPages.push(i);
        return;
      }
      const checked = applyReview(first, normalizeInvoicePage(review.page, nowMs), review.changes);
      changed += checked.changed;
      notes.push(...checked.notes);
      pages[i] = checked.page;
    });
  }
  if (failedPages.length > 0) {
    failedPages.sort((a, b) => a - b);
    notes.push(
      `The check could not run on page ${failedPages.map((p) => String(p + 1)).join(', ')}. Those lines are the first read only.`,
    );
  }
  return {
    pages,
    results,
    changed,
    failed: failedPages.length,
    notes,
    promptVersion: REVIEW_PROMPT_VERSION,
  };
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? clean(v, max) : '');
const optStr = (v: unknown, max: number): string | undefined => {
  const s = str(v, max);
  return s === '' ? undefined : s;
};

/** The match request, checked and trimmed; a string says what is wrong with it. */
export function parseMatchBody(
  raw: unknown,
): { licence: string; session: string; provider: string | null; lines: CloudMatchLine[] } | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return 'The request is not a JSON object';
  const r = raw as Record<string, unknown>;
  if (typeof r.licence !== 'string' || r.licence === '') return 'No licence was sent';
  const session = typeof r.session === 'string' ? r.session.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(session)) return 'No read session was sent';
  if (!Array.isArray(r.lines) || r.lines.length === 0) return 'No lines were sent';
  if (r.lines.length > MAX_MATCH_LINES) return `At most ${String(MAX_MATCH_LINES)} lines at once`;
  const lines: CloudMatchLine[] = [];
  const seen = new Set<number>();
  for (const l of r.lines) {
    if (!l || typeof l !== 'object') return 'A line is not an object';
    const lr = l as Record<string, unknown>;
    const line = lr.line;
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > 10_000) {
      return 'A line has no line number';
    }
    if (seen.has(line)) return 'Two lines have the same number';
    seen.add(line);
    if (!Array.isArray(lr.candidates)) return 'A line has no candidates';
    if (lr.candidates.length > MAX_MATCH_CANDIDATES) {
      return `At most ${String(MAX_MATCH_CANDIDATES)} candidates per line`;
    }
    const candidates: CloudMatchCandidate[] = [];
    for (const c of lr.candidates) {
      if (!c || typeof c !== 'object') return 'A candidate is not an object';
      const cr = c as Record<string, unknown>;
      const id = str(cr.id, 80);
      const name = str(cr.name, MAX_MATCH_TEXT);
      if (id === '' || name === '') return 'A candidate has no id or name';
      const strength = optStr(cr.strength, 60);
      const form = optStr(cr.form, 40);
      const packs = Array.isArray(cr.packs)
        ? cr.packs
            .slice(0, 4)
            .map((x) => str(x, 40))
            .filter((x) => x !== '')
        : [];
      candidates.push({
        id,
        name,
        ...(strength ? { strength } : {}),
        ...(form ? { form } : {}),
        ...(packs.length > 0 ? { packs } : {}),
      });
    }
    const description = str(lr.description, MAX_MATCH_TEXT);
    if (description === '' || candidates.length === 0) continue;
    lines.push({ line, description, packText: str(lr.packText, 60), candidates });
  }
  if (lines.length === 0) return 'No line has both a description and candidates';
  const provider = typeof r.provider === 'string' && r.provider.trim() !== '' ? r.provider : null;
  return { licence: r.licence, session, provider, lines };
}

/**
 * POST /v1/match/invoice: for the lines of a Max read that the app's own product search could not
 * settle, the model picks one of that line's candidates (the pharmacy's own products) or none.
 * Text only: no photo, no price, no stock level, no patient. One match per Max page read in the
 * same session; refused when there was no Max read.
 */
export async function handleMatch(
  request: Request,
  settings: Settings,
  deps: Deps,
  pick: (asked: CloudProviderId | undefined, features: readonly string[]) => CloudProviderId | null,
): Promise<Response> {
  if (!settings.maxReading) {
    return fail(400, 'invalid_request', 'Cloud reading Max is turned off.');
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_MATCH_BODY_BYTES) return fail(413, 'too_large', 'Too many lines at once');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_MATCH_BODY_BYTES) return fail(413, 'too_large', 'Too many lines at once');
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail(400, 'invalid_request', 'The request is not JSON');
  }
  const body = parseMatchBody(raw);
  if (typeof body === 'string') return fail(400, 'invalid_request', body);
  const asked = body.provider === null ? undefined : parseCloudProviderId(body.provider);
  if (body.provider !== null && !asked && settings.providerChoice) {
    return fail(400, 'invalid_request', 'Unknown cloud reader');
  }

  const nowMs = deps.now();
  const who = await authenticate({
    licenceJson: body.licence,
    deviceProof: request.headers.get('x-dawa-device'),
    purpose: DEVICE_PROOF_PURPOSE,
    bind: await matchBinding(bytes),
    nowMs,
    settings,
    usage: deps.usage,
    mismatchMessage: 'The device signature does not match the lines sent',
  });
  if (!who.ok) {
    deps.log({ kind: 'match', status: who.status, code: who.code });
    return fail(who.status, who.code, who.message);
  }
  const id = who.licence.licenceId;
  const minute = Math.floor(nowMs / 60_000);
  if ((await deps.usage.incr(`rl:${id}:${String(minute)}`, 120)) > settings.ratePerMinute) {
    return fail(429, 'rate_limited', 'Too many reads at once. Wait a minute.');
  }
  // Paid for by the Max read (it counts as MAX_WEIGHT pages): one match per Max page read.
  const allowedKey = `maxs:${id}:${body.session}`;
  const usedKey = `maxm:${id}:${body.session}`;
  const allowed = await deps.usage.get(allowedKey);
  const used = await deps.usage.incr(usedKey, SESSION_TTL);
  const giveBack = () => deps.usage.decr(usedKey, SESSION_TTL);
  if (used > allowed) {
    await giveBack();
    deps.log({ kind: 'match', status: 429, code: 'no_max_read' });
    return fail(
      429,
      'rate_limited',
      allowed === 0
        ? 'Product matching follows a Cloud reading Max read. Read the invoice with Max first.'
        : 'Product matching already ran for this invoice.',
    );
  }

  const providerId = pick(asked, who.licence.features);
  const provider = providerId ? deps.providers[providerId] : undefined;
  if (!providerId || !provider) {
    await giveBack();
    deps.log({ kind: 'match', status: 500, code: 'provider_not_set_up', provider: providerId });
    return fail(500, 'server', 'The cloud reader is not set up yet. Match the lines by hand.');
  }
  const model = settings.models[providerId];
  const started = deps.now();
  const r = await provider.read({
    model,
    prompt: matchPromptFor(body.lines),
    maxTokens: MATCH_MAX_TOKENS,
    timeoutMs: CLOUD_MATCH_TIMEOUT_MS - 3000,
  });
  const picks = r.ok ? parseMatch(r.text, body.lines) : null;
  // Counts, timings and tokens only: never a product name, a line or a licence.
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    deps.log({
      kind: 'match',
      status,
      lines: body.lines.length,
      candidates: body.lines.reduce((n, l) => n + l.candidates.length, 0),
      ms: deps.now() - started,
      model,
      provider: providerId,
      inputTokens: r.usage?.inputTokens ?? 0,
      outputTokens: r.usage?.outputTokens ?? 0,
      ...extra,
    });
  if (!picks) {
    // The model never answered: the match can be asked for again.
    if (!r.ok) await giveBack();
    log(502, { outcome: r.ok ? 'unparseable' : r.kind });
    return fail(
      502,
      'provider_error',
      'Product matching did not work this time. Match the lines by hand.',
    );
  }
  log(200, { picked: picks.filter((p) => p.pick !== null).length });
  const out: CloudMatchResponse = {
    kind: 'match',
    picks,
    meta: {
      model,
      provider: providerId,
      latencyMs: deps.now() - started,
      promptVersion: MATCH_PROMPT_VERSION,
    },
  };
  return json(200, out);
}

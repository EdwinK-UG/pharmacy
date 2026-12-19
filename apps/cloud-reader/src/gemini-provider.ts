import type {
  ApiErrorDetail,
  TokenUsage,
  VisionProvider,
  VisionRequest,
  VisionResult,
} from './provider.js';

/**
 * Google's Gemini API as a model provider (the same VisionProvider as DeepSeek): one
 * image and one prompt in, the model's text out. Plain `fetch` to the REST endpoint, no SDK, so it
 * runs in a Worker or a Pages Function without Node modules.
 *
 * The key goes in the `x-goog-api-key` header, never in the address, so it is never in a log line
 * that records the URL. Nothing is retried here: on the free tier a retry only spends the
 * per-minute allowance faster, so a 429 comes straight back to the caller.
 */
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiProviderOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  /**
   * How hard the model thinks before it answers (`generationConfig.thinkingConfig.thinkingLevel`).
   * Left out: the model's own default, which on newer models can be a long think. Reading a table
   * off a photo needs little reasoning, and thinking is slow and counts against the output budget.
   */
  thinkingLevel?: GeminiThinkingLevel;
}

/** The thinking levels Google documents for Gemini 3 and later. Older models answer 400 to any of them. */
export const GEMINI_THINKING_LEVELS = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'] as const;
export type GeminiThinkingLevel = (typeof GEMINI_THINKING_LEVELS)[number];

/** A thinking level from a setting, or undefined for "use the model's default" (or anything unknown). */
export function parseGeminiThinkingLevel(
  text: string | undefined,
): GeminiThinkingLevel | undefined {
  const level = text?.trim().toUpperCase() ?? '';
  return (GEMINI_THINKING_LEVELS as readonly string[]).includes(level)
    ? (level as GeminiThinkingLevel)
    : undefined;
}

/** Finish reasons that mean the service declined to answer (safety, recitation, blocked terms). */
const DECLINED = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'LANGUAGE',
]);

/** Finish reasons that mean the answer stopped before it was complete. */
const CUT_OFF = new Set(['MAX_TOKENS', 'CONTINUATION']);

/** Anything that looks like a Google API key or another long secret, removed from logged text. */
export function cleanGeminiMessage(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]*/g, 'AIza[removed]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * Google's error, made safe to log. v1beta sends `{error: {code: 400, status: "INVALID_ARGUMENT",
 * message, details: [{reason: "API_KEY_INVALID"}]}}`; newer pages document `code` as a word such as
 * `model_not_found`. Either way: the type (status or word code), the cleaned message, and the
 * first `details[].reason` as `code`.
 */
export function geminiErrorDetail(body: unknown): ApiErrorDetail {
  const err = (body as { error?: Record<string, unknown> } | null)?.error ?? {};
  const rawType =
    typeof err.status === 'string' ? err.status : typeof err.code === 'string' ? err.code : '';
  const type = /^[A-Za-z_]{1,60}$/.test(rawType) ? rawType : 'unknown';
  const message = typeof err.message === 'string' ? cleanGeminiMessage(err.message) : '';
  const details = Array.isArray(err.details) ? (err.details as unknown[]) : [];
  const reason = details
    .map((d) => (d as { reason?: unknown } | null)?.reason)
    .find((r): r is string => typeof r === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(r));
  return { type, message, ...(reason ? { code: reason } : {}) };
}

function usageOf(body: Record<string, unknown>): TokenUsage | undefined {
  const u = body.usageMetadata as Record<string, unknown> | undefined;
  if (!u) return undefined;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: n(u.promptTokenCount),
    // Thinking is billed as output, so it counts towards the cost here.
    outputTokens: n(u.candidatesTokenCount) + n(u.thoughtsTokenCount),
  };
}

/** The request body for one read. Exported for the tests and the eval, so both send what ships. */
export function buildGeminiBody(
  req: VisionRequest,
  thinkingLevel?: GeminiThinkingLevel,
): Record<string, unknown> {
  return {
    ...(req.system ? { system_instruction: { parts: [{ text: req.system }] } } : {}),
    contents: [
      {
        role: 'user',
        parts: [
          ...(req.imageBase64
            ? [{ inline_data: { mime_type: 'image/jpeg', data: req.imageBase64 } }]
            : []),
          { text: req.prompt },
        ],
      },
    ],
    // `disableThinking` is not sent: how thinking is turned off differs between Gemini models and a
    // wrong field is a 400. A thinking level is sent only when one is set for this provider.
    generationConfig: {
      maxOutputTokens: req.maxTokens,
      ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
    },
  };
}

export function createGeminiProvider(
  apiKey: string,
  opts: GeminiProviderOptions = {},
): VisionProvider {
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
  const now = opts.now ?? Date.now;
  const thinkingLevel = opts.thinkingLevel;
  return {
    name: 'gemini',
    async read(req: VisionRequest): Promise<VisionResult> {
      const started = now();
      const took = () => Math.max(0, now() - started);
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(req.model)) {
        return {
          ok: false,
          kind: 'error',
          reason: 'no_text',
          message: 'Bad model name',
          latencyMs: 0,
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs);
      let res: Response;
      try {
        res = await doFetch(`${base}/models/${req.model}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(buildGeminiBody(req, thinkingLevel)),
          signal: controller.signal,
        });
      } catch {
        clearTimeout(timer);
        return controller.signal.aborted
          ? {
              ok: false,
              kind: 'timeout',
              reason: 'timeout',
              message: 'No answer in time',
              latencyMs: took(),
            }
          : {
              ok: false,
              kind: 'error',
              reason: 'unreachable',
              message: 'The model service could not be reached',
              latencyMs: took(),
            };
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        body = null;
      } finally {
        clearTimeout(timer);
      }
      if (!body && controller.signal.aborted) {
        // The time ran out while the answer was still arriving.
        return {
          ok: false,
          kind: 'timeout',
          reason: 'timeout',
          status: res.status,
          message: 'No answer in time',
          latencyMs: took(),
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          kind: 'error',
          reason: 'api_status',
          status: res.status,
          apiError: geminiErrorDetail(body),
          message: `The model service answered ${String(res.status)}`,
          latencyMs: took(),
        };
      }
      if (!body) {
        return {
          ok: false,
          kind: 'error',
          reason: 'no_text',
          message: 'Unreadable answer',
          latencyMs: took(),
        };
      }
      const usage = usageOf(body);
      const feedback = body.promptFeedback as { blockReason?: unknown } | undefined;
      const candidate = (body.candidates as Record<string, unknown>[] | undefined)?.[0];
      const rawFinish = typeof candidate?.finishReason === 'string' ? candidate.finishReason : '';
      const finish = /^[A-Z_]{1,40}$/.test(rawFinish) ? rawFinish : '';
      // What the log may keep about a failed answer: Google's finish word and the tokens, no text.
      const about = {
        ...(finish ? { finishReason: finish } : {}),
        ...(usage ? { usage } : {}),
      };
      if (feedback?.blockReason) {
        const block = String(feedback.blockReason);
        return {
          ok: false,
          kind: 'refusal',
          reason: 'refusal',
          message: 'Declined',
          latencyMs: took(),
          ...about,
          ...(/^[A-Z_]{1,40}$/.test(block) ? { finishReason: `BLOCKED_${block}` } : {}),
        };
      }
      if (DECLINED.has(finish)) {
        return {
          ok: false,
          kind: 'refusal',
          reason: 'refusal',
          message: 'Declined',
          latencyMs: took(),
          ...about,
        };
      }
      if (CUT_OFF.has(finish)) {
        return {
          ok: false,
          kind: 'error',
          reason: 'max_tokens',
          message: 'The answer was cut off',
          latencyMs: took(),
          ...about,
        };
      }
      const parts = (candidate?.content as { parts?: Record<string, unknown>[] } | undefined)
        ?.parts;
      const text = (parts ?? [])
        .filter((p) => p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text as string)
        .join('');
      if (!text.trim()) {
        return {
          ok: false,
          kind: 'error',
          reason: 'no_text',
          message: 'Empty answer',
          latencyMs: took(),
          ...about,
        };
      }
      return { ok: true, text, latencyMs: took(), ...(usage ? { usage } : {}) };
    },
  };
}

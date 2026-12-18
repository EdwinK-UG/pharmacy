import type {
  ApiErrorDetail,
  TokenUsage,
  VisionProvider,
  VisionRequest,
  VisionResult,
} from './provider.js';

/**
 * Google's Gemini API as a model provider (the same VisionProvider as Anthropic and Bedrock): one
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
}

/** Finish reasons that mean the service declined to answer (safety, recitation, blocked terms). */
const DECLINED = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'LANGUAGE',
]);

/** Anything that looks like a Google API key or another long secret, removed from logged text. */
export function cleanGeminiMessage(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]*/g, 'AIza[removed]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function errorDetail(body: unknown): ApiErrorDetail {
  const err = (body as { error?: Record<string, unknown> } | null)?.error ?? {};
  const rawType = typeof err.status === 'string' ? err.status : '';
  const type = /^[A-Za-z_]{1,60}$/.test(rawType) ? rawType : 'unknown';
  const message = typeof err.message === 'string' ? cleanGeminiMessage(err.message) : '';
  return { type, message };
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
export function buildGeminiBody(req: VisionRequest): Record<string, unknown> {
  return {
    ...(req.system ? { system_instruction: { parts: [{ text: req.system }] } } : {}),
    contents: [
      {
        role: 'user',
        parts: [
          { inline_data: { mime_type: 'image/jpeg', data: req.imageBase64 } },
          { text: req.prompt },
        ],
      },
    ],
    // `disableThinking` is not sent: how thinking is turned off differs between Gemini models and a
    // wrong field is a 400. The output budget is the only limit.
    generationConfig: { maxOutputTokens: req.maxTokens },
  };
}

export function createGeminiProvider(
  apiKey: string,
  opts: GeminiProviderOptions = {},
): VisionProvider {
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
  const now = opts.now ?? Date.now;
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
          body: JSON.stringify(buildGeminiBody(req)),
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
      if (!res.ok) {
        return {
          ok: false,
          kind: 'error',
          reason: 'api_status',
          status: res.status,
          apiError: errorDetail(body),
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
      const feedback = body.promptFeedback as { blockReason?: unknown } | undefined;
      if (feedback?.blockReason) {
        return {
          ok: false,
          kind: 'refusal',
          reason: 'refusal',
          message: 'Declined',
          latencyMs: took(),
        };
      }
      const candidate = (body.candidates as Record<string, unknown>[] | undefined)?.[0];
      const finish = typeof candidate?.finishReason === 'string' ? candidate.finishReason : '';
      if (DECLINED.has(finish)) {
        return {
          ok: false,
          kind: 'refusal',
          reason: 'refusal',
          message: 'Declined',
          latencyMs: took(),
        };
      }
      if (finish === 'MAX_TOKENS') {
        return {
          ok: false,
          kind: 'error',
          reason: 'max_tokens',
          message: 'The answer was cut off',
          latencyMs: took(),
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
        };
      }
      const usage = usageOf(body);
      return { ok: true, text, latencyMs: took(), ...(usage ? { usage } : {}) };
    },
  };
}

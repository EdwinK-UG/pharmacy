import type {
  ApiErrorDetail,
  TokenUsage,
  VisionProvider,
  VisionRequest,
  VisionResult,
} from './provider.js';

/**
 * DeepSeek's chat completions API (OpenAI-compatible) as a model provider, the same VisionProvider
 * as Gemini: one image and one prompt in, the model's text out. Plain `fetch`, no SDK, so it runs in
 * a Pages Function.
 *
 * The photo goes as a base64 `data:` address in an `image_url` block. The key goes in the
 * Authorization header, never in the address. Nothing is retried here: a 429 comes straight back.
 */
export const DEEPSEEK_API_BASE = 'https://api.deepseek.com';

/**
 * How much the model reasons first. `none` turns thinking off (`thinking: {type: "disabled"}`):
 * reading a table needs little reasoning, and DeepSeek thinks hard by default. `low`, `high`, `max`
 * go as `reasoning_effort`. Undefined: the service's own default.
 */
export const DEEPSEEK_REASONING = ['none', 'low', 'high', 'max'] as const;
export type DeepSeekReasoning = (typeof DEEPSEEK_REASONING)[number];

export function parseDeepSeekReasoning(text: string | undefined): DeepSeekReasoning | undefined {
  const value = text?.trim().toLowerCase() ?? '';
  return (DEEPSEEK_REASONING as readonly string[]).includes(value)
    ? (value as DeepSeekReasoning)
    : undefined;
}

export interface DeepSeekProviderOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  reasoning?: DeepSeekReasoning;
}

/** Anything that looks like a DeepSeek key or another long secret, removed from logged text. */
export function cleanDeepSeekMessage(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]*/g, 'sk-[removed]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** DeepSeek's error (`{error: {message, type, code}}`, OpenAI style), made safe to log. */
export function deepSeekErrorDetail(body: unknown): ApiErrorDetail {
  const err = (body as { error?: Record<string, unknown> } | null)?.error ?? {};
  const rawType = typeof err.type === 'string' ? err.type : '';
  const type = /^[A-Za-z_]{1,60}$/.test(rawType) ? rawType : 'unknown';
  const message = typeof err.message === 'string' ? cleanDeepSeekMessage(err.message) : '';
  const rawCode = typeof err.code === 'string' ? err.code : '';
  const code = /^[A-Za-z0-9_.-]{1,60}$/.test(rawCode) ? rawCode : '';
  return { type, message, ...(code ? { code } : {}) };
}

function usageOf(body: Record<string, unknown>): TokenUsage | undefined {
  const u = body.usage as Record<string, unknown> | undefined;
  if (!u) return undefined;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  // completion_tokens already includes any reasoning tokens.
  return { inputTokens: n(u.prompt_tokens), outputTokens: n(u.completion_tokens) };
}

/** The request body for one read. Exported for the tests and the eval, so both send what ships. */
export function buildDeepSeekBody(
  req: VisionRequest,
  reasoning?: DeepSeekReasoning,
): Record<string, unknown> {
  return {
    model: req.model,
    messages: [
      ...(req.system ? [{ role: 'system', content: req.system }] : []),
      {
        role: 'user',
        content: [
          ...(req.imageBase64
            ? [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/jpeg;base64,${req.imageBase64}` },
                },
              ]
            : []),
          { type: 'text', text: req.prompt },
        ],
      },
    ],
    max_tokens: req.maxTokens,
    stream: false,
    ...(reasoning === 'none'
      ? { thinking: { type: 'disabled' } }
      : reasoning
        ? { reasoning_effort: reasoning }
        : {}),
  };
}

export function createDeepSeekProvider(
  apiKey: string,
  opts: DeepSeekProviderOptions = {},
): VisionProvider {
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? DEEPSEEK_API_BASE).replace(/\/+$/, '');
  const now = opts.now ?? Date.now;
  const reasoning = opts.reasoning;
  return {
    name: 'deepseek',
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
        res = await doFetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(buildDeepSeekBody(req, reasoning)),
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
          apiError: deepSeekErrorDetail(body),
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
      const choice = (body.choices as Record<string, unknown>[] | undefined)?.[0];
      const rawFinish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : '';
      const finish = /^[a-z_]{1,40}$/.test(rawFinish) ? rawFinish : '';
      const about = {
        ...(finish ? { finishReason: finish } : {}),
        ...(usage ? { usage } : {}),
      };
      if (finish === 'content_filter') {
        return {
          ok: false,
          kind: 'refusal',
          reason: 'refusal',
          message: 'Declined',
          latencyMs: took(),
          ...about,
        };
      }
      if (finish === 'length') {
        return {
          ok: false,
          kind: 'error',
          reason: 'max_tokens',
          message: 'The answer was cut off',
          latencyMs: took(),
          ...about,
        };
      }
      if (finish && finish !== 'stop') {
        // Stopped for another reason (the service ran short, or aborted): a partial answer.
        return {
          ok: false,
          kind: 'error',
          reason: 'no_text',
          message: 'The answer did not finish',
          latencyMs: took(),
          ...about,
        };
      }
      const content = (choice?.message as { content?: unknown } | undefined)?.content;
      const text = typeof content === 'string' ? content : '';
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

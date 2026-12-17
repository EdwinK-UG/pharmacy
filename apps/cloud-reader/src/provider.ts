import Anthropic from '@anthropic-ai/sdk';

/** One image + one prompt in, the model's text out. The only place the provider is touched. */
export interface VisionRequest {
  model: string;
  prompt: string;
  /** Rules the model must keep whatever the image says (untrusted photos: prescriptions). */
  system?: string;
  /** Base64 of a JPEG (no data: prefix). */
  imageBase64: string;
  maxTokens: number;
  timeoutMs: number;
  /** Turn thinking off (spelled per model, see thinkingOffFor): a pack read needs no reasoning, and it would eat the budget. */
  disableThinking?: boolean;
}

export type VisionResult =
  | { ok: true; text: string; latencyMs: number }
  | {
      ok: false;
      /** `refusal`: the model declined. `timeout`: no answer in time. `error`: anything else. */
      kind: 'refusal' | 'timeout' | 'error';
      /** Why, as a short code for the Worker log (never the provider's own error text). */
      reason?: FailureReason;
      /** The model service's HTTP status, when `reason` is `api_status`. */
      status?: number;
      /** The model service's own error type and message, cleaned by apiErrorDetail (no key). */
      apiError?: ApiErrorDetail;
      message: string;
      latencyMs: number;
    };

/**
 * Why a read failed, for the log: declined, no answer in time, answer cut off at max_tokens, an
 * answer with no text, an HTTP error from the model service, or the service not reached at all.
 */
export type FailureReason =
  | 'refusal'
  | 'timeout'
  | 'max_tokens'
  | 'no_text'
  | 'api_status'
  | 'unreachable';

/** What the model service said was wrong with a call, for the Worker log. */
export interface ApiErrorDetail {
  /** e.g. `invalid_request_error`, `authentication_error`, `overloaded_error`. */
  type: string;
  /** The service's message, with anything that looks like a key removed, at most 300 characters. */
  message: string;
  /** The service's stable code for the cause (`error.details.error_code`), when it sends one. */
  code?: string;
  /** The service's request id, so a failed call can be looked up with Anthropic. */
  requestId?: string;
}

/**
 * The error type and message from an API error, made safe to log: anything shaped like an API
 * key (`sk-ant-...`, or a long run of key characters) is replaced, and the message is cut to 300
 * characters. The request never contains a patient's details in a form that comes back here: the
 * service's messages name fields and limits, not the image or the prompt.
 */
export function apiErrorDetail(err: InstanceType<typeof Anthropic.APIError>): ApiErrorDetail {
  const rawType = typeof err.type === 'string' ? err.type : '';
  const type = /^[a-z_]{1,60}$/.test(rawType) ? rawType : 'unknown';
  const rawMessage = typeof err.apiMessage === 'string' ? err.apiMessage : '';
  const message = rawMessage
    .replace(/sk-ant-[A-Za-z0-9_-]*/g, 'sk-ant-[removed]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  const requestId =
    typeof err.requestID === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(err.requestID)
      ? err.requestID
      : undefined;
  const code =
    typeof err.errorCode === 'string' && /^[a-z0-9_.-]{1,60}$/.test(err.errorCode)
      ? err.errorCode
      : undefined;
  return { type, message, ...(code ? { code } : {}), ...(requestId ? { requestId } : {}) };
}

export interface VisionProvider {
  read(request: VisionRequest): Promise<VisionResult>;
}

/**
 * How "thinking off" is spelled for a model. Sonnet 5.5 rejects `{type: 'disabled'}` with a 400
 * and turns thinking off with `{type: 'between_tools'}` (valid only at effort `high` or below;
 * this Worker always sends `low`). Haiku 5.5 (the pack read) and any other model keep `disabled`.
 */
export function thinkingOffFor(model: string): Anthropic.ThinkingConfigParam {
  // `claude-sonnet-5-5`, optionally with an 8-digit date; nothing else is that model.
  return /^claude-sonnet-5-5(-\d{8})?$/.test(model)
    ? { type: 'between_tools' }
    : { type: 'disabled' };
}

/**
 * The request body for one read. Shared with the A/B eval (scripts/reader-ab-eval.mjs), so the
 * eval sends exactly what the Worker sends. `output_config.effort` is "low" (the measured
 * setting); no temperature is sent.
 */
export function buildMessageParams(req: VisionRequest): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    output_config: { effort: 'low' },
    ...(req.system ? { system: req.system } : {}),
    ...(req.disableThinking ? { thinking: thinkingOffFor(req.model) } : {}),
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: req.imageBase64 },
          },
          { type: 'text', text: req.prompt },
        ],
      },
    ],
  };
}

/**
 * The Anthropic Messages API through the official SDK. `output_config.effort` is "low" (the
 * measured setting); no temperature is sent. Images and answers are never logged or stored.
 * `fetchImpl` lets tests prove the request shape without any network.
 */
export function createAnthropicProvider(apiKey: string, fetchImpl?: typeof fetch): VisionProvider {
  const client = new Anthropic({
    apiKey,
    maxRetries: 0,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return {
    async read(req) {
      const started = Date.now();
      const elapsed = () => Date.now() - started;
      try {
        const message = await client.messages.create(buildMessageParams(req), {
          timeout: req.timeoutMs,
        });
        if (message.stop_reason === 'refusal') {
          return {
            ok: false,
            kind: 'refusal',
            reason: 'refusal',
            message: 'The model declined to read this image',
            latencyMs: elapsed(),
          };
        }
        if (message.stop_reason === 'max_tokens') {
          return {
            ok: false,
            kind: 'error',
            reason: 'max_tokens',
            message: 'The answer was cut off',
            latencyMs: elapsed(),
          };
        }
        const text = message.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join('')
          .trim();
        if (!text) {
          return {
            ok: false,
            kind: 'error',
            reason: 'no_text',
            message: 'The model returned no text',
            latencyMs: elapsed(),
          };
        }
        return { ok: true, text, latencyMs: elapsed() };
      } catch (err) {
        if (err instanceof Anthropic.APIConnectionTimeoutError) {
          return {
            ok: false,
            kind: 'timeout',
            reason: 'timeout',
            message: 'The model took too long',
            latencyMs: elapsed(),
          };
        }
        // The user-facing message never carries the service's text. Its type and message go to
        // the log only, cleaned of anything shaped like a key (see apiErrorDetail).
        const apiErr = err instanceof Anthropic.APIError ? err : undefined;
        const status = apiErr?.status;
        return {
          ok: false,
          kind: 'error',
          ...(status && apiErr
            ? { reason: 'api_status' as const, status, apiError: apiErrorDetail(apiErr) }
            : { reason: 'unreachable' as const }),
          message: status
            ? `The model service answered ${String(status)}`
            : 'The model service could not be reached',
          latencyMs: elapsed(),
        };
      }
    },
  };
}

/** The first `{ ... }` object in a model answer (it may arrive in a code fence). Null if none. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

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
  | {
      ok: true;
      text: string;
      latencyMs: number;
      /** Tokens billed for this call, when the service reports them (for the log and the cost). */
      usage?: TokenUsage;
    }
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
      /** The service's own finish reason (e.g. `MAX_TOKENS`), when it answered, for the log. */
      finishReason?: string;
      /** Tokens billed for this call even though it failed, when the service reports them. */
      usage?: TokenUsage;
      message: string;
      latencyMs: number;
    };

/** Input and output tokens of one call (output includes any thinking the service bills). */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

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
  /** The service's request id, so a failed call can be looked up with Anthropic (or AWS). */
  requestId?: string;
}

/**
 * The error type and message from an API error, made safe to log: anything shaped like an API
 * key (`sk-ant-...`, a Bedrock `ABSK...` key, or a long run of key characters) is replaced, and
 * the message is cut to 300 characters. The request never contains a patient's details in a form
 * that comes back here: the service's messages name fields and limits, not the image or the prompt.
 */
export function apiErrorDetail(err: InstanceType<typeof Anthropic.APIError>): ApiErrorDetail {
  // Anthropic sends `{error: {type, message}}`. Bedrock may answer in AWS's own shape instead: a
  // top-level `message` (or `Message`), the type in `x-amzn-errortype` and the id in
  // `x-amzn-requestid`. Either way the same cleaning applies.
  const body = (err.error ?? {}) as Record<string, unknown>;
  const awsType = err.headers?.get('x-amzn-errortype')?.split(':')[0] ?? '';
  const rawType = typeof err.type === 'string' ? err.type : awsType;
  const type = /^[A-Za-z_]{1,60}$/.test(rawType) ? rawType : 'unknown';
  const rawMessage =
    typeof err.apiMessage === 'string'
      ? err.apiMessage
      : typeof body.message === 'string'
        ? body.message
        : typeof body.Message === 'string'
          ? body.Message
          : '';
  const message = rawMessage
    .replace(/sk-ant-[A-Za-z0-9_-]*/g, 'sk-ant-[removed]')
    // Bedrock API keys start ABSK and are base64, so `+`, `/` and `=` count as key characters.
    .replace(/ABSK[A-Za-z0-9+/=_-]*/g, 'ABSK[removed]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  const rawRequestId = err.requestID ?? err.headers?.get('x-amzn-requestid');
  const requestId =
    typeof rawRequestId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(rawRequestId)
      ? rawRequestId
      : undefined;
  const code =
    typeof err.errorCode === 'string' && /^[a-z0-9_.-]{1,60}$/.test(err.errorCode)
      ? err.errorCode
      : undefined;
  return { type, message, ...(code ? { code } : {}), ...(requestId ? { requestId } : {}) };
}

/** Which service runs the model: Anthropic's own API, Claude on Amazon Bedrock, Google's Gemini API, or DeepSeek's API. */
export type ProviderName = 'anthropic' | 'bedrock' | 'gemini' | 'deepseek';

export interface VisionProvider {
  /** Which service this provider calls, for the Worker log. Test fakes may leave it out. */
  readonly name?: ProviderName;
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
 * One read through a Messages API client (Anthropic's or Bedrock's: the same SDK, the same body,
 * the same errors), so both providers fail and log in exactly the same way. `modelId` turns the
 * model's plain name into the id the service wants; the body is built from the plain name first,
 * so the thinking setting (thinkingOffFor) is the same on both.
 */
function messagesProvider(
  name: ProviderName,
  client: Anthropic,
  modelId: (model: string) => string,
): VisionProvider {
  return {
    name,
    async read(req) {
      const started = Date.now();
      const elapsed = () => Date.now() - started;
      try {
        const params = buildMessageParams(req);
        const message = await client.messages.create(
          { ...params, model: modelId(req.model) },
          { timeout: req.timeoutMs },
        );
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
  return messagesProvider('anthropic', client, (model) => model);
}

/** An AWS region name such as `eu-west-1` or `us-gov-west-1`; nothing else reaches the URL. */
const AWS_REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d{1,2}$/;

/**
 * The prefix that turns a plain model name into a Bedrock id. `global.anthropic.` (the default)
 * is the global cross-region inference profile: no price premium, and the only kind most regions
 * offer for Sonnet 5.5 and Haiku 5.5. A geographic profile (`eu.anthropic.`, `us.anthropic.`...)
 * keeps the work in one area at a 10% premium; `anthropic.` is the in-region model id.
 */
export const DEFAULT_BEDROCK_MODEL_PREFIX = 'global.anthropic.';
const BEDROCK_MODEL_PREFIX = /^((global|us|us-gov|eu|apac|au|ca|jp)\.)?anthropic\.$/;

/** True when `region` is a well-formed AWS region name. */
export function isAwsRegion(region: string): boolean {
  return AWS_REGION.test(region);
}

/** True when `prefix` is one of the Bedrock model-id prefixes listed above. */
export function isBedrockModelPrefix(prefix: string): boolean {
  return BEDROCK_MODEL_PREFIX.test(prefix);
}

/**
 * The Bedrock id for a model: `claude-sonnet-5-5` becomes `global.anthropic.claude-sonnet-5-5`.
 * A name that already has a dot (an id or profile someone set on purpose) is used as it is.
 */
export function bedrockModelId(model: string, prefix = DEFAULT_BEDROCK_MODEL_PREFIX): string {
  return model.includes('.') ? model : `${prefix}${model}`;
}

/**
 * Claude on Amazon Bedrock, through Bedrock's Anthropic Messages endpoint
 * (`https://bedrock-runtime.<region>.amazonaws.com/anthropic/v1/messages`) with the same SDK and
 * the same request body as the Anthropic provider. `apiKey` is an Amazon Bedrock API key (a
 * Worker secret, AWS_BEARER_TOKEN_BEDROCK); the SDK sends it as `Authorization: Bearer`, which is
 * how Bedrock takes an API key. Throws on a malformed region or prefix, so a typo can never send
 * the key to another host.
 */
export function createBedrockProvider(
  apiKey: string,
  region: string,
  modelPrefix: string = DEFAULT_BEDROCK_MODEL_PREFIX,
  fetchImpl?: typeof fetch,
): VisionProvider {
  if (!isAwsRegion(region)) throw new Error('Bedrock region is not a valid AWS region name');
  if (!isBedrockModelPrefix(modelPrefix)) throw new Error('Bedrock model prefix is not valid');
  const client = new Anthropic({
    apiKey,
    baseURL: `https://bedrock-runtime.${region}.amazonaws.com/anthropic`,
    maxRetries: 0,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return messagesProvider('bedrock', client, (model) => bedrockModelId(model, modelPrefix));
}

export { extractJsonObject } from './json-object.js';

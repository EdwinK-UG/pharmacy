/** One image + one prompt in, the model's text out. The only place the provider is touched. */
export interface VisionRequest {
  model: string;
  prompt: string;
  /** Rules the model must keep whatever the image says (untrusted photos: prescriptions). */
  system?: string;
  /** Base64 of a JPEG (no data: prefix). Absent for a text-only call (cloud reading Max's match). */
  imageBase64?: string;
  maxTokens: number;
  timeoutMs: number;
  /**
   * A hint that this read needs no reasoning (a pack photo). Gemini and DeepSeek take their
   * thinking setting from the provider's own options (providers.ts), so they do not send it.
   */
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
      /** The model service's own error type and message, cleaned by the provider (no key). */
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
  /** e.g. `INVALID_ARGUMENT`, `authentication_error`, `invalid_request_error`. */
  type: string;
  /** The service's message, with anything that looks like a key removed, at most 300 characters. */
  message: string;
  /** The service's stable code for the cause (`error.details.error_code`), when it sends one. */
  code?: string;
  /** The service's request id, when it sends one, so a failed call can be looked up. */
  requestId?: string;
}

/** Which service runs the model: Google's Gemini API or DeepSeek's API (providers.ts). */
export type ProviderName = 'gemini' | 'deepseek';

export interface VisionProvider {
  /** Which service this provider calls, for the Worker log. Test fakes may leave it out. */
  readonly name?: ProviderName;
  read(request: VisionRequest): Promise<VisionResult>;
}

export { extractJsonObject } from './json-object.js';

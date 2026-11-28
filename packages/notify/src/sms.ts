/**
 * SMS gateway plugin interface (PLAN §8.2, Q16). No provider is chosen yet and none is built:
 * this only fixes the seam so a plugin (the client's own account, or credits we resell) can be
 * added later without touching the alert or outbox code.
 */
export type SmsSendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; error: string; retryable: boolean };

export interface SmsGateway {
  /** Stable plugin id, e.g. `africas-talking`. */
  readonly id: string;
  /** Human name shown in settings. */
  readonly displayName: string;
  /** Longest message the provider accepts in one request (the caller truncates). */
  readonly maxLength: number;
  /** True when the plugin has credentials and can send now. */
  isConfigured(): Promise<boolean>;
  /** `to` is E.164, e.g. `+256700000000`. */
  send(to: string, message: string): Promise<SmsSendResult>;
}

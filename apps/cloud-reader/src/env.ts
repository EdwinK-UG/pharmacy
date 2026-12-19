import { TEST_PUBLIC_KEY_HEX } from '@dawa/licensing';
/** The minimal KV surface the Worker uses (so it can be tested without Cloudflare). */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys by prefix (the vendor's removal queue index); optional so older fakes still fit. */
  list?(options: {
    prefix: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
}

/** The two Durable Object surfaces the Worker uses (so a test can stand in for Cloudflare). */
export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface Env extends ProviderEnv {
  /**
   * The cloud reader used when the app does not pick one (and the only one when PROVIDER_CHOICE is
   * not "on"): "gemini" (the default) or "deepseek". Its key (GEMINI_API_KEY or DEEPSEEK_API_KEY,
   * Worker secrets set only in the Cloudflare dashboard) must be set.
   */
  MODEL_PROVIDER?: string;
  /**
   * "on" lets the app pick Gemini or DeepSeek for each read (the owner is comparing them). Anything
   * else: every read uses MODEL_PROVIDER, whatever the app asks for. A licence feature
   * `cloud-provider:gemini` or `cloud-provider:deepseek` always wins over both (account types).
   */
  PROVIDER_CHOICE?: string;
  /**
   * Prescriptions (ADR-024) carry patient details, and patients agreed to online reading under a
   * named processor. Off unless set to "gemini" or "deepseek": a prescription read answers "not set
   * up" and the pharmacist types it in.
   */
  RX_PROVIDER?: string;
  /**
   * Cloud reading Max (ADR-040): "on" lets the app ask for a checked read of an invoice and a
   * product match. Anything else (the default): Max is refused and only the normal read runs.
   */
  MAX_READING?: string;
  /** Who checks a Max read: "same" (default, the reader that read it) or "other" (the other one). */
  MAX_REVIEWER?: string;
  /** Output tokens per invoice page (default 16000: Gemini counts its thinking against it). */
  INVOICE_MAX_TOKENS?: string;
  /** Invoice pages read at the same time (default 2; a free-tier key allows only a few a minute). */
  INVOICE_PARALLEL?: string;
  /** Vendor licence public key(s), 64 hex characters each, comma separated. Public, not secret. */
  LICENCE_PUBLIC_KEYS?: string;
  /** "true" only on a staging Worker: the public test licence key is then trusted. */
  ALLOW_TEST_LICENCE?: string;
  /** "json" (default) or "compact": the shape of the model's invoice reply. */
  INVOICE_FORMAT?: string;
  TRIAL_INVOICES_PER_MONTH?: string;
  TRIAL_PACKS_PER_MONTH?: string;
  RATE_LIMIT_PER_MINUTE?: string;
  DAILY_CEILING_PER_LICENCE?: string;
  TRIAL_GLOBAL_DAILY_CAP?: string;
  USAGE?: KvLike;
  /** Phone link sessions (ADR-023): one SQLite-backed Durable Object per session. */
  LINKS?: DurableObjectNamespaceLike;
  /** Cloud sync (ADR-026): one SQLite-backed Durable Object per pharmacy (licence id). */
  SYNC?: DurableObjectNamespaceLike;
  /**
   * "true" turns cloud sync on. Anything else (production until relay purge exists, ADR-026):
   * every /v1/sync/ request answers 503 not_enabled before any Durable Object is touched.
   */
  SYNC_ENABLED?: string;
  /** SECRET (dashboard): 64+ hex characters; signs WebSocket tickets. Without it tills poll. */
  SYNC_TICKET_SECRET?: string;
  /** Workers rate-limiting binding for unauthenticated sync calls, keyed by client IP. */
  SYNC_UNAUTH_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** Cloud sync quotas (whole numbers; defaults sized for the free plan, see sync/tenant.ts). */
  SYNC_TENANT_MAX_MB?: string;
  SYNC_DAILY_UPLOAD_MB?: string;
  SYNC_RATE_PER_DEVICE_MINUTE?: string;
  SYNC_RATE_PER_TENANT_MINUTE?: string;
}

import { MAX_TOKENS } from './prompts.js';
import {
  parseCloudProviderId,
  providerModels,
  type CloudProviderId,
  type ProviderEnv,
} from './providers.js';
import { parseInvoiceFormat, type InvoiceFormat } from './invoice-read.js';

export const DEFAULT_PROVIDER: CloudProviderId = 'gemini';

export type MaxReviewer = 'same' | 'other';
export const parseMaxReviewer = (v: string | null | undefined): MaxReviewer | undefined => {
  const t = v?.trim().toLowerCase();
  return t === 'same' || t === 'other' ? t : undefined;
};

export interface Settings {
  /** The cloud reader used unless the app's pick or the licence says otherwise (MODEL_PROVIDER). */
  defaultProvider: CloudProviderId;
  /** True when the app may pick the provider for each read (PROVIDER_CHOICE = "on"). */
  providerChoice: boolean;
  /** Prescriptions' provider, or null: prescriptions are not read in the cloud (RX_PROVIDER). */
  rxProvider: CloudProviderId | null;
  /** True when cloud reading Max may run (MAX_READING = "on"). */
  maxReading: boolean;
  /** Who checks a Max read by default; the app may ask for "other" when PROVIDER_CHOICE is on. */
  maxReviewer: MaxReviewer;
  /** The model each provider uses (GEMINI_MODEL, DEEPSEEK_MODEL). */
  models: Record<CloudProviderId, string>;
  invoiceMaxTokens: number;
  invoiceParallel: number;
  invoiceFormat: InvoiceFormat;
  trialInvoices: number;
  trialPacks: number;
  ratePerMinute: number;
  dailyCeiling: number;
  trialGlobalDaily: number;
  allowTestLicence: boolean;
  licenceKeys: string[];
}

function int(v: string | undefined, fallback: number, min = 0): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function readSettings(env: Env): Settings {
  return {
    defaultProvider: parseCloudProviderId(env.MODEL_PROVIDER) ?? DEFAULT_PROVIDER,
    providerChoice: env.PROVIDER_CHOICE?.trim().toLowerCase() === 'on',
    rxProvider: parseCloudProviderId(env.RX_PROVIDER) ?? null,
    maxReading: env.MAX_READING?.trim().toLowerCase() === 'on',
    maxReviewer: parseMaxReviewer(env.MAX_REVIEWER) ?? 'same',
    models: providerModels(env),
    invoiceMaxTokens: int(env.INVOICE_MAX_TOKENS, 16_000, MAX_TOKENS.invoice),
    invoiceParallel: Math.min(8, int(env.INVOICE_PARALLEL, 2, 1)),
    invoiceFormat: parseInvoiceFormat(env.INVOICE_FORMAT),
    trialInvoices: int(env.TRIAL_INVOICES_PER_MONTH, 20),
    trialPacks: int(env.TRIAL_PACKS_PER_MONTH, 100),
    ratePerMinute: int(env.RATE_LIMIT_PER_MINUTE, 20),
    dailyCeiling: int(env.DAILY_CEILING_PER_LICENCE, 600),
    trialGlobalDaily: int(env.TRIAL_GLOBAL_DAILY_CAP, 300),
    allowTestLicence: env.ALLOW_TEST_LICENCE === 'true',
    licenceKeys: licenceKeysOf(env),
  };
}

/**
 * The vendor keys this Worker trusts, plus the built-in test key on a Worker that accepts the test
 * licence (staging: CLOUDFLARE.md C5 says only the real key is configured there). The test key
 * still verifies only the one test licence id, never a paid one (`authenticate`).
 */
function licenceKeysOf(env: Env): string[] {
  const keys = (env.LICENCE_PUBLIC_KEYS ?? '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k !== '');
  if (env.ALLOW_TEST_LICENCE === 'true' && keys.length > 0 && !keys.includes(TEST_PUBLIC_KEY_HEX)) {
    keys.push(TEST_PUBLIC_KEY_HEX);
  }
  return keys;
}

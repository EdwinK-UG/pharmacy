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

export interface Env {
  /** SECRET. Set only in the Cloudflare dashboard. Never read except by the provider. */
  ANTHROPIC_API_KEY?: string;
  /** Vendor licence public key(s), 64 hex characters each, comma separated. Public, not secret. */
  LICENCE_PUBLIC_KEYS?: string;
  /** "true" only on a staging Worker: the public test licence key is then trusted. */
  ALLOW_TEST_LICENCE?: string;
  PACK_MODEL?: string;
  INVOICE_MODEL?: string;
  /** Prescriptions (PT1 part B). Defaults to Sonnet 5.5, like invoices. */
  RX_MODEL?: string;
  /** "json" (default) or "compact": the shape of the model's invoice reply. */
  INVOICE_FORMAT?: string;
  /** "adaptive" (default) or "disabled": whether the invoice read may think. */
  INVOICE_THINKING?: string;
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

import {
  parseInvoiceFormat,
  parseInvoiceThinking,
  type InvoiceFormat,
  type InvoiceThinking,
} from './invoice-read.js';

export const DEFAULT_PACK_MODEL = 'claude-haiku-5-5';
export const DEFAULT_INVOICE_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_RX_MODEL = 'claude-sonnet-5-5';

export interface Settings {
  packModel: string;
  invoiceModel: string;
  rxModel: string;
  invoiceFormat: InvoiceFormat;
  invoiceThinking: InvoiceThinking;
  trialInvoices: number;
  trialPacks: number;
  ratePerMinute: number;
  dailyCeiling: number;
  trialGlobalDaily: number;
  allowTestLicence: boolean;
  licenceKeys: string[];
}

function int(v: string | undefined, fallback: number): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function readSettings(env: Env): Settings {
  return {
    packModel: env.PACK_MODEL?.trim() || DEFAULT_PACK_MODEL,
    invoiceModel: env.INVOICE_MODEL?.trim() || DEFAULT_INVOICE_MODEL,
    rxModel: env.RX_MODEL?.trim() || DEFAULT_RX_MODEL,
    invoiceFormat: parseInvoiceFormat(env.INVOICE_FORMAT),
    invoiceThinking: parseInvoiceThinking(env.INVOICE_THINKING),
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

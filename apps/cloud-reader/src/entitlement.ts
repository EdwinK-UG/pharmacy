import type { CloudAllowance, CloudErrorCode, CloudReadKind } from '@dawa/cloud-reading';
import {
  CLOUD_READING_FEATURE,
  evaluateLicence,
  verifyDeviceProof,
  verifyLicence,
  type Licence,
} from '@dawa/licensing';
import type { Settings } from './env.js';
import type { UsageStore } from './usage.js';

/** The purpose string the app signs into its device proof. */
export const DEVICE_PROOF_PURPOSE = 'cloud-read';

export interface Denied {
  ok: false;
  status: 401 | 402 | 429;
  code: CloudErrorCode;
  message: string;
  allowance?: CloudAllowance;
}

export interface Granted {
  ok: true;
  licence: Licence;
  allowance: CloudAllowance;
  /** Undo what this request counted (the provider failed, so the reader gets nothing). */
  refund: () => Promise<void>;
}

const MONTH_TTL = 40 * 24 * 3600;
const DAY_TTL = 2 * 24 * 3600;
const SESSION_TTL = 3 * 3600;
export const MAX_PAGES_PER_SESSION = 12;

const pad = (n: number) => String(n).padStart(2, '0');
export const monthKey = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getUTCFullYear())}${pad(d.getUTCMonth() + 1)}`;
};
export const dayKey = (ms: number): string => `${monthKey(ms)}${pad(new Date(ms).getUTCDate())}`;
export function nextMonthStart(ms: number): string {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

export interface AuthorizeInput {
  licenceJson: string | null;
  deviceProof: string | null;
  kind: CloudReadKind;
  /** Pages of one invoice share this id, so the whole invoice counts once against the allowance. */
  sessionId: string | null;
  nowMs: number;
  settings: Settings;
  usage: UsageStore;
}

/**
 * Who may read, and how much (ADR-022). In order: the signed licence verifies (vendor key only;
 * the test key only on a staging Worker) and is not lapsed; the request is signed by a device the
 * licence lists; a per-minute and a per-day limit per licence; then either the `cloud-reading`
 * feature (paid, no monthly cap) or the free-trial allowance per licence id per month.
 */
export async function authorize(input: AuthorizeInput): Promise<Granted | Denied> {
  const { settings, usage, nowMs, kind } = input;
  const bad = (message: string): Denied => ({
    ok: false,
    status: 401,
    code: 'licence_invalid',
    message,
  });

  if (!input.licenceJson) return bad('No licence was sent');
  if (settings.licenceKeys.length === 0) return bad('This reader has no licence key configured');
  const verification = verifyLicence(input.licenceJson, settings.licenceKeys, {
    allowTestLicence: settings.allowTestLicence,
  });
  if (!verification.ok) return bad(verification.detail);
  const licence = verification.licence;
  const status = evaluateLicence({ verification, nowMs });
  if (!status.canWrite) return bad(status.message);

  if (!input.deviceProof) return bad('The request is not signed by a device');
  const proof = verifyDeviceProof(input.deviceProof, licence, DEVICE_PROOF_PURPOSE, nowMs);
  if (!proof.ok) {
    return bad(
      proof.reason === 'unknown_device'
        ? 'This computer is not activated for this licence'
        : proof.reason === 'stale'
          ? 'The computer clock is wrong (more than 10 minutes out)'
          : 'The device signature is not valid',
    );
  }

  const id = licence.licenceId;
  const minute = Math.floor(nowMs / 60_000);
  const perMinute = await usage.incr(`rl:${id}:${String(minute)}`, 120);
  if (perMinute > settings.ratePerMinute) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      message: 'Too many reads at once. Wait a minute.',
    };
  }
  const dayCount = await usage.incr(`day:${id}:${dayKey(nowMs)}`, DAY_TTL);
  if (dayCount > settings.dailyCeiling) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      message: 'The daily reading limit for this licence is reached.',
    };
  }

  if (licence.features.includes(CLOUD_READING_FEATURE)) {
    return { ok: true, licence, allowance: { entitled: true }, refund: async () => undefined };
  }

  // Free trial: counted per licence id, per calendar month, per kind.
  const limit = kind === 'pack' ? settings.trialPacks : settings.trialInvoices;
  const month = monthKey(nowMs);
  const countKey = `trial:${id}:${month}:${kind}`;
  const resetsOn = nextMonthStart(nowMs);
  const denied = (used: number): Denied => ({
    ok: false,
    status: 402,
    code: limit === 0 ? 'not_entitled' : 'allowance_exhausted',
    message:
      limit === 0
        ? 'Cloud reading is part of DawaTill Plus.'
        : 'The free cloud reading for this month is used up. It is part of DawaTill Plus.',
    allowance: { entitled: false, used, limit, resetsOn },
  });

  // The pages of an invoice already counted are free to continue.
  let sessionKey: string | null = null;
  if (kind === 'invoice' && input.sessionId) {
    sessionKey = `sess:${id}:${input.sessionId}`;
    const pages = await usage.get(sessionKey);
    if (pages > 0) {
      if (pages >= MAX_PAGES_PER_SESSION) return denied(await usage.get(countKey));
      await usage.incr(sessionKey, SESSION_TTL);
      const used = await usage.get(countKey);
      return {
        ok: true,
        licence,
        allowance: { entitled: false, used, limit, resetsOn },
        refund: async () => usage.decr(sessionKey as string, SESSION_TTL),
      };
    }
  }

  const used = await usage.get(countKey);
  if (used >= limit) return denied(used);
  const globalKey = `glob:${dayKey(nowMs)}`;
  if ((await usage.get(globalKey)) >= settings.trialGlobalDaily) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      message: 'Free cloud reading is busy today. Try again tomorrow, or use DawaTill Plus.',
    };
  }
  const nowUsed = await usage.incr(countKey, MONTH_TTL);
  await usage.incr(globalKey, DAY_TTL);
  if (sessionKey) await usage.incr(sessionKey, SESSION_TTL);
  return {
    ok: true,
    licence,
    allowance: { entitled: false, used: nowUsed, limit, resetsOn },
    refund: async () => {
      await usage.decr(countKey, MONTH_TTL);
      await usage.decr(globalKey, DAY_TTL);
      if (sessionKey) await usage.decr(sessionKey, SESSION_TTL);
    },
  };
}

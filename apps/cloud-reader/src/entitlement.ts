import {
  DEVICE_PROOF_PURPOSE,
  type CloudAllowance,
  type CloudErrorCode,
  type CloudReadKind,
} from '@dawa/cloud-reading';
import {
  CLOUD_READING_FEATURE,
  evaluateLicence,
  TEST_KEY_ID,
  TEST_LICENCE_ID,
  verifyDeviceProof,
  type Licence,
} from '@dawa/licensing';
import type { Settings } from './env.js';
import type { UsageStore } from './usage.js';
import { verifyLicenceOnce } from './licence-check.js';

export interface Denied {
  /** Verified device with a stale licence, used only to return its own signed reset notice. */
  staleDevice?: { licenceId: string; deviceId: string; pubKey: string };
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
export const SESSION_TTL = 3 * 3600;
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
  /** Images in this request: what the per-invoice page cap counts. */
  pages: number;
  /**
   * Model calls per image (default 1). Cloud reading Max is 3: the read, its check and its share of
   * the product match. The daily ceiling and the global cap count pages x weight, and a new invoice
   * takes `weight` from the monthly free allowance.
   */
  weight?: number;
  /** `requestBinding` over the images actually received. */
  bind: string;
  nowMs: number;
  settings: Settings;
  usage: UsageStore;
}

const NONCE_TTL = 10 * 60;

export interface AuthenticateInput {
  licenceJson: string | null;
  deviceProof: string | null;
  /** What the device signed this request for (`DEVICE_PROOF_PURPOSE`, `LINK_PROOF_PURPOSE`). */
  purpose: string;
  /** Hash of what the request carries; the proof must be bound to it. */
  bind: string;
  nowMs: number;
  settings: Settings;
  usage: UsageStore;
  /** Wording of the "bound to different content" refusal. */
  mismatchMessage?: string;
  /**
   * Let a read-only (lapsed subscription) licence through: reading back the pharmacy's own data is
   * never refused (PLAN §14.3). Off for anything that writes or costs money.
   */
  allowReadOnly?: boolean;
}

export interface Authenticated {
  ok: true;
  licence: Licence;
  /** True for a licence signed by the public test key (never paid; staging only). */
  viaTestKey: boolean;
  /** The licence device that signed this request. */
  deviceId: string;
  /** False when the licence is read-only (only with `allowReadOnly`). */
  canWrite: boolean;
}

/**
 * Who is asking (shared by reading and the phone link). In order: the signed licence verifies
 * (vendor key; the test key only on a staging Worker, and then only the one fixed test licence,
 * which is never "paid"); it is not lapsed and not an older revision than one already seen (so a
 * licence that lost the feature, or a removed till, cannot keep going on an old file); the request
 * is signed by a device the licence lists, for THIS content, once.
 */
export async function authenticate(input: AuthenticateInput): Promise<Authenticated | Denied> {
  const { settings, usage, nowMs } = input;
  const bad = (message: string): Denied => ({
    ok: false,
    status: 401,
    code: 'licence_invalid',
    message,
  });

  if (!input.licenceJson) return bad('No licence was sent');
  if (settings.licenceKeys.length === 0) return bad('This reader has no licence key configured');
  const verification = verifyLicenceOnce(input.licenceJson, settings.licenceKeys, {
    allowTestLicence: settings.allowTestLicence,
  });
  if (!verification.ok) return bad(verification.detail);
  const licence = verification.licence;
  // The test key is public in effect (ADR-016): anyone can sign with it. So a test-key licence is
  // good only as THE test licence (one id, so one shared allowance) and never counts as paid.
  const viaTestKey = verification.keyId === TEST_KEY_ID;
  if (viaTestKey && licence.licenceId !== TEST_LICENCE_ID) {
    return bad('Only the built-in test licence is accepted from the test key');
  }
  const status = evaluateLicence({ verification, nowMs });
  if (!status.canWrite && !(input.allowReadOnly && status.state === 'read_only')) {
    return bad(status.message);
  }

  if (!input.deviceProof) return bad('The request is not signed by a device');
  const proof = verifyDeviceProof(input.deviceProof, licence, input.purpose, nowMs, input.bind);
  if (!proof.ok) {
    return bad(
      proof.reason === 'unknown_device'
        ? 'This computer is not activated for this licence'
        : proof.reason === 'stale'
          ? 'The computer clock is wrong (more than 2 minutes out)'
          : proof.reason === 'payload_mismatch'
            ? (input.mismatchMessage ?? 'The device signature does not match what was sent')
            : 'The device signature is not valid',
    );
  }
  const id = licence.licenceId;
  // A signature is good once.
  if ((await usage.incr(`nonce:${id}:${proof.nonce}`, NONCE_TTL)) > 1) {
    return bad('This request was already used');
  }
  // An older revision than one already seen: a licence the vendor has since re-issued (feature
  // removed, device removed). Revisions only go up, so the mark only goes up.
  // Not for the public test key: its licences are never paid, and anyone can sign one with any
  // revision, so a mark there would let one request lock every tester out.
  if (!viaTestKey) {
    const seenRevision = await usage.raiseMax(`rev:${id}`, licence.revision);
    if (licence.revision < seenRevision) {
      const pubKey = licence.devices.find((d) => d.deviceId === proof.deviceId)?.pubKey;
      return {
        ...bad('This computer has an old copy of the licence. Load the current licence file.'),
        ...(pubKey ? { staleDevice: { licenceId: id, deviceId: proof.deviceId, pubKey } } : {}),
      };
    }
  }
  return { ok: true, licence, viaTestKey, deviceId: proof.deviceId, canWrite: status.canWrite };
}

/**
 * Who may read, and how much (ADR-022): the caller is authenticated (above), then per-minute and
 * per-day limits (the day counts model calls); then either the `cloud-reading` feature or the free
 * trial per licence id per month, under a global daily cap.
 */
export async function authorize(input: AuthorizeInput): Promise<Granted | Denied> {
  const { settings, usage, nowMs, kind, pages } = input;
  const weight = Math.max(1, Math.trunc(input.weight ?? 1));
  const units = pages * weight;
  const who = await authenticate({
    licenceJson: input.licenceJson,
    deviceProof: input.deviceProof,
    purpose: DEVICE_PROOF_PURPOSE,
    bind: input.bind,
    nowMs,
    settings,
    usage,
    mismatchMessage: 'The device signature does not match the photos sent',
  });
  if (!who.ok) return who;
  const { licence, viaTestKey } = who;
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
  const dayCount = await usage.incr(`day:${id}:${dayKey(nowMs)}`, DAY_TTL, units);
  if (dayCount > settings.dailyCeiling) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      message: 'The daily reading limit for this licence is reached.',
    };
  }

  if (!viaTestKey && licence.features.includes(CLOUD_READING_FEATURE)) {
    return { ok: true, licence, allowance: { entitled: true }, refund: async () => undefined };
  }

  // Free trial: counted per licence id, per calendar month, per kind.
  // Prescriptions draw on the SAME monthly free allowance as invoices (one pool, one counter): the
  // owner's licence state decides whether health photos can be read on a trial, not a second quota.
  const limit = kind === 'pack' ? settings.trialPacks : settings.trialInvoices;
  // The photos of one invoice or one prescription share a session and count once.
  const multiPage = kind === 'invoice' || kind === 'prescription';
  const month = monthKey(nowMs);
  const countKey = `trial:${id}:${month}:${kind === 'prescription' ? 'invoice' : kind}`;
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
  const globalKey = `glob:${dayKey(nowMs)}`;
  const busy: Denied = {
    ok: false,
    status: 429,
    code: 'rate_limited',
    message: 'Free cloud reading is busy today. Try again tomorrow, or use DawaTill Plus.',
  };

  // The pages of an invoice already counted are free against the allowance (not against the
  // global cap, which counts every model call).
  if (multiPage && input.sessionId) {
    const sessionKey = `sess:${id}:${input.sessionId}`;
    const sofar = await usage.get(sessionKey);
    if (sofar > 0) {
      if (sofar + pages > MAX_PAGES_PER_SESSION) return denied(await usage.get(countKey));
      if ((await usage.get(globalKey)) + units > settings.trialGlobalDaily) return busy;
      await usage.incr(sessionKey, SESSION_TTL, pages);
      await usage.incr(globalKey, DAY_TTL, units);
      const used = await usage.get(countKey);
      return {
        ok: true,
        licence,
        allowance: { entitled: false, used, limit, resetsOn },
        refund: async () => {
          await usage.decr(sessionKey, SESSION_TTL, pages);
          await usage.decr(globalKey, DAY_TTL, units);
        },
      };
    }
  }

  const used = await usage.get(countKey);
  if (used + weight > limit) return denied(used);
  if (multiPage && pages > MAX_PAGES_PER_SESSION) return denied(used);
  if ((await usage.get(globalKey)) + units > settings.trialGlobalDaily) return busy;
  const nowUsed = await usage.incr(countKey, MONTH_TTL, weight);
  await usage.incr(globalKey, DAY_TTL, units);
  const sessionKey = multiPage && input.sessionId ? `sess:${id}:${input.sessionId}` : null;
  if (sessionKey) await usage.incr(sessionKey, SESSION_TTL, pages);
  return {
    ok: true,
    licence,
    allowance: { entitled: false, used: nowUsed, limit, resetsOn },
    refund: async () => {
      await usage.decr(countKey, MONTH_TTL, weight);
      await usage.decr(globalKey, DAY_TTL, units);
      if (sessionKey) await usage.decr(sessionKey, SESSION_TTL, pages);
    },
  };
}

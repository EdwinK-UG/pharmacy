import { sha256 } from '@noble/hashes/sha2.js';
import { z } from 'zod';
import { canonicalJson } from './canonical.js';
import { fromBase64Url, signBytes, toBase64Url, verifyBytes } from './keys.js';
import type { Licence } from './licence.js';

/**
 * The owner's removal of a device, made in the app (ADR-026 §owner removal), before the vendor
 * signs the licence revision that drops it. Signed by a device the licence lists (the one the
 * owner used, after their PIN), it carries the removed key's bound: the last op of that device the
 * relay holds. The relay blocks the device at once, and every till refuses that key's ops beyond
 * the bound, exactly as for a signed `removed[]` entry, without trusting the relay for it.
 *
 * A device may remove only itself ("Retire this device") or a device that joined AFTER it: a stolen
 * phone cannot remove the pharmacy's older PC. Removing an older device waits for the vendor.
 */
export const REMOVAL_NOTICE_PREFIX = 'dawa-removal-notice-v1\n';

export const REMOVAL_REASONS = ['lost', 'broken', 'replaced', 'retired'] as const;
export type RemovalReason = (typeof REMOVAL_REASONS)[number];

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const RemovalNoticeBodySchema = z
  .object({
    v: z.literal(1),
    licenceId: z.string().min(1).max(100),
    /** The device removed, and the key it is removed with. */
    deviceId: z.string().min(1).max(100),
    pubKey: hex32,
    /** Its last op the relay holds (0 and '' when none): its ops beyond are refused. */
    lastSeq: z.number().int().min(0),
    lastHash: z.union([hex32, z.literal('')]),
    reason: z.enum(REMOVAL_REASONS),
    /** The device that signed the notice (the same as `deviceId` when it retires itself). */
    by: z.string().min(1).max(100),
    at: z.string().datetime({ offset: true }),
  })
  .strict();
export type RemovalNoticeBody = z.infer<typeof RemovalNoticeBodySchema>;

export const RemovalNoticeSchema = RemovalNoticeBodySchema.extend({
  sig: z.string().min(1).max(200),
}).strict();
export type RemovalNotice = z.infer<typeof RemovalNoticeSchema>;

function noticeBytes(body: RemovalNoticeBody): Uint8Array {
  return new TextEncoder().encode(`${REMOVAL_NOTICE_PREFIX}${canonicalJson(body)}`);
}

/** Signs a removal notice with the signing device's key (`body.by`). */
export function signRemovalNotice(body: RemovalNoticeBody, secretKeyHex: string): RemovalNotice {
  const parsed = RemovalNoticeBodySchema.parse(body);
  return { ...parsed, sig: toBase64Url(signBytes(secretKeyHex, noticeBytes(parsed))) };
}

export type RemovalCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'retired_by_other'
        | 'self_not_retired'
        | 'signer_not_listed'
        | 'target_not_listed'
        | 'signer_is_newer';
    };

/**
 * May `by` remove `deviceId` (with key `pubKey`) under this licence? Itself only as "retired"; any
 * other device only if that device joined after `by` (licence order: `activatedAt`, then position
 * in the list). The relay and every till apply the same rule.
 */
export function mayRemoveDevice(
  licence: Pick<Licence, 'devices'>,
  by: string,
  target: { deviceId: string; pubKey: string },
  reason: RemovalReason,
): RemovalCheck {
  const signerAt = licence.devices.findIndex((d) => d.deviceId === by);
  if (signerAt < 0) return { ok: false, reason: 'signer_not_listed' };
  const targetAt = licence.devices.findIndex(
    (d) => d.deviceId === target.deviceId && d.pubKey === target.pubKey,
  );
  if (targetAt < 0) return { ok: false, reason: 'target_not_listed' };
  if (by === target.deviceId) {
    return reason === 'retired' ? { ok: true } : { ok: false, reason: 'self_not_retired' };
  }
  if (reason === 'retired') return { ok: false, reason: 'retired_by_other' };
  const signer = licence.devices[signerAt] as Licence['devices'][number];
  const other = licence.devices[targetAt] as Licence['devices'][number];
  const a = Date.parse(signer.activatedAt);
  const b = Date.parse(other.activatedAt);
  const older = a < b || (a === b && signerAt < targetAt);
  return older ? { ok: true } : { ok: false, reason: 'signer_is_newer' };
}

/**
 * A notice is superseded when the licence lists its device with that key as activated more than a
 * day after the notice was signed: the vendor added the device back since (#123 review S2). The day
 * of slack keeps a removal made right after an activation, by a device whose clock is behind, in
 * force; a device re-added that quickly stays out until the vendor's revision bounds it.
 */
export const REMOVAL_SUPERSEDED_MARGIN_MS = 24 * 60 * 60_000;

export function removalSuperseded(
  notice: Pick<RemovalNoticeBody, 'deviceId' | 'pubKey' | 'at'>,
  licence: Pick<Licence, 'devices'>,
): boolean {
  const listed = licence.devices.find(
    (d) => d.deviceId === notice.deviceId && d.pubKey === notice.pubKey,
  );
  if (!listed) return false;
  return Date.parse(listed.activatedAt) > Date.parse(notice.at) + REMOVAL_SUPERSEDED_MARGIN_MS;
}

export type RemovalNoticeResult =
  | { ok: true; notice: RemovalNotice }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'wrong_licence'
        | 'bad_signature'
        | 'superseded'
        | Exclude<RemovalCheck, { ok: true }>['reason'];
    };

/**
 * Checks a notice against a licence: well formed, for this licence, signed by the listed key of
 * `by`, and allowed by `mayRemoveDevice`. A notice whose target the licence no longer lists (the
 * vendor's revision already removed it, or re-added it with a new key) is `target_not_listed`: the
 * licence's own bound rules then.
 */
export function verifyRemovalNotice(
  input: unknown,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
): RemovalNoticeResult {
  const parsed = RemovalNoticeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const notice = parsed.data;
  if (notice.licenceId !== licence.licenceId) return { ok: false, reason: 'wrong_licence' };
  const signer = licence.devices.find((d) => d.deviceId === notice.by);
  if (!signer) return { ok: false, reason: 'signer_not_listed' };
  const { sig, ...body } = notice;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromBase64Url(sig);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyBytes(signer.pubKey, noticeBytes(body), sigBytes)) {
    return { ok: false, reason: 'bad_signature' };
  }
  // An earlier cycle's notice for a device the vendor added back since: it no longer applies.
  if (removalSuperseded(notice, licence)) return { ok: false, reason: 'superseded' };
  const may = mayRemoveDevice(licence, notice.by, notice, notice.reason);
  return may.ok ? { ok: true, notice } : may;
}

/**
 * The owner's ask to a broken or replaced device: send everything you hold, then retire (ADR-026,
 * "sync first, then remove"). Signed by the asking device (after the owner PIN there), so the relay
 * cannot make a till retire itself: the target checks the signature, the who-may-remove rule and
 * the expiry before it does anything.
 */
export const REMOVAL_ASK_PREFIX = 'dawa-removal-ask-v1\n';
/** An ask lasts at most this long (the remover waits 10 minutes; some slack for clocks). */
export const REMOVAL_ASK_MAX_MS = 15 * 60_000;

export const RemovalAskBodySchema = z
  .object({
    v: z.literal(1),
    kind: z.literal('ask'),
    licenceId: z.string().min(1).max(100),
    deviceId: z.string().min(1).max(100),
    pubKey: hex32,
    reason: z.enum(['broken', 'replaced']),
    by: z.string().min(1).max(100),
    at: z.string().datetime({ offset: true }),
    until: z.string().datetime({ offset: true }),
  })
  .strict();
export type RemovalAskBody = z.infer<typeof RemovalAskBodySchema>;
export const RemovalAskSchema = RemovalAskBodySchema.extend({
  sig: z.string().min(1).max(200),
}).strict();
export type RemovalAsk = z.infer<typeof RemovalAskSchema>;

function askBytes(body: RemovalAskBody): Uint8Array {
  return new TextEncoder().encode(`${REMOVAL_ASK_PREFIX}${canonicalJson(body)}`);
}

export function signRemovalAsk(body: RemovalAskBody, secretKeyHex: string): RemovalAsk {
  const parsed = RemovalAskBodySchema.parse(body);
  return { ...parsed, sig: toBase64Url(signBytes(secretKeyHex, askBytes(parsed))) };
}

export type RemovalAskResult =
  | { ok: true; ask: RemovalAsk }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'wrong_licence'
        | 'bad_signature'
        | 'expired'
        | Exclude<RemovalCheck, { ok: true }>['reason'];
    };

/**
 * Checks an ask: well formed, for this licence, signed by the listed key of `by`, allowed by the
 * who-may-remove rule (no wait: only a device added before the target, or at the same time), not
 * expired at `nowMs` and not longer than `REMOVAL_ASK_MAX_MS`.
 */
export function verifyRemovalAsk(
  input: unknown,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
  nowMs: number,
): RemovalAskResult {
  const parsed = RemovalAskSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const ask = parsed.data;
  if (ask.licenceId !== licence.licenceId) return { ok: false, reason: 'wrong_licence' };
  const signer = licence.devices.find((d) => d.deviceId === ask.by);
  if (!signer) return { ok: false, reason: 'signer_not_listed' };
  const { sig, ...body } = ask;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromBase64Url(sig);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyBytes(signer.pubKey, askBytes(body), sigBytes)) {
    return { ok: false, reason: 'bad_signature' };
  }
  const at = Date.parse(ask.at);
  const until = Date.parse(ask.until);
  if (!(until > at) || until - at > REMOVAL_ASK_MAX_MS || nowMs >= until) {
    return { ok: false, reason: 'expired' };
  }
  const may = mayRemoveDevice(licence, ask.by, ask, ask.reason);
  return may.ok ? { ok: true, ask } : may;
}

/**
 * A short code for a removal notice, for the owner to read to DawaTill support (part b): the
 * vendor's `dawa-licence pending-removals` lists the same code next to each removal it can free the
 * seat of. It is derived from the notice's signature (unique per notice), so it names one removal
 * and carries no data. Eight Crockford base-32 characters (no I, L, O, U), shown as `XXXX-XXXX`.
 */
export const REMOVAL_CODE_PREFIX = 'dawa-removal-code-v1\n';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function removalCode(notice: Pick<RemovalNotice, 'sig'>): string {
  const digest = sha256(new TextEncoder().encode(`${REMOVAL_CODE_PREFIX}${notice.sig}`));
  // 40 bits: the first five bytes, eight characters of five bits each.
  let bits = 0n;
  for (let i = 0; i < 5; i += 1) bits = (bits << 8n) | BigInt(digest[i] as number);
  let out = '';
  for (let i = 7; i >= 0; i -= 1) out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** A code as typed (any case, spaces, missing dash, O for 0, I or L for 1), or null if not one. */
export function normaliseRemovalCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(s)) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

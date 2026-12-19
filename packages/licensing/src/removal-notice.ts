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
 * A device may remove itself ("Retire this device") or a device that joined after it (or at the
 * same time). A NEWER device may remove an older one only after a 24-hour wait the older device can
 * cancel (`waitFrom`, stamped by the relay when it took the request): a stolen phone cannot remove
 * the pharmacy's PC at once. To remove it at once, a device added before it (or at the same time)
 * removes it, with the owner PIN there.
 */
export const REMOVAL_NOTICE_PREFIX = 'dawa-removal-notice-v1\n';

export const REMOVAL_REASONS = [
  'lost',
  'broken',
  'replaced',
  'retired',
  'pharmacy_started_over',
] as const;
export const DEVICE_REMOVAL_REASONS = ['lost', 'broken', 'replaced'] as const;
export type DeviceRemovalReason = (typeof DEVICE_REMOVAL_REASONS)[number];

/** How long a newer device's request to remove an older one waits (cancellable on that device). */
export const REMOVAL_WAIT_MS = 24 * 60 * 60 * 1000;
/**
 * A request whose target never pulled since it was made (offline all along, so it never saw the
 * banner) may be finished only this long after it was made.
 */
export const REMOVAL_UNSEEN_FALLBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** A request not finished within this long after it was made lapses (it must be made again). */
export const REMOVAL_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export type RemovalReason = (typeof REMOVAL_REASONS)[number];

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * A newer device's request to remove an older one (ADR-026), signed by the requesting device
 * (after the owner PIN there) and bound to the licence. The relay stamps when it took it
 * (`waitFrom`); the finishing notice, and the ask to send everything first, carry the signed
 * request, so a "newer removes older" removal rests on a request that device really made, and the
 * relay's stamp cannot be earlier than the request itself. Nothing but ids and the reason.
 */
export const REMOVAL_REQUEST_PREFIX = 'dawa-removal-request-v1\n';

export const RemovalRequestBodySchema = z
  .object({
    v: z.literal(1),
    kind: z.literal('request'),
    licenceId: z.string().min(1).max(100),
    deviceId: z.string().min(1).max(100),
    pubKey: hex32,
    reason: z.enum(DEVICE_REMOVAL_REASONS),
    by: z.string().min(1).max(100),
    at: z.string().datetime({ offset: true }),
  })
  .strict();
export type RemovalRequestBody = z.infer<typeof RemovalRequestBodySchema>;
export const RemovalRequestSchema = RemovalRequestBodySchema.extend({
  sig: z.string().min(1).max(200),
}).strict();
export type RemovalRequest = z.infer<typeof RemovalRequestSchema>;

function requestBytes(body: RemovalRequestBody): Uint8Array {
  return new TextEncoder().encode(`${REMOVAL_REQUEST_PREFIX}${canonicalJson(body)}`);
}

export function signRemovalRequest(body: RemovalRequestBody, secretKeyHex: string): RemovalRequest {
  const parsed = RemovalRequestBodySchema.parse(body);
  return { ...parsed, sig: toBase64Url(signBytes(secretKeyHex, requestBytes(parsed))) };
}

export type RemovalRequestResult =
  | { ok: true; request: RemovalRequest }
  | { ok: false; reason: 'malformed' | 'wrong_licence' | 'signer_not_listed' | 'bad_signature' };

/** Checks a request's form, licence and signature by the listed key of `by` (not the rule). */
export function verifyRemovalRequest(
  input: unknown,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
): RemovalRequestResult {
  const parsed = RemovalRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const request = parsed.data;
  if (request.licenceId !== licence.licenceId) return { ok: false, reason: 'wrong_licence' };
  const signer = licence.devices.find((d) => d.deviceId === request.by);
  if (!signer) return { ok: false, reason: 'signer_not_listed' };
  const { sig, ...body } = request;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromBase64Url(sig);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyBytes(signer.pubKey, requestBytes(body), sigBytes)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true, request };
}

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
    /**
     * A newer device removing an older one: when the relay took its request (the wait starts).
     * `at` must be at least `REMOVAL_WAIT_MS` later.
     */
    waitFrom: z.string().datetime({ offset: true }).optional(),
    /** With `waitFrom`: the newer device's signed request the wait began with. */
    request: RemovalRequestSchema.optional(),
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
        | 'signer_is_newer'
        | 'wait_not_over'
        | 'no_request';
    };

/**
 * May `by` remove `deviceId` (with key `pubKey`) under this licence? Itself only as "retired"; a
 * device that joined at the same time or after `by` (`activatedAt`) at once; an older one only with
 * a wait of `REMOVAL_WAIT_MS` between `waitFrom` and `at` (`wait_not_over`; without the timing,
 * `signer_is_newer`). The relay and every till apply the same rule; the relay also checks the wait
 * against its own clock and that it was not cancelled.
 */
export function mayRemoveDevice(
  licence: Pick<Licence, 'devices'> & Partial<Pick<Licence, 'licenceId'>>,
  by: string,
  target: { deviceId: string; pubKey: string },
  reason: RemovalReason,
  timing?: { waitFrom?: string; at: string; request?: unknown },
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
  // The older device (by activation time; the licence's list order breaks a tie) removes at once.
  const a = Date.parse(signer.activatedAt);
  const b = Date.parse(other.activatedAt);
  if (a < b || (a === b && signerAt < targetAt)) return { ok: true };
  if (!timing?.waitFrom) return { ok: false, reason: 'signer_is_newer' };
  // The wait rests on the newer device's own signed request for this very removal, and the
  // relay's stamp is no earlier than that request (removal-notice hardening).
  const req =
    licence.licenceId === undefined
      ? null
      : verifyRemovalRequest(timing.request, {
          licenceId: licence.licenceId,
          devices: licence.devices,
        });
  if (
    !req?.ok ||
    req.request.by !== by ||
    req.request.deviceId !== target.deviceId ||
    req.request.pubKey !== target.pubKey ||
    req.request.reason !== reason ||
    Date.parse(timing.waitFrom) < Date.parse(req.request.at) - REMOVAL_NOTICE_SKEW_MS
  ) {
    return { ok: false, reason: 'no_request' };
  }
  const waited = Date.parse(timing.at) - Date.parse(timing.waitFrom);
  return waited >= REMOVAL_WAIT_MS ? { ok: true } : { ok: false, reason: 'wait_not_over' };
}

/**
 * The relay takes a new notice only when its signed `at` is within this of the relay's own clock
 * (#123 review S4): a device cannot date a removal far ahead (so that it is never superseded) or
 * far back.
 */
export const REMOVAL_NOTICE_SKEW_MS = 5 * 60_000;

/**
 * A notice is superseded when the licence lists its device with that key as activated more than
 * `REMOVAL_SUPERSEDED_MARGIN_MS` after the notice was signed: the vendor added the device back
 * since (#123 review S2). `activatedAt` is stamped by the vendor's own computer, whose clock this
 * system does not check, so the margin is a day (#128 review S2): a vendor clock that runs ahead
 * by less than that can never un-remove a stolen device. A device re-added sooner stays out until
 * the vendor's revision bounds it (it fails closed), and is set up afresh with a new key.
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
  const may = mayRemoveDevice(licence, notice.by, notice, notice.reason, notice);
  return may.ok ? { ok: true, notice } : may;
}

/**
 * The owner's ask to a broken or replaced device: send everything you hold, then retire (ADR-026,
 * "sync first, then remove"). Signed by the asking device (after the owner PIN there), so the relay
 * cannot make a till retire itself: the target checks the signature, the who-may-remove rule and
 * the expiry before it does anything.
 */
export const REMOVAL_ASK_PREFIX = 'dawa-removal-ask-v1\n';
/** A target's clock may run this far ahead of the asker's and still answer (`verifyRemovalAsk`). */
export const REMOVAL_ASK_SKEW_MS = 2 * 60_000;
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
    /**
     * A newer device asking an older one, after its 24-hour request (ADR-026): the relay's stamp
     * of that request. `at` must be at least `REMOVAL_WAIT_MS` later, as for a notice.
     */
    waitFrom: z.string().datetime({ offset: true }).optional(),
    /** With `waitFrom`: the newer device's signed request the wait began with. */
    request: RemovalRequestSchema.optional(),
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
  /** How far this device's clock may be ahead of the asker's (the target allows a little). */
  skewMs = 0,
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
  if (!(until > at) || until - at > REMOVAL_ASK_MAX_MS || nowMs >= until + skewMs) {
    return { ok: false, reason: 'expired' };
  }
  const may = mayRemoveDevice(licence, ask.by, ask, ask.reason, ask);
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

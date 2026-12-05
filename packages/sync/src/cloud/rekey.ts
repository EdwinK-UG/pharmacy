import {
  REMOVAL_NOTICE_SKEW_MS,
  canonicalJson,
  ephemeralX25519,
  verifyDeviceProof,
  verifyRemovalNotice,
  x25519WithDevice,
  type LicenceDevice,
  type RemovalNotice,
} from '@dawa/licensing';
import { deriveSyncKeys, SYNC_KEY_BYTES, type DeviceProofSigner } from './crypto.js';
import { KID_RE, fromB64u, sha256Hex, toB64u } from './protocol.js';

/**
 * The key handoff (ADR-026, part c): after a rekey, every remaining till receives the new sync key
 * wrapped to its own device key (Ed25519 converted to X25519), in a message signed by the till
 * that rekeyed. Each till checks the message itself; the relay only stores and serves it.
 */
export const REKEY_PURPOSE = 'dawa-sync-rekey-v1';
const WRAP_SALT = new TextEncoder().encode('dawa-rekey-v1');
/**
 * How far a till's signing clock may follow the relay's from its own (#128 review M2): beyond
 * this it signs nothing. A message's `at` can therefore be up to this much (plus the five minutes
 * the relay allows) earlier than the truth, so a till counts a removal dated up to that much after
 * a message's `at` as removed by then (`REKEY_REMOVAL_SLACK_MS`): a lying relay cannot backdate a
 * handoff to slip the key to a device whose removal it hid from the rekeying till.
 */
export const MAX_RELAY_CLOCK_OFFSET_MS = 60 * 60_000;
export const REKEY_REMOVAL_SLACK_MS = MAX_RELAY_CLOCK_OFFSET_MS + REMOVAL_NOTICE_SKEW_MS;

/** A message older than this is refused: the till is paired again by QR. */
export const REKEY_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** A message dated further ahead of the till's clock is refused. */
export const REKEY_MAX_AHEAD_MS = 24 * 60 * 60_000;
/** The relay keeps and serves at most this many messages. */
export const MAX_REKEY_CHAIN = 16;
/** A message is never larger than this (the relay refuses more). */
export const MAX_REKEY_BYTES = 16 * 1024;
const MAX_RECIPIENTS = 64;
const MAX_NOTICES = 64;

export interface RekeyRecipient {
  /** Device id and the key the licence lists for it. */
  d: string;
  k: string;
  /** AES-GCM nonce and the wrapped new key (32 bytes plus the 16-byte tag), base64url. */
  iv: string;
  w: string;
}

export interface RekeyBody {
  v: 1;
  kind: 'rekey';
  licenceId: string;
  /** The device that rekeyed (it signs). */
  by: string;
  oldKid: string;
  newKid: string;
  /** When it was made (the sender's clock, ISO). */
  at: string;
  /** The message's ephemeral X25519 public key, base64url. */
  eph: string;
  to: RekeyRecipient[];
  /** The owners' removal notices that leave devices out. */
  notices: RemovalNotice[];
}

export interface RekeyMessage extends RekeyBody {
  sig: string;
}

type Devices = LicenceDevice[];
/** Is this device's key removed (a verified notice, or a licence bound)? */
export type RemovedCheck = (deviceId: string, pubKey: string) => boolean;

/**
 * Who receives the new key: every listed device, with its listed key, that is not removed and
 * was activated by the vendor no later than `atMs` (one that joined later is paired by QR). The
 * sender and every receiver apply this same rule to their own licence.
 */
export function rekeyRecipients(
  devices: Devices,
  removed: RemovedCheck,
  atMs: number,
): LicenceDevice[] {
  return devices.filter((d) => !removed(d.deviceId, d.pubKey) && Date.parse(d.activatedAt) <= atMs);
}

function wrapInfo(
  b: Pick<RekeyBody, 'licenceId' | 'oldKid' | 'newKid' | 'eph'>,
  d: string,
  k: string,
) {
  return new TextEncoder().encode(
    `dawa-rekey-wrap-v1|${b.licenceId}|${b.oldKid}|${b.newKid}|${d}|${k}|${b.eph}`,
  );
}

async function kekOf(shared: Uint8Array, info: Uint8Array) {
  const ikm = await crypto.subtle.importKey(
    'raw',
    shared as Uint8Array<ArrayBuffer>,
    'HKDF',
    false,
    ['deriveKey'],
  );
  shared.fill(0);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: WRAP_SALT, info: info as Uint8Array<ArrayBuffer> },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function bindOf(body: RekeyBody): Promise<string> {
  return sha256Hex(`${REKEY_PURPOSE}\n${canonicalJson(body)}`);
}

/**
 * Makes the signed message: the new key wrapped to each recipient (`rekeyRecipients` of the
 * sender's licence and the removals it knows), with the notices that leave devices out. The
 * ephemeral secret is dropped once the keys are wrapped.
 */
export async function buildRekey(input: {
  licenceId: string;
  devices: Devices;
  by: string;
  oldKid: string;
  newKey: Uint8Array;
  nowMs: number;
  /** The verified notices this till holds (only those for listed keys are carried). */
  notices: readonly RemovalNotice[];
  removed: RemovedCheck;
  signer: DeviceProofSigner;
}): Promise<RekeyMessage> {
  if (input.newKey.length !== SYNC_KEY_BYTES) throw new Error('A sync key is 32 bytes');
  const newKid = (await deriveSyncKeys(input.newKey, input.licenceId)).kid;
  if (newKid === input.oldKid) throw new Error('The new key is the old one');
  const at = new Date(input.nowMs).toISOString();
  const eph = ephemeralX25519();
  const head = {
    licenceId: input.licenceId,
    oldKid: input.oldKid,
    newKid,
    eph: toB64u(eph.publicKey),
  };
  const to: RekeyRecipient[] = [];
  // The notices it carries leave their devices out, exactly as each receiver will count them.
  const noticed = new Set(input.notices.map((n) => `${n.deviceId}|${n.pubKey}`));
  const removed: RemovedCheck = (d, k) => input.removed(d, k) || noticed.has(`${d}|${k}`);
  try {
    for (const r of rekeyRecipients(input.devices, removed, input.nowMs)) {
      const info = wrapInfo(head, r.deviceId, r.pubKey);
      const kek = await kekOf(x25519WithDevice(eph.secretKey, r.pubKey), info);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const w = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: info as Uint8Array<ArrayBuffer> },
          kek,
          input.newKey as Uint8Array<ArrayBuffer>,
        ),
      );
      to.push({ d: r.deviceId, k: r.pubKey, iv: toB64u(iv), w: toB64u(w) });
    }
  } finally {
    eph.secretKey.fill(0);
  }
  const listed = new Set(input.devices.map((d) => `${d.deviceId}|${d.pubKey}`));
  const body: RekeyBody = {
    v: 1,
    kind: 'rekey',
    licenceId: input.licenceId,
    by: input.by,
    oldKid: input.oldKid,
    newKid,
    at,
    eph: head.eph,
    to,
    notices: input.notices.filter((n) => listed.has(`${n.deviceId}|${n.pubKey}`)),
  };
  return { ...body, sig: await input.signer(REKEY_PURPOSE, await bindOf(body)) };
}

export type RekeyRefusal =
  | 'malformed'
  | 'wrong_licence'
  | 'signer_not_listed'
  | 'bad_signature'
  | 'signer_removed'
  | 'bad_notice'
  | 'replay'
  | 'rollback'
  | 'too_old'
  | 'from_future'
  | 'coverage'
  | 'not_recipient';

export type RekeyCheck = { ok: true; message: RekeyMessage } | { ok: false; reason: RekeyRefusal };

const DEVICE_RE = /^[A-Za-z0-9._:-]{1,100}$/;
/** Notice refusals that mean "settled by a later licence revision", not "forged". */
const UNLISTED = new Set(['target_not_listed', 'signer_not_listed', 'superseded']);
const HEX64 = /^[0-9a-f]{64}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

function shape(input: unknown): RekeyMessage | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const m = input as Record<string, unknown>;
  const keys = Object.keys(m).sort().join(',');
  if (keys !== 'at,by,eph,kind,licenceId,newKid,notices,oldKid,sig,to,v') return null;
  if (m.v !== 1 || m.kind !== 'rekey') return null;
  if (typeof m.licenceId !== 'string' || !DEVICE_RE.test(m.licenceId)) return null;
  if (typeof m.by !== 'string' || !DEVICE_RE.test(m.by)) return null;
  if (typeof m.oldKid !== 'string' || !KID_RE.test(m.oldKid)) return null;
  if (typeof m.newKid !== 'string' || !KID_RE.test(m.newKid) || m.newKid === m.oldKid) return null;
  if (typeof m.at !== 'string' || !Number.isFinite(Date.parse(m.at))) return null;
  if (typeof m.eph !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(m.eph)) return null;
  if (typeof m.sig !== 'string' || m.sig.length > 400) return null;
  if (!Array.isArray(m.to) || m.to.length > MAX_RECIPIENTS) return null;
  for (const r of m.to as unknown[]) {
    if (typeof r !== 'object' || r === null) return null;
    const x = r as Record<string, unknown>;
    if (Object.keys(x).sort().join(',') !== 'd,iv,k,w') return null;
    if (typeof x.d !== 'string' || !DEVICE_RE.test(x.d)) return null;
    if (typeof x.k !== 'string' || !HEX64.test(x.k)) return null;
    if (typeof x.iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(x.iv)) return null;
    if (typeof x.w !== 'string' || !B64U.test(x.w) || x.w.length !== 64) return null;
  }
  if (!Array.isArray(m.notices) || m.notices.length > MAX_NOTICES) return null;
  return m as unknown as RekeyMessage;
}

/**
 * Checks a rekey message at a remaining till (ADR-026, key handoff), against its own licence and
 * the removals it knows, never the relay's word:
 *  1. well formed, for this licence, signed by `by` with the key the licence lists for it;
 *  2. every notice it carries verifies (one a later licence revision settled is ignored); `by` is
 *     not removed (by any notice or bound this till knows, whenever);
 *  3. `oldKid` is this till's current key id (else a replay), `newKid` is not one it left;
 *  4. dated no more than a day ahead, no more than 30 days back;
 *  5. judged as of its own `at` (a till catching up on older messages must not be locked out by
 *     what it learned since): it gives the key to every listed device that was not removed by
 *     then, each with its listed key, and to nobody removed by then;
 *  6. this device is one of them.
 */
export async function verifyRekey(
  input: unknown,
  ctx: {
    licence: { licenceId: string; devices: Devices };
    deviceId: string;
    currentKid: string;
    /** Key ids this till moved away from (it never goes back). */
    retiredKids: ReadonlySet<string>;
    nowMs: number;
    /**
     * When this till learned the key was removed (a notice's signed `at`, or a licence bound's
     * `removedAt`, in ms), or null when it is not removed. A message is judged by what held at
     * its own `at`: a device removed later was rightly a recipient then (#128 review M1).
     */
    removedAt: (deviceId: string, pubKey: string) => number | null;
  },
): Promise<RekeyCheck> {
  const m = shape(input);
  if (!m) return { ok: false, reason: 'malformed' };
  if (m.licenceId !== ctx.licence.licenceId) return { ok: false, reason: 'wrong_licence' };
  const signer = ctx.licence.devices.find((d) => d.deviceId === m.by);
  if (!signer) return { ok: false, reason: 'signer_not_listed' };
  const { sig, ...body } = m;
  // The proof's own time is not checked: the message's freshness is its signed `at` (step 4).
  const ts = Number(sig.split('.').slice(-4)[0]);
  const proof = verifyDeviceProof(
    sig,
    { licenceId: m.licenceId, devices: [signer] },
    REKEY_PURPOSE,
    Number.isSafeInteger(ts) ? ts : 0,
    await bindOf(body),
  );
  if (!proof.ok || proof.deviceId !== m.by) return { ok: false, reason: 'bad_signature' };
  const noticed = new Set<string>();
  for (const n of m.notices) {
    const v = verifyRemovalNotice(n, ctx.licence);
    if (!v.ok) {
      // A notice whose device (or signer) this licence no longer lists, or lists again, was
      // settled by a later vendor revision: it says nothing now. Anything else is a bad message.
      if (UNLISTED.has(v.reason)) continue;
      return { ok: false, reason: 'bad_notice' };
    }
    // Dated more than a day ahead of this till: never supersedable, so not taken (#128 S7).
    if (Date.parse(v.notice.at) > ctx.nowMs + REKEY_MAX_AHEAD_MS) {
      return { ok: false, reason: 'bad_notice' };
    }
    noticed.add(`${v.notice.deviceId}|${v.notice.pubKey}`);
  }
  const at = Date.parse(m.at);
  // Removed by the time the message was made: carried in it, or known here with a time no later
  // than its `at` plus the clock slack its sender's clock may have had.
  const removedBy: RemovedCheck = (d, k) => {
    if (noticed.has(`${d}|${k}`)) return true;
    const t = ctx.removedAt(d, k);
    return t !== null && t <= at + REKEY_REMOVAL_SLACK_MS;
  };
  // The signer must not be removed at all: a removed key's handoff is never followed.
  if (noticed.has(`${signer.deviceId}|${signer.pubKey}`)) {
    return { ok: false, reason: 'signer_removed' };
  }
  if (ctx.removedAt(signer.deviceId, signer.pubKey) !== null) {
    return { ok: false, reason: 'signer_removed' };
  }
  if (m.oldKid !== ctx.currentKid) return { ok: false, reason: 'replay' };
  if (ctx.retiredKids.has(m.newKid)) return { ok: false, reason: 'rollback' };
  if (at > ctx.nowMs + REKEY_MAX_AHEAD_MS) return { ok: false, reason: 'from_future' };
  if (ctx.nowMs - at > REKEY_MAX_AGE_MS) return { ok: false, reason: 'too_old' };
  const expected = rekeyRecipients(ctx.licence.devices, removedBy, at);
  const want = new Set(expected.map((d) => `${d.deviceId}|${d.pubKey}`));
  const listed = new Set(ctx.licence.devices.map((d) => `${d.deviceId}|${d.pubKey}`));
  const got = new Set(m.to.map((r) => `${r.d}|${r.k}`));
  // Coverage: every device that should have the key has it (nobody is locked out), and nobody
  // else does: a listed device only if expected; a device no longer listed only if this till does
  // not know it was removed by then (the vendor dropped it later).
  if (
    got.size !== m.to.length ||
    [...want].some((k) => !got.has(k)) ||
    m.to.some((r) =>
      listed.has(`${r.d}|${r.k}`) ? !want.has(`${r.d}|${r.k}`) : removedBy(r.d, r.k),
    )
  ) {
    return { ok: false, reason: 'coverage' };
  }
  if (!expected.some((d) => d.deviceId === ctx.deviceId))
    return { ok: false, reason: 'not_recipient' };
  return { ok: true, message: m };
}

/** The receiver's X25519 share with the message's ephemeral key (its device secret stays in the app). */
export type KeyAgreement = (ephemeralPublicKey: Uint8Array) => Promise<Uint8Array>;

/**
 * Opens this device's entry of a VERIFIED message: the new key, whose key id must be the signed
 * `newKid`. Throws when it does not open (a swapped or damaged entry).
 */
export async function openRekey(
  message: RekeyMessage,
  self: { deviceId: string; pubKey: string },
  keyAgreement: KeyAgreement,
): Promise<Uint8Array> {
  const mine = message.to.find((r) => r.d === self.deviceId && r.k === self.pubKey);
  if (!mine) throw new Error('This device is not among the recipients');
  const info = wrapInfo(message, mine.d, mine.k);
  const kek = await kekOf(await keyAgreement(fromB64u(message.eph)), info);
  const key = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromB64u(mine.iv) as Uint8Array<ArrayBuffer>,
        additionalData: info as Uint8Array<ArrayBuffer>,
      },
      kek,
      fromB64u(mine.w) as Uint8Array<ArrayBuffer>,
    ),
  );
  if (key.length !== SYNC_KEY_BYTES) throw new Error('The wrapped key is not a sync key');
  if ((await deriveSyncKeys(key, message.licenceId)).kid !== message.newKid) {
    key.fill(0);
    throw new Error('The wrapped key is not the announced one');
  }
  return key;
}

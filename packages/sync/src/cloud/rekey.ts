import {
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
 * this it signs nothing, so a lying relay cannot date the owner's removal back into the day of the
 * supersede margin. (Coverage does not use clocks at all: `verifyRekeyChain`.)
 */
export const MAX_RELAY_CLOCK_OFFSET_MS = 60 * 60_000;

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
  | 'not_recipient'
  /**
   * The chain ends in a handoff that gives the key to a device this till knows was removed: no
   * later handoff (yet) takes it away. Nothing is switched; the till waits for the next link.
   */
  | 'chain_incomplete';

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
 * Checks one rekey message (ADR-026, key handoff) against a till's own licence and the removals
 * it knows, never the relay's word, and with no clock but the message's own age:
 *  1. well formed, for this licence, signed by `by` with the key the licence lists for it;
 *  2. every notice it carries verifies (one a later licence revision settled is ignored; one dated
 *     more than a day ahead is refused); `by` is not removed (by any notice or bound known here);
 *  3. `oldKid` is this till's current key id (else a replay), `newKid` is not one it left;
 *  4. dated no more than a day ahead, no more than 30 days back;
 *  5. nobody is locked out: every listed device, with its listed key, activated by `at`, that
 *     neither this message nor this till knows to be removed, is a recipient; no device the
 *     message itself removes is one; no duplicates;
 *  6. this device is one of them.
 * A recipient this till knows was removed (perhaps after the message: it rightly held that key
 * then) is judged over the whole chain by `verifyRekeyChain`, or refused outright for a message
 * that is to be the newest (`tip`, the relay's check at commit).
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
    /** A key this till knows was removed (a verified notice, a licence bound), whenever. */
    removed: RemovedCheck;
    /** This message becomes the newest: a removed recipient is refused here (the relay's check). */
    tip?: boolean;
    /**
     * Whether the signer of a carried notice counts as removed (its notices are then ignored);
     * `removed` when not given. A chain judges it by its own order (`verifyRekeyChain`).
     */
    signerGone?: RemovedCheck;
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
  const ignored = new Set<string>();
  const noticed = carriedRemovals(m, ctx, undefined, ctx.signerGone ?? ctx.removed, ignored);
  if (noticed === null) return { ok: false, reason: 'bad_notice' };
  // The signer must not be removed at all: a removed key's handoff is never followed.
  if (noticed.has(`${signer.deviceId}|${signer.pubKey}`)) {
    return { ok: false, reason: 'signer_removed' };
  }
  // Known here to be removed: the newest is refused (the relay's check); in a chain, the tip's
  // signer is judged over the chain (`verifyRekeyChain`, #128 review N18).
  if (ctx.tip === true && ctx.removed(signer.deviceId, signer.pubKey)) {
    return { ok: false, reason: 'signer_removed' };
  }
  if (m.oldKid !== ctx.currentKid) return { ok: false, reason: 'replay' };
  if (ctx.retiredKids.has(m.newKid)) return { ok: false, reason: 'rollback' };
  const at = Date.parse(m.at);
  if (at > ctx.nowMs + REKEY_MAX_AHEAD_MS) return { ok: false, reason: 'from_future' };
  if (ctx.nowMs - at > REKEY_MAX_AGE_MS) return { ok: false, reason: 'too_old' };
  // A device whose carried notice was ignored (its signer removed) is not required either way.
  const known: RemovedCheck = (d, k) =>
    noticed.has(`${d}|${k}`) || ignored.has(`${d}|${k}`) || ctx.removed(d, k);
  const expected = rekeyRecipients(ctx.licence.devices, known, at);
  const got = new Set(m.to.map((r) => `${r.d}|${r.k}`));
  const listed = new Map(ctx.licence.devices.map((d) => [`${d.deviceId}|${d.pubKey}`, d]));
  if (
    got.size !== m.to.length ||
    expected.some((d) => !got.has(`${d.deviceId}|${d.pubKey}`)) ||
    m.to.some((r) => {
      const key = `${r.d}|${r.k}`;
      // The message removes it itself: giving it the key contradicts the message.
      if (noticed.has(key)) return true;
      // Known here to be removed: the chain decides (or, as the newest, never).
      if (ctx.removed(r.d, r.k)) return ctx.tip === true;
      // A listed device that is no recipient by the rule (activated after `at`).
      const d = listed.get(key);
      return d !== undefined && Date.parse(d.activatedAt) > at;
    })
  ) {
    return { ok: false, reason: 'coverage' };
  }
  const self = ctx.licence.devices.find((d) => d.deviceId === ctx.deviceId);
  if (!self || !got.has(`${self.deviceId}|${self.pubKey}`)) {
    return { ok: false, reason: 'not_recipient' };
  }
  return { ok: true, message: m };
}

/**
 * The keys the message's own (verified, not settled) notices remove; null for a bad notice.
 * `settled`, when given, collects the keys of notices whose device this licence no longer lists
 * (the vendor's revision dropped it): removed for good, though the notice cannot be checked now.
 */
function carriedRemovals(
  m: RekeyMessage,
  ctx: { licence: { licenceId: string; devices: Devices }; nowMs: number },
  settled?: Set<string>,
  /**
   * Whether a signer of a carried notice is known to be removed (removal-notice hardening): its
   * notices are ignored, and their devices go to `ignored` (neither required as recipients nor
   * taken as removed here). Also when the same message carries that signer's own removal.
   */
  signerGone?: RemovedCheck,
  ignored?: Set<string>,
): Set<string> | null {
  const noticed = new Set<string>();
  const verified: RemovalNotice[] = [];
  for (const n of m.notices) {
    const v = verifyRemovalNotice(n, ctx.licence);
    if (!v.ok) {
      // A notice whose device (or signer) this licence no longer lists, or lists again, was
      // settled by a later vendor revision: it says nothing now. Anything else is a bad message.
      if (!UNLISTED.has(v.reason)) return null;
      if (v.reason === 'target_not_listed') {
        const t = n as { deviceId?: unknown; pubKey?: unknown };
        settled?.add(`${String(t.deviceId)}|${String(t.pubKey)}`);
      }
      continue;
    }
    // Dated more than a day ahead of this till: never supersedable, so not taken (#128 review S7).
    if (Date.parse(v.notice.at) > ctx.nowMs + REKEY_MAX_AHEAD_MS) return null;
    verified.push(v.notice);
  }
  const inMessage = new Set(verified.map((n) => `${n.deviceId}|${n.pubKey}`));
  for (const n of verified) {
    const key = `${n.deviceId}|${n.pubKey}`;
    if (n.by !== n.deviceId) {
      const signer = ctx.licence.devices.find((d) => d.deviceId === n.by);
      const signerKey = signer ? `${signer.deviceId}|${signer.pubKey}` : '';
      if (
        signer &&
        (inMessage.has(signerKey) || (signerGone?.(signer.deviceId, signer.pubKey) ?? false))
      ) {
        ignored?.add(key);
        continue;
      }
    }
    noticed.add(key);
  }
  return noticed;
}

export type RekeyChainCheck =
  | { ok: true; messages: RekeyMessage[] }
  | { ok: false; reason: RekeyRefusal | 'no_message'; tipKid?: string };

/**
 * Checks the relay's chain of handoffs from this till's key id to its tip (#128 review M3): each
 * message by `verifyRekey`, in order, and then the chain as a whole, with no clock:
 *  - the FINAL key is handed to no device this till knows was removed (its own notices and bounds,
 *    and every notice any message in the chain carries); a chain that ends in such a handoff is
 *    `chain_incomplete` (a relay cut it short, or the next rekey has not happened yet): nothing is
 *    switched and the till waits for the next link, giving `tipKid` to ask from;
 *  - an earlier handoff may have given its key to a device removed later: the device holds only
 *    that earlier key, which nothing is written under once the chain is followed. How the till
 *    knows of the removal does not matter (its own notice, a licence bound, a notice the chain
 *    carries, or one the vendor's revision has settled since): the final key decides (#128 M4).
 * A message for an earlier key id is skipped (a replay). Returns the messages to follow, in order.
 */
export async function verifyRekeyChain(
  list: readonly unknown[],
  ctx: Omit<Parameters<typeof verifyRekey>[1], 'tip'>,
): Promise<RekeyChainCheck> {
  /**
   * Walks the chain from this till's key id, judging the signers of carried notices with
   * `gone(i)` for the i-th link followed. Returns the links followed, or why not.
   */
  const walk = async (
    gone: (i: number) => RemovedCheck,
  ): Promise<{ ok: true; messages: RekeyMessage[]; kid: string } | RekeyChainCheck> => {
    const messages: RekeyMessage[] = [];
    const left = new Set(ctx.retiredKids);
    let kid = ctx.currentKid;
    let replays = 0;
    // Removals the links followed so far carried: a later link need not hand those devices the
    // key (an earlier link of the chain removed them).
    const sofar = new Set<string>();
    for (const item of list) {
      const i = messages.length;
      const v = await verifyRekey(item, {
        ...ctx,
        currentKid: kid,
        retiredKids: left,
        removed: (d, k) => ctx.removed(d, k) || sofar.has(`${d}|${k}`),
        signerGone: gone(i),
      });
      if (!v.ok) {
        if (v.reason === 'replay') {
          replays += 1;
          continue;
        }
        return { ok: false, reason: v.reason };
      }
      messages.push(v.message);
      // Also those whose notice was ignored here: tolerated either way in the links after.
      const ignored = new Set<string>();
      for (const k of carriedRemovals(v.message, ctx, undefined, gone(i), ignored) ?? []) {
        sofar.add(k);
      }
      for (const k of ignored) sofar.add(k);
      left.add(kid);
      kid = v.message.newKid;
    }
    if (messages.length === 0) return { ok: false, reason: replays > 0 ? 'replay' : 'no_message' };
    return { ok: true, messages, kid };
  };
  // A notice carried by link i and signed by a device this till knows was removed counts only
  // when a LATER link of the chain carries that device's removal: by the chain's order it was
  // signed before (removal-notice hardening). Which links are followed does not depend on that,
  // so they are found first, trusting no such notice; then judged with the order.
  // Every signer of a carried notice taken as removed: such notices are ignored, their devices
  // tolerated either way, so no link is refused for them here.
  const found = await walk(() => () => true);
  if (!found.ok || !('kid' in found)) return found as RekeyChainCheck;
  const removedIn = found.messages.map(
    (m) => new Set(m.notices.map((n) => `${n.deviceId}|${n.pubKey}`)),
  );
  const signerKeyOf = (m: RekeyMessage) => {
    const d = ctx.licence.devices.find((x) => x.deviceId === m.by);
    return d ? `${d.deviceId}|${d.pubKey}` : null;
  };
  const gone =
    (i: number): RemovedCheck =>
    (d, k) => {
      const key = `${d}|${k}`;
      if (removedIn.slice(0, i).some((s) => s.has(key))) return true;
      if (!ctx.removed(d, k)) return false;
      // The chain's order shows only when the maker of link i held the notice: it counts when
      // that maker is not a device known to be removed (so not the notice's own signer either),
      // and a later link carries the signer's removal (#135 review M1).
      const maker = signerKeyOf(found.messages[i] as RekeyMessage);
      const [md, mk] = maker === null ? ['', ''] : maker.split('|');
      const honestMaker = maker !== null && !ctx.removed(md as string, mk as string);
      return !(honestMaker && removedIn.slice(i + 1).some((s) => s.has(key)));
    };
  const judged = await walk(gone);
  if (!judged.ok || !('kid' in judged)) return judged as RekeyChainCheck;
  const { messages, kid } = judged;
  // Every removal this till knows of: its own (notices, bounds) and the chain's, settled or not.
  const everCarried = new Set<string>();
  for (const [index, m] of messages.entries()) {
    // A link signed by a device whose removal an EARLIER link of the chain carries: the device
    // signed it after the chain says it was removed (#128 review N18). By the chain's own order,
    // with no clock: a device that rekeyed and was removed later (its notice in a later link)
    // is fine, as its key is not the one the till ends on (the tip rule below).
    const signer = ctx.licence.devices.find((d) => d.deviceId === m.by);
    if (signer && everCarried.has(`${signer.deviceId}|${signer.pubKey}`)) {
      return { ok: false, reason: 'signer_removed' };
    }
    for (const k of carriedRemovals(m, ctx, everCarried, gone(index)) ?? []) everCarried.add(k);
  }
  const tip = messages[messages.length - 1] as RekeyMessage;
  // The final key was made by a device known to be removed (this till's notices and bounds, or
  // any link's notice): it holds that key, and no later honest link can follow from it.
  const tipSigner = ctx.licence.devices.find((d) => d.deviceId === tip.by);
  if (
    tipSigner &&
    (everCarried.has(`${tipSigner.deviceId}|${tipSigner.pubKey}`) ||
      ctx.removed(tipSigner.deviceId, tipSigner.pubKey))
  ) {
    return { ok: false, reason: 'signer_removed' };
  }
  // A device whose removal the final link carries but this till ignored (its signer removed) is
  // not left out by it: only earlier links may (#135 review S2).
  const tipIgnored = new Set<string>();
  carriedRemovals(tip, ctx, undefined, gone(messages.length - 1), tipIgnored);
  const tipTo = new Set(tip.to.map((r) => `${r.d}|${r.k}`));
  const stillKnown: RemovedCheck = (d, k) => everCarried.has(`${d}|${k}`) || ctx.removed(d, k);
  if (
    rekeyRecipients(ctx.licence.devices, stillKnown, Date.parse(tip.at)).some((d) => {
      const key = `${d.deviceId}|${d.pubKey}`;
      return tipIgnored.has(key) && !tipTo.has(key);
    })
  ) {
    return { ok: false, reason: 'coverage' };
  }
  if (tip.to.some((r) => everCarried.has(`${r.d}|${r.k}`) || ctx.removed(r.d, r.k))) {
    return { ok: false, reason: 'chain_incomplete', tipKid: kid };
  }
  return { ok: true, messages };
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

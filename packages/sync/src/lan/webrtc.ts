/**
 * Reaching the hub from a browser (ADR-027 §2–3): the QR code's link, and a WebRTC data channel
 * opened with nothing but what the link says. The hub runs ICE-lite and sends no answer, so this
 * side writes the hub's session description itself; the browser then refuses the hub unless its
 * DTLS certificate has the fingerprint in the link.
 */
import {
  createDeviceProof,
  verifyDeviceProof,
  type Licence,
  type RemovalNotice,
} from '@dawa/licensing';
import { connectLocal, validEndpoint } from './peer-wire.js';
import { sha256Hex } from '../cloud/protocol.js';
import { ChannelClosedError, type ChannelClient, type MessageChannelLike } from './channel.js';
export { lanBaseUrl } from './hub.js';

/** What the hub PC signs its QR link for (a device proof with its own key, ADR-027 §2). */
export const LAN_LINK_PURPOSE = 'dawa-lan-link-v1';
/** How far ahead of this device's clock a link's date may be (the PC's clock may run a little fast). */
const LINK_FUTURE_MS = 5 * 60_000;

/** What a device keeps about its pharmacy's hub (device-local storage, not the ledger). */
export interface LanHubRecord {
  v: 1;
  licenceId: string;
  /** The pharmacy's sync key id: a code of another pharmacy (or key) is refused. */
  kid: string;
  /** The hub PC's device id. */
  hubDeviceId: string;
  /** `ip:port`, most likely first. */
  addrs: string[];
  ufrag: string;
  pwd: string;
  /** SHA-256 of the hub's DTLS certificate, base64url (43 characters). */
  fingerprint: string;
  /** When the link was made (ms): of two links of one hub, the newest wins. */
  t: number;
  /** The hub PC's device proof over everything else (purpose `dawa-lan-link-v1`). */
  s: string;
}

/** The canonical text a link's signature covers. */
function linkText(r: Omit<LanHubRecord, 's'>): string {
  return [
    'dawa-lan-link-v1',
    r.licenceId,
    r.kid,
    r.hubDeviceId,
    r.addrs.join(','),
    r.ufrag,
    r.pwd,
    r.fingerprint,
    String(r.t),
  ].join('\n');
}

/** Signs a hub's link with the hub PC's device key. */
export async function signLanLink(
  r: Omit<LanHubRecord, 's'>,
  secretKeyHex: string,
): Promise<LanHubRecord> {
  const s = createDeviceProof({
    deviceId: r.hubDeviceId,
    secretKeyHex,
    licenceId: r.licenceId,
    purpose: LAN_LINK_PURPOSE,
    nowMs: r.t,
    bind: await sha256Hex(linkText(r)),
  });
  return { ...r, s };
}

/**
 * Whether a device of `licence` may use this link (ADR-027 §2): its pharmacy and key, signed by
 * the device it names, which the licence lists and nothing has removed.
 */
export async function checkLanLink(
  r: LanHubRecord,
  input: {
    licence: Pick<Licence, 'licenceId' | 'devices' | 'removed'>;
    kid: string;
    /** This device's GLOBAL removal notices (a LAN notice never revokes a hub's code, M5). */
    notices?: readonly Pick<RemovalNotice, 'deviceId' | 'pubKey'>[];
    /** Now (ms), for the link's date: one far in the future would stay "newest" for ever. */
    now?: number;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (r.t > (input.now ?? Date.now()) + LINK_FUTURE_MS) {
    return { ok: false, reason: 'That code is dated in the future. Check the PC’s clock.' };
  }
  if (r.licenceId !== input.licence.licenceId) {
    return { ok: false, reason: 'That code is for another pharmacy.' };
  }
  if (r.kid !== input.kid) {
    return {
      ok: false,
      reason: 'That code is for another sync key. Pair this device again first.',
    };
  }
  const { s, ...rest } = r;
  const v = verifyDeviceProof(
    s,
    input.licence,
    LAN_LINK_PURPOSE,
    r.t,
    await sha256Hex(linkText(rest)),
  );
  if (!v.ok || v.deviceId !== r.hubDeviceId) {
    return { ok: false, reason: 'That code is not signed by a computer of this pharmacy.' };
  }
  const key = input.licence.devices.find((d) => d.deviceId === r.hubDeviceId)?.pubKey;
  const removed =
    (input.licence.removed ?? []).some((x) => x.deviceId === r.hubDeviceId && x.pubKey === key) ||
    (input.notices ?? []).some((n) => n.deviceId === r.hubDeviceId && n.pubKey === key);
  if (removed) return { ok: false, reason: 'That computer was removed from the pharmacy.' };
  return { ok: true };
}

/** The link in the hub's QR code: `<app>/?lan#v=1&l=…&k=…&h=…&a=…&u=…&p=…&f=…`. */
export function lanLink(appOrigin: string, r: LanHubRecord): string {
  const q = new URLSearchParams({
    v: '1',
    l: r.licenceId,
    k: r.kid,
    h: r.hubDeviceId,
    a: r.addrs.join(','),
    u: r.ufrag,
    p: r.pwd,
    f: r.fingerprint,
    t: String(r.t),
    s: r.s,
  });
  return `${appOrigin}/?lan#${q.toString()}`;
}

/** The hub record a link describes, or null for anything malformed. */
export function parseLanLink(href: string): LanHubRecord | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!url.searchParams.has('lan')) return null;
  const q = new URLSearchParams(url.hash.slice(1));
  if (q.get('v') !== '1') return null;
  return validLanRecord({
    v: 1,
    licenceId: q.get('l') ?? '',
    kid: q.get('k') ?? '',
    hubDeviceId: q.get('h') ?? '',
    addrs: (q.get('a') ?? '').split(',').filter(Boolean),
    ufrag: q.get('u') ?? '',
    pwd: q.get('p') ?? '',
    fingerprint: q.get('f') ?? '',
    t: Number(q.get('t') ?? 'x'),
    s: q.get('s') ?? '',
  });
}

/**
 * A hub record as kept (or parsed), checked field by field: the same rules as a link, so a value
 * edited in storage cannot get through. Null when anything is off.
 */
export function validLanRecord(x: unknown): LanHubRecord | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
  const addrs = Array.isArray(o['addrs'])
    ? (o['addrs'] as unknown[]).filter((a): a is string => typeof a === 'string')
    : [];
  const r: LanHubRecord = {
    v: 1,
    licenceId: str('licenceId'),
    kid: str('kid'),
    hubDeviceId: str('hubDeviceId'),
    addrs,
    ufrag: str('ufrag'),
    pwd: str('pwd'),
    fingerprint: str('fingerprint'),
    t: typeof o['t'] === 'number' ? o['t'] : Number.NaN,
    s: str('s'),
  };
  const ok =
    o['v'] === 1 &&
    /^lic_[A-Za-z0-9]{6,40}$/.test(r.licenceId) &&
    /^[0-9a-f]{16}$/.test(r.kid) &&
    /^[A-Za-z0-9_-]{1,64}$/.test(r.hubDeviceId) &&
    Array.isArray(o['addrs']) &&
    addrs.length === (o['addrs'] as unknown[]).length &&
    validEndpoint(r) &&
    Number.isSafeInteger(r.t) &&
    r.t > 0 &&
    /^[\x21-\x7e]{20,400}$/.test(r.s);
  return ok ? r : null;
}

export { hubAnswerSdp, type PeerConnectionCtor } from './peer-wire.js';
export function connectHub(r: LanHubRecord, opts?: Parameters<typeof connectLocal>[1]) {
  return connectLocal(r, opts);
}

/**
 * A `fetch` to the hub that connects when needed and reconnects after the channel closes. One
 * connection attempt at a time; while none can be made, requests fail at once (offline).
 */
export interface LanConnection {
  fetch: (request: Request) => Promise<Response>;
  /** The challenge of the channel requests go on now (connecting if needed). */
  challenge(): Promise<string>;
  /**
   * Sends a request signed for `challenge` on that channel only: if the channel was replaced
   * meanwhile (the hub dropped the till), it fails as `ChannelClosedError` and the next round
   * signs again, instead of reaching the hub with a stale proof (a misleading licence refusal).
   */
  fetchOn?(challenge: string, request: Request): Promise<Response>;
  close(): void;
  readonly connected: boolean;
}

export function lanFetch(
  connect: () => Promise<MessageChannelLike>,
  wrap: (ch: MessageChannelLike) => ChannelClient,
): LanConnection {
  let current: { ch: MessageChannelLike; fetch: ChannelClient } | null = null;
  let connecting: Promise<void> | null = null;
  const ensure = async () => {
    if (current?.ch.open) return current;
    connecting ??= connect()
      .then((ch) => {
        current = { ch, fetch: wrap(ch) };
      })
      .finally(() => {
        connecting = null;
      });
    await connecting;
    if (!current?.ch.open) throw new ChannelClosedError();
    return current;
  };
  return {
    fetch: async (request) => (await ensure()).fetch(request),
    challenge: async () => (await ensure()).fetch.challenge,
    fetchOn: async (challenge, request) => {
      const c = await ensure();
      if ((await c.fetch.challenge) !== challenge) throw new ChannelClosedError();
      return c.fetch(request);
    },
    close() {
      current?.ch.close();
      current = null;
    },
    get connected() {
      return current?.ch.open ?? false;
    },
  };
}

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
import { sha256Hex } from '../cloud/protocol.js';
import {
  ChannelClosedError,
  Inbox,
  type ChannelClient,
  type MessageChannelLike,
} from './channel.js';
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

const ADDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/;
const ICE_RE = /^[A-Za-z0-9+/]+$/;

function validAddr(a: string): boolean {
  const m = ADDR_RE.exec(a);
  if (!m) return false;
  const nums = m.slice(1, 5).map(Number);
  const port = Number(m[5]);
  if (!nums.every((n) => n <= 255) || port < 1 || port > 65535) return false;
  const [o1, o2] = nums as [number, number, number, number];
  // Only the hub PC's LAN addresses (ADR-027 §2): 10/8, 172.16/12, 192.168/16, and carrier-grade
  // NAT 100.64/10 (some hotspots hand those out). A link naming any other host is refused.
  return (
    o1 === 10 ||
    (o1 === 172 && o2 >= 16 && o2 <= 31) ||
    (o1 === 192 && o2 === 168) ||
    (o1 === 100 && o2 >= 64 && o2 <= 127)
  );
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
    addrs.length >= 1 &&
    addrs.length <= 4 &&
    addrs.every(validAddr) &&
    ICE_RE.test(r.ufrag) &&
    r.ufrag.length >= 4 &&
    r.ufrag.length <= 64 &&
    ICE_RE.test(r.pwd) &&
    r.pwd.length >= 22 &&
    r.pwd.length <= 64 &&
    /^[A-Za-z0-9_-]{43}$/.test(r.fingerprint) &&
    Number.isSafeInteger(r.t) &&
    r.t > 0 &&
    /^[\x21-\x7e]{20,400}$/.test(r.s);
  return ok ? r : null;
}

function sdpFingerprint(b64u: string): string {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
  const raw = atob(b64);
  return Array.from(raw, (c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join(
    ':',
  );
}

/** The hub's side of the session, as the hub would describe it (ICE-lite, DTLS server). */
export function hubAnswerSdp(r: LanHubRecord, addr: string): string {
  const [ip, port] = addr.split(':') as [string, string];
  return (
    [
      'v=0',
      'o=- 1 1 IN IP4 0.0.0.0',
      's=-',
      't=0 0',
      'a=group:BUNDLE 0',
      'a=ice-lite',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      'a=mid:0',
      `a=ice-ufrag:${r.ufrag}`,
      `a=ice-pwd:${r.pwd}`,
      `a=fingerprint:sha-256 ${sdpFingerprint(r.fingerprint)}`,
      'a=setup:passive',
      'a=sctp-port:5000',
      'a=max-message-size:262144',
      `a=candidate:1 1 udp 2130706431 ${ip} ${port} typ host`,
      'a=end-of-candidates',
    ].join('\r\n') + '\r\n'
  );
}

/** The parts of the browser's WebRTC API used here (this package does not assume a DOM). */
interface DataChannelLike {
  binaryType: string;
  readonly readyState: string;
  send(data: Uint8Array): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
}
interface PeerConnectionLike {
  createDataChannel(label: string): DataChannelLike;
  createOffer(): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(d: { type: string; sdp?: string }): Promise<void>;
  setRemoteDescription(d: { type: 'answer'; sdp: string }): Promise<void>;
  close(): void;
  readonly connectionState: string;
  onconnectionstatechange: (() => void) | null;
}
export type PeerConnectionCtor = new () => PeerConnectionLike;

/**
 * Opens a data channel to the hub, trying its addresses in order. Rejects when none answers in
 * `timeoutMs` each (the PC is off, another network, or the network blocks it).
 */
export async function connectHub(
  r: LanHubRecord,
  opts: { timeoutMs?: number; RTCPeerConnection?: PeerConnectionCtor } = {},
): Promise<MessageChannelLike> {
  const Ctor =
    opts.RTCPeerConnection ??
    (globalThis as { RTCPeerConnection?: PeerConnectionCtor }).RTCPeerConnection;
  if (!Ctor) throw new Error('This browser cannot open a local network connection');
  let last: unknown = null;
  for (const addr of r.addrs) {
    try {
      return await connectOne(Ctor, r, addr, opts.timeoutMs ?? 8000);
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error('The PC did not answer on the local network');
}

function connectOne(
  Ctor: PeerConnectionCtor,
  r: LanHubRecord,
  addr: string,
  timeoutMs: number,
): Promise<MessageChannelLike> {
  return new Promise((resolve, reject) => {
    const pc = new Ctor();
    const dc = pc.createDataChannel('dawa-sync');
    dc.binaryType = 'arraybuffer';
    let settled = false;
    const timer = setTimeout(
      () => fail(new Error('The PC did not answer on the local network')),
      timeoutMs,
    );
    function fail(e: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.close();
      reject(e);
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') fail(new Error('The local network connection failed'));
    };
    dc.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const inbox = new Inbox();
      const ch: MessageChannelLike = {
        get onmessage() {
          return inbox.onmessage;
        },
        set onmessage(h) {
          inbox.onmessage = h;
        },
        onclose: null,
        get open() {
          return dc.readyState === 'open';
        },
        send(data) {
          if (dc.readyState !== 'open') throw new ChannelClosedError();
          dc.send(data);
        },
        close() {
          dc.close();
          pc.close();
        },
      };
      dc.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) inbox.deliver(new Uint8Array(ev.data));
      };
      let closed = false;
      const closedOnce = () => {
        if (closed) return;
        closed = true;
        ch.onclose?.();
      };
      dc.onclose = closedOnce;
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closedOnce();
      };
      resolve(ch);
    };
    void pc
      .createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => pc.setRemoteDescription({ type: 'answer', sdp: hubAnswerSdp(r, addr) }))
      .catch((e: unknown) => fail(e instanceof Error ? e : new Error(String(e))));
  });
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

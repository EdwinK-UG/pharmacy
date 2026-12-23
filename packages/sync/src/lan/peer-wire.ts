/** ICE-lite transport only. No licence, ledger, cloud or link signing on counting phones. */
import { ChannelClosedError, Inbox, type MessageChannelLike } from './channel.js';
export interface LocalEndpoint {
  addrs: string[];
  ufrag: string;
  pwd: string;
  fingerprint: string;
}
const ADDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/;
const ICE_RE = /^[A-Za-z0-9+/]+$/;

export function validAddr(a: string): boolean {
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

export function validEndpoint(r: LocalEndpoint) {
  return (
    r.addrs.length >= 1 &&
    r.addrs.length <= 4 &&
    r.addrs.every(validAddr) &&
    ICE_RE.test(r.ufrag) &&
    r.ufrag.length >= 4 &&
    r.ufrag.length <= 64 &&
    ICE_RE.test(r.pwd) &&
    r.pwd.length >= 22 &&
    r.pwd.length <= 64 &&
    /^[A-Za-z0-9_-]{43}$/.test(r.fingerprint)
  );
}
function sdpFingerprint(b64u: string): string {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
  const raw = atob(b64);
  return Array.from(raw, (c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join(
    ':',
  );
}

/** The hub's side of the session, as the hub would describe it (ICE-lite, DTLS server). */
export function hubAnswerSdp(r: LocalEndpoint, addr: string): string {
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
export async function connectLocal(
  r: LocalEndpoint,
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
  r: LocalEndpoint,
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

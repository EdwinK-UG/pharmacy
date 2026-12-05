/**
 * Requests and answers over one message channel (ADR-027 §3): a WebRTC data channel between a till
 * and the hub, or an in-memory pair in tests. The till's cloud transport makes ordinary `Request`s;
 * `channelFetch` frames each one, the hub's `serveChannel` hands it to `LanHub.handle` and frames
 * the `Response` back. The hub also pushes a small "new head" notice, which wakes the till.
 *
 * A frame: `kind u8 | id u32 | last u8 | data`. Kinds: 1 request part, 2 answer part, 3 head notice
 * (data = the cursor, UTF-8). A message (request or answer) is
 * `u32 head length | head JSON | body`, cut into frames of at most `FRAME_DATA` bytes. The channel
 * is reliable and ordered, so the parts of one message arrive in order.
 *
 * Everything received is untrusted: sizes are capped, unknown kinds and ids are ignored, and a
 * malformed message gets an error answer (hub) or fails the one request (till).
 */

/** The smallest common shape of an `RTCDataChannel` (binary) and a test pipe. */
export interface MessageChannelLike {
  send(data: Uint8Array): void;
  /** Set by this module. */
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: (() => void) | null;
  close(): void;
  /** False once closed. */
  readonly open: boolean;
}

export const FRAME_DATA = 16 * 1024;
/** One request or answer, all parts together (the sync limits are 1 MB a batch, 4 MB a page). */
export const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
/** Requests one till may have unanswered at once (the hub refuses more). */
export const MAX_IN_FLIGHT = 8;

const KIND_REQUEST = 1;
const KIND_ANSWER = 2;
const KIND_HEAD = 3;

interface RequestHead {
  method: string;
  url: string;
  headers: Record<string, string>;
}
interface AnswerHead {
  status: number;
  headers: Record<string, string>;
}

function frames(kind: number, id: number, message: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at === 0 || at < message.length; at += FRAME_DATA) {
    const part = message.subarray(at, at + FRAME_DATA);
    const f = new Uint8Array(6 + part.length);
    const view = new DataView(f.buffer);
    view.setUint8(0, kind);
    view.setUint32(1, id);
    view.setUint8(5, at + FRAME_DATA >= message.length ? 1 : 0);
    f.set(part, 6);
    out.push(f);
  }
  return out;
}

function encodeMessage(head: unknown, body: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(head));
  const m = new Uint8Array(4 + h.length + body.length);
  new DataView(m.buffer).setUint32(0, h.length);
  m.set(h, 4);
  m.set(body, 4 + h.length);
  return m;
}

function decodeMessage(m: Uint8Array): { head: unknown; body: Uint8Array } | null {
  if (m.length < 4) return null;
  const len = new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(0);
  if (len > 64 * 1024 || 4 + len > m.length) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(m.subarray(4, 4 + len))) as unknown;
    return { head, body: m.subarray(4 + len) };
  } catch {
    return null;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Collects the parts of messages by id; refuses a message over the size cap. */
class Assembler {
  private readonly parts = new Map<number, { chunks: Uint8Array[]; size: number }>();
  /** `null`: still collecting; `'too_large'`: dropped. */
  add(id: number, last: boolean, data: Uint8Array): Uint8Array | null | 'too_large' {
    const p = this.parts.get(id) ?? { chunks: [], size: 0 };
    p.size += data.length;
    if (p.size > MAX_MESSAGE_BYTES) {
      this.parts.delete(id);
      return 'too_large';
    }
    p.chunks.push(data.slice());
    if (!last) {
      this.parts.set(id, p);
      return null;
    }
    this.parts.delete(id);
    return concat(p.chunks);
  }
  pending(): number {
    return this.parts.size;
  }
}

function parseFrame(
  f: Uint8Array,
): { kind: number; id: number; last: boolean; data: Uint8Array } | null {
  if (f.length < 6) return null;
  const view = new DataView(f.buffer, f.byteOffset, f.byteLength);
  return {
    kind: view.getUint8(0),
    id: view.getUint32(1),
    last: view.getUint8(5) === 1,
    data: f.subarray(6),
  };
}

function plainHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

export class ChannelClosedError extends Error {
  constructor() {
    super('The local network connection closed');
    this.name = 'ChannelClosedError';
  }
}

/**
 * The till's side: a `fetch` that sends each request over `channel` and waits for its answer.
 * A closed channel, a timeout or a malformed answer rejects (the transport reports "cannot be
 * reached", which the engine treats as offline). `onHead` gets the hub's new-head notices.
 */
export function channelFetch(
  channel: MessageChannelLike,
  opts: { timeoutMs?: number; onHead?: (cursor: string) => void } = {},
): (request: Request) => Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const waiting = new Map<number, { resolve: (r: Response) => void; reject: (e: Error) => void }>();
  const answers = new Assembler();
  let nextId = 1;
  const failAll = () => {
    for (const w of waiting.values()) w.reject(new ChannelClosedError());
    waiting.clear();
  };
  channel.onclose = failAll;
  channel.onmessage = (raw) => {
    const f = parseFrame(raw);
    if (!f) return;
    if (f.kind === KIND_HEAD) {
      if (f.data.length <= 64) opts.onHead?.(new TextDecoder().decode(f.data));
      return;
    }
    if (f.kind !== KIND_ANSWER) return;
    const w = waiting.get(f.id);
    if (!w) return;
    const whole = answers.add(f.id, f.last, f.data);
    if (whole === null) return;
    waiting.delete(f.id);
    if (whole === 'too_large') return w.reject(new Error('The answer was too large'));
    const m = decodeMessage(whole);
    const head = m?.head as Partial<AnswerHead> | undefined;
    if (!m || typeof head?.status !== 'number' || head.status < 200 || head.status > 599) {
      return w.reject(new Error('A malformed answer'));
    }
    w.resolve(
      new Response(m.body.length > 0 && head.status !== 204 ? m.body : null, {
        status: head.status,
        headers: head.headers ?? {},
      }),
    );
  };
  return async (request) => {
    if (!channel.open) throw new ChannelClosedError();
    const body = new Uint8Array(await request.arrayBuffer());
    const head: RequestHead = {
      method: request.method,
      url: request.url,
      headers: plainHeaders(request.headers),
    };
    const id = nextId++;
    if (nextId > 0xffff_fff0) nextId = 1;
    const answer = new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error('The local relay did not answer in time'));
      }, timeoutMs);
      waiting.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
    try {
      for (const f of frames(KIND_REQUEST, id, encodeMessage(head, body))) channel.send(f);
    } catch {
      waiting.get(id)?.reject(new ChannelClosedError());
    }
    return answer;
  };
}

/**
 * The hub's side: answers each request on `channel` with `handle` (`LanHub.handle`). Returns a
 * function that sends a new-head notice to this till.
 */
export function serveChannel(
  channel: MessageChannelLike,
  handle: (request: Request) => Promise<Response>,
): { notifyHead(cursor: string): void } {
  const requests = new Assembler();
  let inFlight = 0;
  const answer = (
    id: number,
    res: { status: number; headers: Record<string, string>; body: Uint8Array },
  ) => {
    if (!channel.open) return;
    const head: AnswerHead = { status: res.status, headers: res.headers };
    try {
      for (const f of frames(KIND_ANSWER, id, encodeMessage(head, res.body))) channel.send(f);
    } catch {
      // The till went away; nothing to do.
    }
  };
  const refuse = (id: number, status: number, code: string, message: string) =>
    answer(id, {
      status,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error: { code, message } })),
    });
  channel.onmessage = (raw) => {
    const f = parseFrame(raw);
    if (!f || f.kind !== KIND_REQUEST) return;
    if (requests.pending() > MAX_IN_FLIGHT && f.data.length > 0) {
      channel.close(); // a till flooding unfinished requests is cut off
      return;
    }
    const whole = requests.add(f.id, f.last, f.data);
    if (whole === null) return;
    if (whole === 'too_large') return refuse(f.id, 413, 'too_large', 'Too large');
    if (inFlight >= MAX_IN_FLIGHT) {
      return refuse(f.id, 429, 'rate_limited', 'Too many requests at once');
    }
    const m = decodeMessage(whole);
    const head = m?.head as Partial<RequestHead> | undefined;
    if (
      !m ||
      typeof head?.method !== 'string' ||
      typeof head.url !== 'string' ||
      !/^https:\/\/[^/]+\/v1\/sync\//.test(head.url) ||
      typeof head.headers !== 'object' ||
      head.headers === null
    ) {
      return refuse(f.id, 400, 'invalid_request', 'A malformed request');
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(head.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v;
    }
    let request: Request;
    try {
      request = new Request(head.url, {
        method: head.method,
        headers,
        ...(head.method !== 'GET' && head.method !== 'HEAD' ? { body: m.body } : {}),
      });
    } catch {
      return refuse(f.id, 400, 'invalid_request', 'A malformed request');
    }
    inFlight += 1;
    void handle(request)
      .then(async (res) => {
        answer(f.id, {
          status: res.status,
          headers: plainHeaders(res.headers),
          body: new Uint8Array(await res.arrayBuffer()),
        });
      })
      .catch(() => refuse(f.id, 500, 'server', 'The local relay failed'))
      .finally(() => {
        inFlight -= 1;
      });
  };
  return {
    notifyHead(cursor: string) {
      if (!channel.open) return;
      try {
        for (const f of frames(KIND_HEAD, 0, new TextEncoder().encode(cursor.slice(0, 64)))) {
          channel.send(f);
        }
      } catch {
        // gone
      }
    },
  };
}

/** Two connected in-memory channels (tests; the hub PC talking to its own hub). */
export function channelPair(): [MessageChannelLike, MessageChannelLike] {
  const make = (): MessageChannelLike & { peer: MessageChannelLike | null; isOpen: boolean } => {
    const ch = {
      peer: null as MessageChannelLike | null,
      isOpen: true,
      onmessage: null as ((d: Uint8Array) => void) | null,
      onclose: null as (() => void) | null,
      get open() {
        return ch.isOpen;
      },
      send(data: Uint8Array) {
        if (!ch.isOpen) throw new ChannelClosedError();
        const copy = data.slice();
        const peer = ch.peer;
        queueMicrotask(() => peer?.onmessage?.(copy));
      },
      close() {
        if (!ch.isOpen) return;
        ch.isOpen = false;
        const peer = ch.peer as (MessageChannelLike & { isOpen: boolean }) | null;
        ch.onclose?.();
        if (peer?.isOpen) {
          peer.isOpen = false;
          peer.onclose?.();
        }
      },
    };
    return ch;
  };
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

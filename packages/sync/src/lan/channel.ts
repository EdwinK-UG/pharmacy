/**
 * Requests and answers over one message channel (ADR-027 §3): a WebRTC data channel between a till
 * and the hub, or an in-memory pair in tests. The till's cloud transport makes ordinary `Request`s;
 * `channelFetch` frames each one, the hub's `serveChannel` hands it to `LanHub.handle` and frames
 * the `Response` back. The hub also pushes a small "new head" notice, which wakes the till.
 *
 * A frame: `kind u8 | id u32 | last u8 | data`. Kinds: 1 request part, 2 answer part, 3 head notice
 * (data = the cursor, UTF-8), 4 the channel's challenge (the hub sends it first; every request's
 * device proof on this channel binds it, ADR-027 §4). A message (request or answer) is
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
/** One request, all parts together (a batch is at most 1 MB; ADR-027 §3). */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** One answer: a pull page is at most 4 MB of batches, base64 in JSON. */
export const MAX_ANSWER_BYTES = 6 * 1024 * 1024;
/** @deprecated the larger of the two. */
export const MAX_MESSAGE_BYTES = MAX_ANSWER_BYTES;
/** Requests one till may have unanswered at once (the hub refuses more). */
export const MAX_IN_FLIGHT = 8;
/** Unfinished requests a channel may hold at once (a till sends each one whole, back to back). */
export const MAX_PARTIAL_REQUESTS = 2;

const KIND_REQUEST = 1;
const KIND_ANSWER = 2;
const KIND_HEAD = 3;
const KIND_CHALLENGE = 4;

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
  constructor(private readonly max: number) {}
  private readonly parts = new Map<number, { chunks: Uint8Array[]; size: number }>();
  /** Bytes held across every unfinished message. */
  held = 0;
  /** `null`: still collecting; `'too_large'`: dropped. */
  add(id: number, last: boolean, data: Uint8Array): Uint8Array | null | 'too_large' {
    const p = this.parts.get(id) ?? { chunks: [], size: 0 };
    p.size += data.length;
    if (p.size > this.max) {
      this.held -= p.size - data.length;
      this.parts.delete(id);
      return 'too_large';
    }
    this.held += data.length;
    p.chunks.push(data.slice());
    if (!last) {
      this.parts.set(id, p);
      return null;
    }
    this.parts.delete(id);
    this.held -= p.size;
    return concat(p.chunks);
  }
  pending(): number {
    return this.parts.size;
  }
  has(id: number): boolean {
    return this.parts.has(id);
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

/** The till's side of a channel: a `fetch`, and the channel's challenge once the hub sent it. */
export type ChannelClient = ((request: Request) => Promise<Response>) & {
  challenge: Promise<string>;
};

/**
 * The till's side: a `fetch` that sends each request over `channel` and waits for its answer.
 * A closed channel, a timeout or a malformed answer rejects (the transport reports "cannot be
 * reached", which the engine treats as offline). `onHead` gets the hub's new-head notices.
 */
export function channelFetch(
  channel: MessageChannelLike,
  opts: { timeoutMs?: number; onHead?: (cursor: string) => void } = {},
): ChannelClient {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let gotChallenge: (c: string) => void = () => undefined;
  let noChallenge: (e: Error) => void = () => undefined;
  const challenge = new Promise<string>((resolve, reject) => {
    gotChallenge = resolve;
    noChallenge = reject;
  });
  challenge.catch(() => undefined);
  const challengeTimer = setTimeout(
    () => noChallenge(new Error('The local relay did not start the session')),
    timeoutMs,
  );
  const waiting = new Map<number, { resolve: (r: Response) => void; reject: (e: Error) => void }>();
  const answers = new Assembler(MAX_ANSWER_BYTES);
  let nextId = 1;
  const failAll = () => {
    clearTimeout(challengeTimer);
    noChallenge(new ChannelClosedError());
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
    if (f.kind === KIND_CHALLENGE) {
      const c = new TextDecoder().decode(f.data);
      // The first one counts; a hub cannot change it later on the same channel.
      if (/^[0-9a-f]{32}$/.test(c)) {
        clearTimeout(challengeTimer);
        gotChallenge(c);
      }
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
  const fetchOver = async (request: Request): Promise<Response> => {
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
  return Object.assign(fetchOver, { challenge });
}

/**
 * The hub's side: sends the channel's `challenge` first, then answers each request on `channel`
 * with `handle` (`LanHub.handle`), telling it the challenge. Returns a function that sends a
 * new-head notice to this till.
 */
export function serveChannel(
  channel: MessageChannelLike,
  handle: (request: Request, ctx: { challenge: string }) => Promise<Response>,
  challenge: string,
): { notifyHead(cursor: string): void } {
  const requests = new Assembler(MAX_REQUEST_BYTES);
  try {
    for (const f of frames(KIND_CHALLENGE, 0, new TextEncoder().encode(challenge))) {
      channel.send(f);
    }
  } catch {
    // The till already left.
  }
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
    // Before anything is authenticated a channel holds at most two unfinished requests and 4 MB
    // across them (a till sends each request's frames back to back): more is cut off, so a peer
    // holding the code cannot fill the hub's memory with partial requests.
    const fresh = !requests.has(f.id);
    if (fresh && requests.pending() >= MAX_PARTIAL_REQUESTS) {
      channel.close();
      return;
    }
    if (requests.held + f.data.length > MAX_REQUEST_BYTES) {
      // Said first (an honest till sending one oversized request learns why), then cut off.
      refuse(f.id, 413, 'too_large', 'Too large');
      channel.close();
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
    void handle(request, { challenge })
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

/**
 * Holds messages that arrive before anyone listens (the hub's challenge comes first, possibly
 * before the till has attached its handler) and hands them over when `onmessage` is set.
 * Bounded: a peer that floods a channel nobody reads is not buffered without end.
 */
export class Inbox {
  private queue: Uint8Array[] = [];
  private bytes = 0;
  private handler: ((d: Uint8Array) => void) | null = null;
  get onmessage(): ((d: Uint8Array) => void) | null {
    return this.handler;
  }
  set onmessage(h: ((d: Uint8Array) => void) | null) {
    this.handler = h;
    if (!h) return;
    const waiting = this.queue;
    this.queue = [];
    this.bytes = 0;
    for (const d of waiting) h(d);
  }
  deliver(d: Uint8Array): void {
    if (this.handler) return this.handler(d);
    if (this.bytes + d.length > MAX_ANSWER_BYTES) return;
    this.queue.push(d);
    this.bytes += d.length;
  }
}

/** Two connected in-memory channels (tests; the hub PC talking to its own hub). */
export function channelPair(): [MessageChannelLike, MessageChannelLike] {
  type End = MessageChannelLike & { peer: End | null; isOpen: boolean; inbox: Inbox };
  const make = (): End => {
    const inbox = new Inbox();
    const ch: End = {
      peer: null,
      isOpen: true,
      inbox,
      get onmessage() {
        return inbox.onmessage;
      },
      set onmessage(h) {
        inbox.onmessage = h;
      },
      onclose: null,
      get open() {
        return ch.isOpen;
      },
      send(data: Uint8Array) {
        if (!ch.isOpen) throw new ChannelClosedError();
        const copy = data.slice();
        const peer = ch.peer;
        queueMicrotask(() => peer?.inbox.deliver(copy));
      },
      close() {
        if (!ch.isOpen) return;
        ch.isOpen = false;
        const peer = ch.peer;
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

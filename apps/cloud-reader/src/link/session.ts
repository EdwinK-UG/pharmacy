import {
  LINK_JOIN_HEADER,
  LINK_MAX_PENDING_ITEMS,
  TOKEN_RE,
  sha256Hex,
  type LinkPcItem,
} from '@dawa/cloud-reading';
import { LinkCore, type Fail, type LinkStorage } from './core.js';

/** The slice of a Durable Object's `ctx` this class uses (typed here: no Cloudflare types package). */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
export interface DurableObjectStateLike {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(keys: string | string[]): Promise<unknown>;
    list<T>(options: { prefix: string }): Promise<Map<string, T>>;
    deleteAll(): Promise<void>;
    setAlarm(scheduledTime: number): Promise<void>;
    getAlarm(): Promise<number | null>;
  };
  acceptWebSocket(ws: SocketLike): void;
  getWebSockets(): SocketLike[];
}

declare const WebSocketPair: new () => { 0: SocketLike; 1: SocketLike };

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};
const MAX_SOCKETS = 4;
/** A socket must authenticate within this long of opening, or it is closed. */
const AUTH_WINDOW_MS = 10_000;

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}
function failure(f: Fail): Response {
  return reply(f.status, { error: { code: f.code, message: f.message } });
}

interface Attachment {
  authed: boolean;
  openedAt: number;
}

/**
 * The phone link relay (ADR-023): one instance per session. The Worker authenticates the PC's
 * licence when a session is created and forwards the rest; from then on a session is controlled
 * by two secrets only the PC (and each phone) know. Items are encrypted, so nothing here is
 * readable. The PC listens on a WebSocket (hibernating: no cost while idle) or polls `GET /items`.
 */
export class LinkSession {
  private readonly core: LinkCore;
  constructor(
    private readonly ctx: DurableObjectStateLike,
    _env?: unknown,
    private readonly now: () => number = Date.now,
  ) {
    const s = ctx.storage;
    const store: LinkStorage = {
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      delete: async (k) => {
        await s.delete(k);
      },
      list: (prefix) => s.list({ prefix }),
      deleteAll: () => s.deleteAll(),
      setAlarm: (t) => s.setAlarm(t),
      getAlarm: () => s.getAlarm(),
    };
    this.core = new LinkCore(store);
  }

  private async tokenHash(request: Request): Promise<string> {
    const token = request.headers.get('x-dawa-link-token') ?? '';
    return TOKEN_RE.test(token) ? sha256Hex(token) : '';
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.split('/').pop() ?? '';
    const now = this.now();
    try {
      if (request.method === 'POST' && op === 'create') {
        const body = (await request.json()) as {
          pcTokenHash?: unknown;
          joinHash?: unknown;
          hello?: unknown;
        };
        const r = await this.core.create(
          {
            pcHash: typeof body.pcTokenHash === 'string' ? body.pcTokenHash : '',
            joinHash: typeof body.joinHash === 'string' ? body.joinHash : '',
            hello: typeof body.hello === 'string' ? body.hello : null,
          },
          now,
        );
        return r.ok ? reply(200, { expiresAt: r.expiresAt }) : failure(r);
      }
      if (request.method === 'POST' && op === 'join') {
        const r = await this.core.join(
          await this.tokenHash(request),
          request.headers.get(LINK_JOIN_HEADER) ?? '',
          now,
        );
        if (!r.ok) return failure(r);
        this.tellPc({ op: 'phones', phones: r.phones });
        return reply(200, { phone: r.phone, expiresAt: r.expiresAt });
      }
      if (request.method === 'POST' && op === 'items') {
        // Who is asking is settled before the body is read.
        const hash = await this.tokenHash(request);
        const who = await this.core.isPhoneToken(hash, now);
        if (!who.ok) return failure(who);
        const id = request.headers.get('x-dawa-item') ?? '';
        const declared = Number(request.headers.get('content-length') ?? '0');
        if (declared > 8 * 1024 * 1024 + 1024) {
          return reply(413, { error: { code: 'too_large', message: 'The item is too large' } });
        }
        const body = new Uint8Array(await request.arrayBuffer());
        const r = await this.core.putItem(hash, id, body, now);
        if (!r.ok) return failure(r);
        if (r.duplicate) return reply(200, { seq: r.seq });
        this.tellPc({ op: 'item', ...r.item });
        return reply(200, { seq: r.item.seq });
      }
      if (request.method === 'GET' && op === 'status') {
        const r = await this.core.phoneStatus(await this.tokenHash(request), now);
        return r.ok ? reply(200, r.status) : failure(r);
      }
      if (request.method === 'GET' && op === 'items') {
        const after = Number(new URL(request.url).searchParams.get('after') ?? '0');
        const r = await this.core.pending(
          await this.tokenHash(request),
          Number.isInteger(after) && after >= 0 ? after : 0,
          4,
          now,
        );
        return r.ok
          ? reply(200, { items: r.items, expiresAt: r.expiresAt, phones: r.phones })
          : failure(r);
      }
      if (request.method === 'POST' && op === 'ack') {
        const hash = await this.tokenHash(request);
        const who = await this.core.isPcToken(hash, now);
        if (!who.ok) return failure(who);
        const body = (await request.json()) as { ids?: unknown };
        const ids = Array.isArray(body.ids)
          ? body.ids
              .filter((x): x is string => typeof x === 'string')
              .slice(0, LINK_MAX_PENDING_ITEMS)
          : [];
        const r = await this.core.ack(hash, ids, now);
        return r.ok ? reply(200, { removed: r.removed }) : failure(r);
      }
      if (request.method === 'POST' && op === 'disconnect') {
        const r = await this.core.disconnect(await this.tokenHash(request), now);
        if (!r.ok) return failure(r);
        this.tellPc({ op: 'gone' }, true);
        return reply(200, { ok: true });
      }
      if (request.method === 'GET' && op === 'ws') return this.upgrade(request);
    } catch {
      return reply(500, { error: { code: 'server', message: 'The link failed' } });
    }
    return reply(400, { error: { code: 'invalid_request', message: 'Unknown address' } });
  }

  /**
   * Room for one more socket? Sockets that never authenticated (or took too long) go first, so
   * someone who only knows the session id cannot push the PC's own socket out.
   */
  admitSocket(now: number): boolean {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a?.authed && (a === null || now - a.openedAt > AUTH_WINDOW_MS)) {
        try {
          ws.close(1008, 'not authenticated in time');
        } catch {
          // Already closed.
        }
      }
    }
    const open = this.ctx.getWebSockets();
    if (open.length < MAX_SOCKETS) return true;
    const stale = open.find((ws) => !(ws.deserializeAttachment() as Attachment | null)?.authed);
    if (!stale) return false;
    try {
      stale.close(1008, 'replaced');
    } catch {
      // Already closed.
    }
    return true;
  }

  private upgrade(request: Request): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return reply(426, { error: { code: 'invalid_request', message: 'Expected a WebSocket' } });
    }
    const now = this.now();
    if (!this.admitSocket(now)) {
      return reply(429, { error: { code: 'rate_limited', message: 'Too many connections' } });
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, openedAt: now } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  /** Sends to every authenticated PC socket (all of them when `everyone`: also to close them). */
  private tellPc(message: Record<string, unknown>, close = false): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a?.authed) continue;
      try {
        ws.send(text);
        if (close) ws.close(1000, 'disconnected');
      } catch {
        // A socket that cannot be written to is dropped by the runtime.
      }
    }
  }

  /** Hibernation handler: the PC's first message authenticates it; later ones acknowledge items. */
  async webSocketMessage(ws: SocketLike, message: string | ArrayBuffer): Promise<void> {
    const now = this.now();
    let msg: { op?: unknown; token?: unknown; after?: unknown; ids?: unknown };
    try {
      msg = JSON.parse(typeof message === 'string' ? message : '') as typeof msg;
    } catch {
      ws.close(1003, 'bad message');
      return;
    }
    const a = ws.deserializeAttachment() as Attachment | null;
    if (msg.op === 'auth') {
      const token = typeof msg.token === 'string' && TOKEN_RE.test(msg.token) ? msg.token : '';
      const hash = token ? await sha256Hex(token) : '';
      const after = typeof msg.after === 'number' && msg.after >= 0 ? Math.floor(msg.after) : 0;
      const r = await this.core.pending(hash, after, LINK_MAX_PENDING_ITEMS, now);
      if (!r.ok) {
        ws.send(JSON.stringify({ op: 'error', code: r.code, message: r.message }));
        ws.close(1008, r.code);
        return;
      }
      ws.serializeAttachment({ authed: true, openedAt: a?.openedAt ?? now } satisfies Attachment);
      try {
        ws.send(JSON.stringify({ op: 'ready', expiresAt: r.expiresAt, phones: r.phones }));
        for (const item of r.items) {
          ws.send(JSON.stringify({ op: 'item', ...item } satisfies LinkPcItem & { op: string }));
        }
      } catch {
        // A socket that cannot be written to is dropped by the runtime; the items stay queued.
      }
      return;
    }
    if (!a?.authed) {
      ws.close(1008, 'not authenticated');
      return;
    }
    if (msg.op === 'ack' && Array.isArray(msg.ids)) {
      const ids = msg.ids.filter((x): x is string => typeof x === 'string');
      // The socket proved the token at auth; acknowledging needs the same check, so ask the core.
      const r = await this.core.ackAuthed(ids, now);
      ws.send(JSON.stringify({ op: 'acked', removed: r }));
    }
  }

  webSocketClose(ws: SocketLike): void {
    try {
      ws.close(1000, 'bye');
    } catch {
      // Already closed.
    }
  }

  /** Alarm: expire old items and, at the end, the whole session. */
  async alarm(): Promise<void> {
    const next = await this.core.purge(this.now());
    if (next === null) {
      this.tellPc({ op: 'gone' }, true);
    } else {
      await this.ctx.storage.setAlarm(next);
    }
  }
}

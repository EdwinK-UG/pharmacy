import {
  CLOUD_SYNC_FEATURE,
  CURSOR_RE,
  LICENCE_ID_RE,
  SYNC_DEVICE_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  SYNC_LICENCE_PURPOSE,
  SYNC_PROOF_PURPOSE,
  fromB64u,
  sha256Hex,
  syncRequestBinding,
  type SyncErrorCode,
} from '@dawa/sync';
import { verifyDeviceProof, verifyLicence } from '@dawa/licensing';
import { authenticate } from '../entitlement.js';
import { readSettings, type Env } from '../env.js';
import { kvUsageStore } from '../usage.js';
import { TenantSyncCore, type Fail, type SyncQuotas, type SyncStorage } from './core.js';

/** Set by the Worker on the way in (a Durable Object is reachable only through the Worker). */
export const TENANT_HEADER = 'x-dawa-sync-tenant';

/** The slice of a Durable Object's `ctx` this class uses (typed here: no Cloudflare types package). */
export interface SyncSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
export interface SyncDurableObjectState {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(keys: string | string[]): Promise<unknown>;
    list<T>(options: { prefix: string; start?: string; limit?: number }): Promise<Map<string, T>>;
    setAlarm(scheduledTime: number): Promise<void>;
    getAlarm(): Promise<number | null>;
  };
  acceptWebSocket(ws: SyncSocketLike): void;
  getWebSockets(): SyncSocketLike[];
}

declare const WebSocketPair: new () => { 0: SyncSocketLike; 1: SyncSocketLike };

const MAX_SOCKETS = 32;

function int(v: string | undefined, fallback: number): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Quotas sized for Cloudflare's free plan (5 GB of Durable Object storage per account, 100,000
 * rows written a day): a few dozen pharmacies fit. Raised per deployment in wrangler.toml.
 */
export function readQuotas(env: Env): SyncQuotas {
  return {
    tenantMaxBytes: int(env.SYNC_TENANT_MAX_MB, 256) * 1024 * 1024,
    dailyUploadBytes: int(env.SYNC_DAILY_UPLOAD_MB, 64) * 1024 * 1024,
    perDeviceMinute: int(env.SYNC_RATE_PER_DEVICE_MINUTE, 60),
    perTenantMinute: int(env.SYNC_RATE_PER_TENANT_MINUTE, 240),
  };
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const failure = (f: Pick<Fail, 'status' | 'code' | 'message' | 'high'>): Response =>
  reply(f.status, {
    error: { code: f.code, message: f.message, ...(f.high !== undefined ? { high: f.high } : {}) },
  });
const refuse = (status: number, code: SyncErrorCode, message: string): Response =>
  failure({ status, code, message });

/** Reads a body, giving up (null) as soon as it passes `limit`: nothing larger is buffered. */
export async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function decodeLicence(header: string | null): string | null {
  if (!header || header.length > SYNC_LIMITS.maxLicenceHeaderBytes) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(fromB64u(header));
  } catch {
    return null;
  }
}

interface Attachment {
  d: string;
}

/**
 * One pharmacy's cloud sync (ADR-025): one SQLite-backed Durable Object per licence id. Every
 * request is authenticated HERE, not only in the Worker, so the single-use nonce and the licence
 * revision mark are checked against this object's strongly consistent storage. Then the body is
 * read (never more than the limit) and must be exactly what the device proof was bound to.
 */
export class TenantSync {
  private core: TenantSyncCore | null = null;
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly ctx: SyncDurableObjectState,
    private readonly env: Env = {},
    private readonly now: () => number = Date.now,
    private readonly timer: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
    /** The 101 answer (Node's `Response` cannot make one, so tests replace it). */
    private readonly switching: (client: SyncSocketLike) => Response = (client) =>
      new Response(null, { status: 101, webSocket: client } as ResponseInit),
  ) {}

  private store(): SyncStorage {
    const s = this.ctx.storage;
    return {
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      delete: async (k) => {
        await s.delete(k);
      },
      list: (o) => s.list(o),
      setAlarm: (t) => s.setAlarm(t),
      getAlarm: () => s.getAlarm(),
    };
  }

  private coreFor(tenant: string): TenantSyncCore {
    this.core ??= new TenantSyncCore(this.store(), tenant, readQuotas(this.env));
    return this.core;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const tenant = request.headers.get(TENANT_HEADER) ?? '';
    if (!LICENCE_ID_RE.test(tenant)) return refuse(400, 'invalid_request', 'No tenant');
    const core = this.coreFor(tenant);
    if (core.tenant !== tenant) return refuse(403, 'wrong_tenant', 'Wrong tenant');
    const op = url.pathname.slice(SYNC_PATHS.prefix.length);
    try {
      if (op === 'ws' && request.method === 'GET') return await this.upgrade(request, url, core);
      if (op === 'licence' && request.method === 'POST') return await this.licence(request, core);
      return await this.authed(request, url, op, core);
    } catch {
      return refuse(500, 'server', 'Sync failed. It will try again.');
    }
  }

  private async authed(
    request: Request,
    url: URL,
    op: string,
    core: TenantSyncCore,
  ): Promise<Response> {
    const isBlob = op.startsWith('blob/');
    const writes = op === 'push' || (isBlob && request.method === 'PUT');
    const proof = request.headers.get(SYNC_DEVICE_HEADER);
    // The proof says what it is bound to; the body is read only after the proof checks out, and
    // must then hash to exactly that.
    const claimed = proof?.split('.').at(-2) ?? '';
    const settings = readSettings(this.env);
    const usage = core.usageStore(
      this.now,
      this.env.USAGE ? kvUsageStore(this.env.USAGE) : null,
      () => this.closeSockets(1008, 'licence changed'),
    );
    const now = this.now();
    const who = await authenticate({
      licenceJson: decodeLicence(request.headers.get(SYNC_LICENCE_HEADER)),
      deviceProof: proof,
      purpose: SYNC_PROOF_PURPOSE,
      bind: /^[0-9a-f]{64}$/.test(claimed) ? claimed : '-',
      nowMs: now,
      settings,
      usage,
      allowReadOnly: !writes,
      mismatchMessage: 'The device signature does not match this request',
    });
    if (!who.ok) return refuse(401, 'licence_invalid', who.message);
    if (who.licence.licenceId !== core.tenant) {
      return refuse(403, 'wrong_tenant', 'This licence is for another pharmacy');
    }
    const licenceText = decodeLicence(request.headers.get(SYNC_LICENCE_HEADER));
    if (licenceText) await core.rememberLicence(licenceText, who.licence.revision);
    if (!who.viaTestKey && !who.licence.features.includes(CLOUD_SYNC_FEATURE)) {
      return refuse(402, 'not_entitled', 'Cloud sync is not part of this licence');
    }
    const device = who.deviceId;
    if (!core.hit(device, now))
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');

    const limit =
      op === 'push' ? SYNC_LIMITS.maxBatchBytes : isBlob && writes ? SYNC_LIMITS.maxBlobBytes : 0;
    const body = await readLimited(request, limit);
    if (body === null) return refuse(413, 'too_large', 'The request is too large');
    const bind = await syncRequestBinding(request.method, url.pathname + url.search, body);
    if (bind !== claimed) {
      return refuse(401, 'licence_invalid', 'The device signature does not match this request');
    }

    if (op === 'push' && request.method === 'POST') {
      const r = await core.push(device, body, now);
      if (!r.ok) return failure(r);
      if (!r.duplicate) this.announce(r.cursor, device);
      return reply(200, { cursor: r.cursor, duplicate: r.duplicate, high: r.high });
    }
    if (op === 'pull' && request.method === 'GET') {
      const after = url.searchParams.get('after') ?? '0';
      const limit = url.searchParams.get('limit');
      const own = url.searchParams.get('own');
      if (
        !CURSOR_RE.test(after) ||
        (limit !== null && !/^[1-9]\d{0,4}$/.test(limit)) ||
        (own !== null && !/^\d{1,15}$/.test(own))
      ) {
        return refuse(400, 'invalid_request', 'Bad cursor');
      }
      return reply(
        200,
        await core.pull(device, Number(after), now, {
          ...(limit !== null ? { limit: Math.min(Number(limit), SYNC_LIMITS.maxPullOps) } : {}),
          ...(own !== null ? { ownAfter: Number(own) } : {}),
        }),
      );
    }
    if (op === 'heads' && request.method === 'GET') return reply(200, await core.heads(now));
    if (op === 'ticket' && request.method === 'POST') {
      return reply(200, { ticket: await core.createTicket(device, now) });
    }
    if (op === 'wait' && request.method === 'GET') {
      const after = url.searchParams.get('after') ?? '0';
      if (!CURSOR_RE.test(after)) return refuse(400, 'invalid_request', 'Bad cursor');
      return reply(200, { head: String(await this.waitPast(core, Number(after))) });
    }
    if (isBlob) {
      const key = op.slice('blob/'.length);
      if (request.method === 'PUT') {
        const r = await core.putBlob(device, key, body, now);
        return r.ok ? reply(200, { size: r.size }) : failure(r);
      }
      if (request.method === 'GET') {
        const data = await core.getBlob(key);
        if (!data) return refuse(404, 'not_found', 'No such file');
        return new Response(data as Uint8Array<ArrayBuffer>, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
        });
      }
    }
    return refuse(400, 'invalid_request', 'Unknown address');
  }

  /**
   * A device the vendor has just added (a phone joining, SY3) has no licence file that lists it, so
   * it cannot authenticate the normal way. It proves it holds its device key, over the exact body;
   * the answer is the newest licence revision this pharmacy has used, and only if that revision
   * lists the device with the key that signed. Anything else is the same 404, so the endpoint says
   * nothing about which devices or pharmacies exist. The licence is not secret; this only keeps it
   * to devices the vendor really added.
   */
  private async licence(request: Request, core: TenantSyncCore): Promise<Response> {
    const notFound = () => refuse(404, 'not_found', 'No licence for this device yet');
    const now = this.now();
    const body = await readLimited(request, 1024);
    if (!body) return refuse(413, 'too_large', 'The request is too large');
    let req: { licenceId?: unknown; deviceId?: unknown; nonce?: unknown; at?: unknown };
    try {
      req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as typeof req;
    } catch {
      return refuse(400, 'invalid_request', 'The request could not be read');
    }
    if (
      req.licenceId !== core.tenant ||
      typeof req.deviceId !== 'string' ||
      typeof req.nonce !== 'string' ||
      !/^[0-9a-f]{16,64}$/.test(req.nonce) ||
      typeof req.at !== 'number'
    ) {
      return refuse(400, 'invalid_request', 'The request is not valid');
    }
    if (!core.hit(`licence:${req.deviceId}`, now)) {
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    const json = await core.newestLicence();
    if (!json) return notFound();
    const settings = readSettings(this.env);
    const v = verifyLicence(json, settings.licenceKeys, {
      allowTestLicence: settings.allowTestLicence,
    });
    if (!v.ok) return notFound();
    const proof = verifyDeviceProof(
      request.headers.get(SYNC_DEVICE_HEADER) ?? '',
      v.licence,
      SYNC_LICENCE_PURPOSE,
      now,
      await sha256Hex(body),
    );
    if (!proof.ok || proof.deviceId !== req.deviceId) return notFound();
    const usage = core.usageStore(this.now, null, () => undefined);
    if ((await usage.incr(`nonce:${core.tenant}:${proof.nonce}`, 600)) > 1) return notFound();
    return reply(200, { licence: json });
  }

  /** Long-poll: answers as soon as the cursor passes `after`, or after the wait. */
  private async waitPast(core: TenantSyncCore, after: number): Promise<number> {
    const head = await core.head(this.now());
    if (head > after) return head;
    let wake: () => void = () => undefined;
    const woke = new Promise<void>((r) => {
      wake = r;
    });
    this.waiters.add(wake);
    try {
      await Promise.race([woke, this.timer(SYNC_LIMITS.waitMs)]);
    } finally {
      this.waiters.delete(wake);
    }
    return core.head(this.now());
  }

  /** Tells every other device's socket, and every long-poll, that there is something new. */
  private announce(cursor: string, from: string): void {
    for (const w of this.waiters) w();
    const text = JSON.stringify({ op: 'new', cursor });
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a || a.d === from) continue;
      try {
        ws.send(text);
      } catch {
        // A socket that cannot be written to is dropped by the runtime.
      }
    }
  }

  private closeSockets(code: number, reason: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed.
      }
    }
  }

  /** A WebSocket signs in with a single-use ticket from an authenticated `POST /ticket`. */
  private async upgrade(request: Request, url: URL, core: TenantSyncCore): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return refuse(400, 'invalid_request', 'Expected a WebSocket');
    }
    const now = this.now();
    const device = await core.useTicket(url.searchParams.get('ticket') ?? '', now);
    if (!device) return refuse(401, 'licence_invalid', 'The ticket is not valid');
    const open = this.ctx.getWebSockets();
    if (open.length >= MAX_SOCKETS) {
      try {
        open[0]?.close(1013, 'replaced');
      } catch {
        // Already closed.
      }
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ d: device } satisfies Attachment);
    server.send(JSON.stringify({ op: 'ready', cursor: String(await core.head(now)) }));
    return this.switching(pair[0]);
  }

  /** Hibernation handlers: the server only talks; anything a client says is ignored. */
  webSocketMessage(): void {
    // Nothing to do: notifications flow one way.
  }

  webSocketClose(ws: SyncSocketLike): void {
    try {
      ws.close(1000, 'bye');
    } catch {
      // Already closed.
    }
  }

  async alarm(): Promise<void> {
    // Only counters and tickets expire, and purging them does not need to know the tenant.
    const core = this.core ?? new TenantSyncCore(this.store(), '', readQuotas(this.env));
    const next = await core.purge(this.now());
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }
}

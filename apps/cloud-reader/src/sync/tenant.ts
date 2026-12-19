import {
  CLOUD_SYNC_FEATURE,
  CURSOR_RE,
  DEVICE_ID_RE,
  KID_RE,
  MAX_REKEY_BYTES,
  verifyRekey,
  LICENCE_ID_RE,
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  PHARMACY_RESET_MAX_BYTES,
  SYNC_LICENCE_PURPOSE,
  SYNC_PROOF_PURPOSE,
  PULL_BINARY_TYPE,
  encodePullBody,
  fromB64u,
  sha256Hex,
  syncRequestBinding,
  toB64u,
  type SyncErrorCode,
} from '@dawa/sync';
import {
  REMOVAL_NOTICE_SKEW_MS,
  REMOVAL_QUEUE_MS,
  TEST_KEY_ID,
  verifyDeviceProof,
  mayRemoveDevice,
  verifyRemovalAsk,
  verifyRemovalNotice,
  verifyPharmacyReset,
  verifyRemovalRequest,
  type Licence,
} from '@dawa/licensing';
import { authenticate } from '../entitlement.js';
import { readSettings, type Env } from '../env.js';
import { kvUsageStore } from '../usage.js';
import {
  COMMIT_BODY_BYTES,
  MAX_ERASED_RANGES,
  TICKET_TTL_MS,
  TenantSyncCore,
  type Fail,
  type SyncQuotas,
  type SyncStorage,
} from './core.js';
import { signTicket, ticketSecret, verifyTicket } from './ticket.js';
import { verifyLicenceOnce } from '../licence-check.js';

/** Set by the Worker on the way in (a Durable Object is reachable only through the Worker). */
export const TENANT_HEADER = 'x-dawa-sync-tenant';
/** The object name the Worker routed to (also set by the Worker). */
export const ROUTE_HEADER = 'x-dawa-sync-route';
/**
 * Set by the Worker only after it checked a vendor-signed request (and stripped from everything
 * else it forwards): the vendor's queue of removals (`vendor/removals`).
 */
export const VENDOR_FORWARD_HEADER = 'x-dawa-sync-vendor';
/** KV key of a pharmacy in the vendor's queue index (the object holds the entries themselves). */
export const QUEUE_KV_PREFIX = 'rmq:';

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
    list<T>(options: {
      prefix: string;
      start?: string;
      end?: string;
      reverse?: boolean;
      limit?: number;
    }): Promise<Map<string, T>>;
    setAlarm(scheduledTime: number): Promise<void>;
    getAlarm(): Promise<number | null>;
    transaction<T>(closure: (txn: SyncDurableObjectState['storage']) => Promise<T>): Promise<T>;
  };
  acceptWebSocket(ws: SyncSocketLike): void;
  getWebSockets(): SyncSocketLike[];
}

declare const WebSocketPair: new () => { 0: SyncSocketLike; 1: SyncSocketLike };

const MAX_SOCKETS = 32;
/** A device needs one live socket (two while it reconnects): a new one replaces its own oldest. */
const MAX_SOCKETS_PER_DEVICE = 2;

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
    dailyUploadBytes: int(env.SYNC_DAILY_UPLOAD_MB, 128) * 1024 * 1024,
    perDeviceMinute: int(env.SYNC_RATE_PER_DEVICE_MINUTE, 60),
    perTenantMinute: int(env.SYNC_RATE_PER_TENANT_MINUTE, 240),
  };
}

/**
 * The same signed licence: equal signatures (each covers the canonical body, so formatting of the
 * file does not matter). Unreadable text is never the same.
 */
function sameLicence(a: string, b: string | null): boolean {
  if (b === null) return false;
  try {
    const sa = (JSON.parse(a) as { sig?: unknown }).sig;
    const sb = (JSON.parse(b) as { sig?: unknown }).sig;
    return typeof sa === 'string' && sa.length > 0 && sa === sb;
  } catch {
    return false;
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const failure = (
  f: Pick<Fail, 'status' | 'code' | 'message' | 'high' | 'highHash' | 'head' | 'notice'>,
): Response =>
  reply(f.status, {
    error: {
      code: f.code,
      message: f.message,
      ...(f.high !== undefined ? { high: f.high } : {}),
      ...(f.highHash !== undefined ? { highHash: f.highHash } : {}),
      ...(f.head !== undefined ? { head: f.head } : {}),
      ...(f.notice !== undefined ? { notice: f.notice } : {}),
    },
  });
/** Plain words for a refused removal notice. */
function removalRefusal(reason: string): string {
  switch (reason) {
    case 'signer_is_newer':
      return 'A device can remove only devices added after it. Ask DawaTill to remove an older one.';
    case 'self_not_retired':
    case 'retired_by_other':
      return 'Use Retire this device on the device itself';
    case 'target_not_listed':
      return 'That device is not on this licence';
    case 'no_request':
      return 'This removal does not carry the signed request its 24-hour wait began with. Ask to remove the device again.';
    case 'superseded':
      return "That removal is dated before the device was added back. If it was not added back, check this device's date and time.";
    default:
      return `The removal is not valid (${reason})`;
  }
}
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

function jsonOf(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
  } catch {
    return null;
  }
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

/** The Durable Object name for a tenant (test-licence tenants are split by sync key id). */
export function routeName(licenceId: string, testKid: string | null): string {
  return testKid === null ? `tenant:${licenceId}` : `tenant:${licenceId}:${testKid}`;
}

function wrapStorage(s: SyncDurableObjectState['storage']): SyncStorage {
  return {
    get: (k) => s.get(k),
    put: (k, v) => s.put(k, v),
    delete: async (k) => {
      await s.delete(k);
    },
    list: (o) => s.list(o),
    setAlarm: (t) => s.setAlarm(t),
    getAlarm: () => s.getAlarm(),
    transaction: (fn) => s.transaction((txn) => fn(wrapStorage(txn))),
  };
}

/**
 * One pharmacy's cloud sync (ADR-026): one SQLite-backed Durable Object per licence id. Every
 * request is authenticated HERE, not only in the Worker, so the single-use nonce and the licence
 * revision mark are checked against this object's strongly consistent storage. Then the body is
 * read (never more than the limit) and must be exactly what the device proof was bound to.
 */
export class TenantSync {
  private core: TenantSyncCore | null = null;

  constructor(
    private readonly ctx: SyncDurableObjectState,
    private readonly env: Env = {},
    private readonly now: () => number = Date.now,
    /** The 101 answer (Node's `Response` cannot make one, so tests replace it). */
    private readonly switching: (client: SyncSocketLike) => Response = (client) =>
      new Response(null, { status: 101, webSocket: client } as ResponseInit),
  ) {}

  private coreFor(tenant: string): TenantSyncCore {
    this.core ??= new TenantSyncCore(wrapStorage(this.ctx.storage), tenant, readQuotas(this.env));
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
      if (op === 'pairing/check' && request.method === 'POST') {
        return await this.pairingCheck(request, core);
      }
      if (op === 'revision' && request.method === 'POST') return await this.revision(request, core);
      if (
        op === 'vendor/removals' &&
        request.method === 'GET' &&
        request.headers.get(VENDOR_FORWARD_HEADER) === 'checked'
      ) {
        return await this.vendorRemovals(request, core);
      }
      return await this.authed(request, url, op, core);
    } catch {
      return refuse(500, 'server', 'Sync failed. It will try again.');
    }
  }

  private usage(core: TenantSyncCore) {
    return core.usageStore(this.now, this.env.USAGE ? kvUsageStore(this.env.USAGE) : null, () =>
      this.closeSockets(1008, 'licence changed'),
    );
  }

  private async authed(
    request: Request,
    url: URL,
    op: string,
    core: TenantSyncCore,
  ): Promise<Response> {
    const isBlob = op.startsWith('blob/');
    // Registering a pairing token adds a device's way in: a write, like a push.
    const writes =
      op === 'push' ||
      op === 'pairing' ||
      (isBlob && request.method === 'PUT') ||
      op.startsWith('compact/') ||
      op === 'wipe' ||
      op === 'reset' ||
      op === 'removal' ||
      op === 'removal/ask' ||
      op === 'removal/request' ||
      op === 'removal/cancel';
    const proof = request.headers.get(SYNC_DEVICE_HEADER);
    // The proof says what it is bound to; the body is read only after the proof checks out, and
    // must then hash to exactly that.
    const claimed = proof?.split('.').at(-2) ?? '';
    const settings = readSettings(this.env);
    const now = this.now();
    const licenceText = decodeLicence(request.headers.get(SYNC_LICENCE_HEADER));
    const who = await authenticate({
      licenceJson: licenceText,
      deviceProof: proof,
      purpose: SYNC_PROOF_PURPOSE,
      bind: /^[0-9a-f]{64}$/.test(claimed) ? claimed : '-',
      nowMs: now,
      settings,
      usage: this.usage(core),
      // An own overlap check still needs a licence that can push.
      allowReadOnly: !writes && (op !== 'held' || url.searchParams.has('device')),
      mismatchMessage: 'The device signature does not match this request',
    });
    if (!who.ok) {
      const stale = who.staleDevice;
      if (
        stale?.licenceId === core.tenant &&
        request.method === 'GET' &&
        claimed ===
          (await syncRequestBinding(request.method, url.pathname + url.search, new Uint8Array()))
      ) {
        if (!core.hit(stale.deviceId, now))
          return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');
        const text = await core.removalNoticeOf(stale.deviceId, stale.pubKey);
        const notice = text ? (JSON.parse(text) as { reason?: unknown }) : null;
        if (notice?.reason === 'pharmacy_started_over') {
          return failure({
            status: 423,
            code: 'device_removed',
            message: 'The owner started the pharmacy over.',
            notice,
          });
        }
      }
      return refuse(401, 'licence_invalid', who.message);
    }
    if (who.licence.licenceId !== core.tenant) {
      return refuse(403, 'wrong_tenant', 'This licence is for another pharmacy');
    }
    if (licenceText && (await core.rememberLicence(licenceText, who.licence.revision))) {
      // A newer revision a till installed: a device it adds back is no longer removed, and the
      // seats it frees leave the vendor's queue.
      await core.dropSupersededRemovals(who.licence);
      await this.dequeueIfFreed(core, request, now);
    }
    if (!who.viaTestKey && !who.licence.features.includes(CLOUD_SYNC_FEATURE)) {
      return refuse(402, 'not_entitled', 'Cloud sync is not part of this licence');
    }
    const device = who.deviceId;
    // Being removed from the licence: the vendor's tool is settling its bound (`revision`).
    if (await core.isFrozen(device, now)) {
      return refuse(
        423,
        'device_paused',
        'This device is paused while the vendor updates the licence',
      );
    }
    // Removed by the owner in the app (a signed notice, ADR-026): refused for good, so its bound
    // stays put. Only that key: the vendor may add the device back with a new one.
    const pubKey = who.licence.devices.find((d) => d.deviceId === device)?.pubKey;
    const removedBy = await core.removalNoticeOf(device, pubKey);
    if (removedBy !== null) {
      // With the signed notice: the till locks only once it has verified it for its own key.
      return failure({
        status: 423,
        code: 'device_removed',
        message: 'This device was removed from the pharmacy. It can no longer sync.',
        notice: JSON.parse(removedBy) as unknown,
      });
    }
    if (!core.hit(device, now))
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');

    const limit =
      op === 'reset'
        ? PHARMACY_RESET_MAX_BYTES
        : op === 'push' || op === 'compact/part'
          ? SYNC_LIMITS.maxBatchBytes
          : isBlob && writes
            ? SYNC_LIMITS.maxBlobBytes
            : op === 'pairing' || op === 'pairing/status' || op === 'compact/begin' || op === 'wipe'
              ? 256
              : // A notice, an ask or a request may carry the signed request a 24-hour wait began with.
                op === 'removal' || op === 'removal/ask' || op === 'removal/request'
                ? 2048
                : op === 'removal/status' || op === 'removal/cancel'
                  ? 512
                  : op === 'compact/commit'
                    ? COMMIT_BODY_BYTES
                    : 0;
    const body = await readLimited(request, limit);
    if (body === null) return refuse(413, 'too_large', 'The request is too large');
    const bind = await syncRequestBinding(request.method, url.pathname + url.search, body);
    if (bind !== claimed) {
      return refuse(401, 'licence_invalid', 'The device signature does not match this request');
    }
    // A call after the pull that carried a request to remove this device: it got that reply.
    // Counted only once the request is fully proven (its body matches what the proof signed).
    if (op !== 'reset') await core.confirmRequestSeen(device, pubKey, now);

    if (op === 'push' && request.method === 'POST') {
      const r = await core.push(device, body, now, pubKey);
      if (!r.ok) return failure(r);
      if (!r.duplicate) this.announce(r.cursor, device);
      return reply(200, { cursor: r.cursor, duplicate: r.duplicate, high: r.high });
    }
    if (op === 'pull' && request.method === 'GET') {
      const after = url.searchParams.get('after') ?? '0';
      const limit = url.searchParams.get('limit');
      const own = url.searchParams.get('own');
      const only = url.searchParams.get('only');
      if (
        !CURSOR_RE.test(after) ||
        (limit !== null && !/^[1-9]\d{0,4}$/.test(limit)) ||
        (own !== null && !/^\d{1,15}$/.test(own)) ||
        (only !== null && only !== 'own')
      ) {
        return refuse(400, 'invalid_request', 'Bad cursor');
      }
      const r = await core.pull(device, after, now, {
        ...(limit !== null ? { limit: Math.min(Number(limit), SYNC_LIMITS.maxPullOps) } : {}),
        ...(own !== null ? { ownAfter: Number(own) } : {}),
        ...(only === 'own' ? { onlyOwn: true } : {}),
      });
      if ('ok' in r) return failure(r);
      // The owners' removal notices ride along (a few at most): every till enforces them. A device
      // the owner asked to send everything before its removal is told so here too.
      const removals = (await core.removalNotices()).map((j) => JSON.parse(j) as unknown);
      // The signed ask itself: the till verifies it before it does anything (never on a flag).
      const asked = await core.removalAsked(device, pubKey, now);
      const removing = asked === null ? null : (JSON.parse(asked) as unknown);
      // This device pulled: a request to remove it could be seen (the finish may then go ahead).
      await core.markRequestShown(device, pubKey, now);
      const removalRequests = await core.removalRequests(now, who.licence.devices);
      const wipe = await core.pendingWipe();
      const { batches, ...rest } = r;
      const page = {
        ...rest,
        ...(wipe !== null ? { wipe } : {}),
        ...(removals.length > 0 ? { removals } : {}),
        ...(removing !== null ? { removing } : {}),
        ...(removalRequests.length > 0 ? { removalRequests } : {}),
      };
      // A binary page for a client that asks (R2-P4): no base64, no big JSON string.
      if ((request.headers.get('accept') ?? '').includes(PULL_BINARY_TYPE)) {
        return new Response(encodePullBody(page, batches) as Uint8Array<ArrayBuffer>, {
          status: 200,
          headers: { 'content-type': PULL_BINARY_TYPE, 'cache-control': 'no-store' },
        });
      }
      return reply(200, {
        ...page,
        batches: batches.map((b) => ({
          cursor: b.cursor,
          device: b.device,
          data: toB64u(b.bytes),
        })),
      });
    }
    if (op === 'heads' && request.method === 'GET') {
      // Which envelope version this device reads (R2-P2): writers compress only once every till
      // reads version 2. No `rv`: an app from before, which reads 1.
      const rv = url.searchParams.get('rv');
      if (rv !== null && !/^[1-9]\d{0,2}$/.test(rv)) {
        return refuse(400, 'invalid_request', 'Bad reader version');
      }
      await core.noteReader(device, rv === null ? 1 : Number(rv));
      return reply(200, await core.heads(now));
    }
    if (op === 'rekey' && request.method === 'GET') {
      // The signed key handoffs from a key id on (ADR-026, part c), whatever key id this till is
      // on: a till left behind by a rekey asks here, and checks each one itself.
      const from = url.searchParams.get('from') ?? '';
      if (!KID_RE.test(from)) return refuse(400, 'invalid_request', 'Bad key id');
      const messages = (await core.handoffsFrom(from)).map((j) => JSON.parse(j) as unknown);
      return reply(200, { messages });
    }
    if (op === 'held' && request.method === 'GET') {
      const seq = url.searchParams.get('seq') ?? '';
      if (!/^[1-9]\d{0,14}$/.test(seq)) return refuse(400, 'invalid_request', 'Bad seq');
      const target = url.searchParams.get('device');
      if (target !== null) {
        const bound = who.licence.removed?.find((r) => r.deviceId === target);
        if (
          !bound ||
          Number(seq) > bound.lastSeq ||
          who.licence.devices.some((d) => d.deviceId === target)
        ) {
          return refuse(400, 'invalid_request', 'No removed history at this position');
        }
      }
      return reply(200, {
        batch: await core.heldBatch(target ?? device, Number(seq), target !== null),
        ...(target === null ? {} : { head: await core.head(now) }),
      });
    }
    if (op === 'wait' && request.method === 'GET') {
      // Answers at once (a held request would keep this object awake and billed): tills that
      // cannot use a WebSocket ask about once a minute.
      return reply(200, { head: await core.head(now) });
    }
    if (op === 'ticket' && request.method === 'POST') {
      const secret = ticketSecret(this.env.SYNC_TICKET_SECRET);
      if (!secret) return refuse(404, 'not_found', 'WebSocket notices are not set up here');
      const n = new Uint8Array(16);
      crypto.getRandomValues(n);
      const ticket = await signTicket(secret, {
        r: request.headers.get(ROUTE_HEADER) ?? routeName(core.tenant, null),
        t: core.tenant,
        d: device,
        exp: now + TICKET_TTL_MS,
        n: Array.from(n, (b) => b.toString(16).padStart(2, '0')).join(''),
      });
      return reply(200, { ticket });
    }
    if (op === 'removal' && request.method === 'POST') {
      // The owner removed a device in the app (ADR-026): the notice is signed by THIS device, and
      // checked against the licence it presented (at least the newest revision the relay knows).
      const text = new TextDecoder().decode(body);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return refuse(400, 'invalid_request', 'Not a removal notice');
      }
      const v = verifyRemovalNotice(parsed, who.licence);
      if (!v.ok) return refuse(403, 'removal_refused', removalRefusal(v.reason));
      if (v.notice.reason === 'pharmacy_started_over') {
        return refuse(400, 'invalid_request', 'Use the pharmacy reset to send these notices');
      }
      if (v.notice.by !== device) {
        return refuse(403, 'removal_refused', 'A device sends only the removals it signed');
      }
      // A new notice must be dated by a clock that is about right (#123 review S4): a notice dated
      // far ahead would never be superseded when the vendor adds the device back. A notice this
      // relay already holds is answered as before (a retry of a lost reply).
      if (
        (await core.removalNoticeOf(v.notice.deviceId, v.notice.pubKey)) === null &&
        Math.abs(Date.parse(v.notice.at) - now) > REMOVAL_NOTICE_SKEW_MS
      ) {
        return refuse(
          403,
          'removal_refused',
          "This device's clock is wrong. Set its date and time, then try again.",
        );
      }
      const r = await core.recordRemoval(v.notice, text, who.licence.devices, now);
      if (!r.ok) return failure(r);
      // A removed device gets no more notices: its next request is refused with the notice.
      this.closeDeviceSockets(v.notice.deviceId, 4003, 'removed');
      // The seat frees only with the vendor's revision: queue it (never for the test licence,
      // whose devices re-sign it themselves).
      // A duplicate enqueues again (idempotent): a lost index write is repaired by the retry.
      if (!who.viaTestKey) await this.enqueueForVendor(core, request, now);
      return reply(200, { notice: JSON.parse(r.notice) as unknown, duplicate: r.duplicate });
    }
    if (op === 'removal/ask' && request.method === 'POST') {
      // "Sync first, then remove" (ADR-026): the owner asks a broken or replaced device to send
      // everything, then retire itself. Same rule as a removal: only a device added after this one.
      // The ask is signed by this device; the target checks it again before it retires.
      const v = verifyRemovalAsk(jsonOf(body), who.licence, now);
      if (!v.ok) return refuse(403, 'removal_refused', removalRefusal(v.reason));
      if (v.ask.by !== device) {
        return refuse(403, 'removal_refused', 'A device sends only the asks it signed');
      }
      // A newer device asking an older one: only with its matured request, as this relay holds it.
      if (
        v.ask.waitFrom !== undefined &&
        !(await core.maturedRequest(
          {
            deviceId: v.ask.deviceId,
            pubKey: v.ask.pubKey,
            by: device,
            waitFrom: v.ask.waitFrom,
            request: v.ask.request,
          },
          now,
        ))
      ) {
        return refuse(
          409,
          'removal_refused',
          'The 24-hour wait is not over, or the request was cancelled',
        );
      }
      const target = { deviceId: v.ask.deviceId, pubKey: v.ask.pubKey };
      const r = await core.askRemoval(
        target,
        device,
        JSON.stringify(v.ask),
        Date.parse(v.ask.until),
        now,
      );
      if (r.state === 'waiting') this.tellRemoving(target.deviceId, now);
      return reply(
        200,
        r.state === 'removed' ? { ...r, notice: JSON.parse(r.notice) as unknown } : r,
      );
    }
    if (op === 'removal/request' && request.method === 'POST') {
      // A newer device asks to remove an older one (ADR-026): it may after 24 hours, unless the
      // older device (or any other) cancels. A device that may remove it at once is told so.
      // The request is signed by THIS device (after the owner PIN there) and bound to the licence
      // (removal-notice hardening): the notice that finishes it carries it.
      const sent = (jsonOf(body) as { request?: unknown } | null)?.request;
      const signed = verifyRemovalRequest(sent, who.licence);
      if (!signed.ok) return refuse(400, 'invalid_request', 'Not a signed removal request');
      const req = signed.request;
      if (req.by !== device) {
        return refuse(403, 'removal_refused', 'A device sends only the requests it signed');
      }
      if (Math.abs(Date.parse(req.at) - now) > REMOVAL_NOTICE_SKEW_MS) {
        return refuse(
          403,
          'removal_refused',
          "This device's clock is wrong. Set its date and time, then try again.",
        );
      }
      const reason = req.reason;
      const target = { deviceId: req.deviceId, pubKey: req.pubKey };
      const may = mayRemoveDevice(who.licence, device, target, reason);
      if (may.ok) return refuse(409, 'removal_refused', 'No wait needed: remove it directly');
      if (may.reason !== 'signer_is_newer') {
        return refuse(403, 'removal_refused', removalRefusal(may.reason));
      }
      const r = await core.requestRemoval(target, device, reason, now, JSON.stringify(req));
      if (r.state === 'requested') this.tellRemoving(target.deviceId, now);
      return reply(
        200,
        r.state === 'removed' ? { ...r, notice: JSON.parse(r.notice) as unknown } : r,
      );
    }
    if (op === 'removal/cancel' && request.method === 'POST') {
      // Any listed device may cancel (the owner PIN is asked there): cancelling only protects.
      const req = jsonOf(body) as { deviceId?: unknown } | null;
      if (!req || typeof req.deviceId !== 'string') {
        return refuse(400, 'invalid_request', 'Name the device');
      }
      // "Already removed" only for the key the licence lists now (not an earlier key's removal).
      const currentKey = who.licence.devices.find((d) => d.deviceId === req.deviceId)?.pubKey;
      const outcome = await core.cancelRemovalRequest(req.deviceId, currentKey);
      return reply(200, { cancelled: outcome === 'cancelled', outcome });
    }
    if (op === 'removal/status' && request.method === 'POST') {
      const req = jsonOf(body) as { deviceId?: unknown } | null;
      if (!req || typeof req.deviceId !== 'string') {
        return refuse(400, 'invalid_request', 'Name the device');
      }
      // Only about a device of this pharmacy's licence.
      if (!who.licence.devices.some((d) => d.deviceId === req.deviceId)) {
        return refuse(404, 'not_found', 'No such device on this licence');
      }
      const r = await core.removalState(req.deviceId, now);
      return reply(
        200,
        r.state === 'removed' ? { ...r, notice: JSON.parse(r.notice) as unknown } : r,
      );
    }
    if (op === 'pairing' && request.method === 'POST') {
      let hash: unknown;
      try {
        hash = (JSON.parse(new TextDecoder().decode(body)) as { hash?: unknown }).hash;
      } catch {
        hash = null;
      }
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        return refuse(400, 'invalid_request', 'The request is not valid');
      }
      return reply(200, { expiresAt: await core.addPairing(hash, now) });
    }
    if (op === 'pairing/status' && request.method === 'POST') {
      let hash: unknown;
      try {
        hash = (JSON.parse(new TextDecoder().decode(body)) as { hash?: unknown }).hash;
      } catch {
        hash = null;
      }
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        return refuse(400, 'invalid_request', 'The request is not valid');
      }
      return reply(200, await core.pairingStatus(hash, now));
    }
    if ((op.startsWith('compact/') || op === 'wipe') && request.method === 'POST') {
      // Only a till on the pharmacy's current key may compact, rekey or wipe: a mis-paired or
      // stale till cannot (the relay cannot check it holds the key, only that it says so).
      const current = await core.kid(now);
      if (current !== null && request.headers.get(SYNC_KID_HEADER) !== current) {
        return refuse(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
      }
    }
    if (op.startsWith('compact/') && request.method === 'POST') {
      const id = url.searchParams.get('id') ?? '';
      if (op === 'compact/begin') {
        const req = jsonOf(body) as { kid?: unknown; check?: unknown } | null;
        if (!req || typeof req.kid !== 'string') {
          return refuse(400, 'invalid_request', 'The request is not valid');
        }
        const current = await core.kid(now);
        const route = request.headers.get(ROUTE_HEADER);
        if (
          current !== null &&
          req.kid !== current &&
          route !== null &&
          route !== routeName(core.tenant, null)
        ) {
          // A test-licence pharmacy is found by its key id: a new key would be another relay.
          return refuse(
            400,
            'invalid_request',
            'A test licence cannot change its sync key. Pair again with a new key.',
          );
        }
        const check = req.check === true;
        const r = await core.beginCompaction(device, req.kid, now, check);
        if (r.ok && check) return reply(200, { check: true });
        return r.ok ? reply(200, { id: r.id, upTo: r.upTo }) : failure(r);
      }
      if (op === 'compact/part') {
        const r = await core.compactionPart(id, body, now);
        return r.ok ? reply(200, { n: r.n }) : failure(r);
      }
      if (op === 'compact/commit') {
        const req = body.length === 0 ? {} : (jsonOf(body) as { erased?: unknown } | null);
        const erased = req?.erased ?? [];
        // Ranges [device, from, to] of the ops the base scrubbed.
        if (
          !Array.isArray(erased) ||
          erased.length > MAX_ERASED_RANGES ||
          !erased.every(
            (e: unknown) =>
              Array.isArray(e) &&
              e.length === 3 &&
              typeof e[0] === 'string' &&
              DEVICE_ID_RE.test(e[0]) &&
              Number.isSafeInteger(e[1]) &&
              Number.isSafeInteger(e[2]) &&
              (e[1] as number) >= 1 &&
              (e[2] as number) >= (e[1] as number),
          )
        ) {
          return refuse(400, 'invalid_request', 'The request is not valid');
        }
        // A key change carries its signed handoff (ADR-026, part c): checked here as each till
        // will check it, against this device's licence and the removals this relay holds.
        let handoff: { json: string; oldKid: string; newKid: string } | undefined;
        const rekey = (req as { rekey?: unknown } | null)?.rekey;
        // Nothing written yet: no key id to hand over from, the first base pins the key.
        if (rekey !== undefined && (await core.kid(now)) !== null) {
          const current = (await core.kid(now)) as string;
          const text = JSON.stringify(rekey);
          if (text.length > MAX_REKEY_BYTES) {
            return refuse(400, 'invalid_request', 'The key handoff is not valid');
          }
          // Dated by a clock that is about right, like a notice (#128 review S1): an `at` far back
          // would leave out every device activated since.
          const at = Date.parse(String((rekey as { at?: unknown }).at));
          if (!(Math.abs(at - now) <= REMOVAL_NOTICE_SKEW_MS)) {
            return refuse(
              400,
              'invalid_request',
              "The key change is dated by a clock that is wrong. Set this device's date and time, then try again.",
            );
          }
          // Checked against the licence this device presented (never older than the newest this
          // relay holds: older revisions are refused at the door) and the removals held here. It
          // becomes the newest handoff, so it may give the key to no removed device at all.
          const removed = new Set(
            (await core.removalNotices()).map((j) => {
              const n = JSON.parse(j) as { deviceId: string; pubKey: string };
              return `${n.deviceId}|${n.pubKey}`;
            }),
          );
          const v = await verifyRekey(rekey, {
            licence: who.licence,
            deviceId: device,
            currentKid: current,
            retiredKids: new Set(),
            nowMs: now,
            removed: (d, k) => removed.has(`${d}|${k}`),
            tip: true,
          });
          if (!v.ok || v.message.by !== device) {
            // A removal this relay took after the till's last pull: it runs the rekey again.
            if (!v.ok && v.reason === 'coverage') {
              return refuse(
                409,
                'handoff_coverage',
                'A device was removed meanwhile. Change the sync key again.',
              );
            }
            return refuse(
              400,
              'invalid_request',
              `The key handoff is not valid (${v.ok ? 'signed by another device' : v.reason})`,
            );
          }
          handoff = { json: text, oldKid: v.message.oldKid, newKid: v.message.newKid };
        }
        const r = await core.commitCompaction(
          id,
          erased as [string, number, number][],
          now,
          handoff,
        );
        if (!r.ok) return failure(r);
        // Every till (the compacting one too) hears of a new epoch and starts over.
        this.announce(r.cursor, null);
        return reply(200, { cursor: r.cursor, epoch: r.epoch });
      }
    }
    if (op === 'reset' && request.method === 'POST') {
      const reset = verifyPharmacyReset(jsonOf(body), who.licence);
      if (
        !pubKey ||
        !reset ||
        reset.by !== device ||
        reset.oldKid !== request.headers.get(SYNC_KID_HEADER)
      ) {
        return refuse(403, 'removal_refused', 'The pharmacy reset signature is not valid');
      }
      const result = await core.resetPharmacy(reset, who.licence, pubKey, now);
      if (!result.ok) return failure(result);
      if (!result.duplicate) this.announce(`${result.epoch}:0`, null);
      if (!who.viaTestKey) await this.enqueueForVendor(core, request, now);
      return reply(200, { epoch: result.epoch });
    }
    if (op === 'wipe' && request.method === 'POST') {
      const req = jsonOf(body) as { confirm?: unknown; forgetKey?: unknown } | null;
      if (!req || req.confirm !== core.tenant) {
        return refuse(400, 'invalid_request', 'Confirm with the licence id');
      }
      // The public test licence holds made-up data only: its wipe runs at once (staging checks).
      if (who.viaTestKey) {
        const { epoch } = await core.wipe(now, req.forgetKey === true);
        this.announce(`${epoch}:0`, null);
        return reply(200, { epoch });
      }
      // Otherwise it waits a day, and every till sees it and can cancel it (ADR-026, Wipe).
      const pending = await core.requestWipe(device, now, req.forgetKey === true);
      return reply(202, { pending });
    }
    if (op === 'wipe/cancel' && request.method === 'POST') {
      // Any listed device may cancel (the owner PIN is asked there): cancelling only protects.
      return reply(200, { outcome: await core.cancelWipe() });
    }
    if (op === 'blobs' && request.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      if (!/^[A-Za-z0-9._/-]{0,64}$/.test(prefix)) {
        return refuse(400, 'invalid_request', 'Bad prefix');
      }
      return reply(200, { blobs: await core.listBlobs(prefix) });
    }
    if (isBlob) {
      const key = op.slice('blob/'.length);
      if (request.method === 'PUT') {
        const ingested = url.searchParams.get('ingested');
        if (ingested !== null && !CURSOR_RE.test(ingested)) {
          return refuse(400, 'invalid_request', 'Bad cursor');
        }
        const r = await core.putBlob(device, key, body, now, ingested);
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
   * The newest licence revision, for a device that cannot authenticate the normal way (#88). Two
   * ways in, both proven by the device key over the exact body (a single-use nonce):
   *  - a device the vendor has just added (a phone joining): it proves it holds the pairing token
   *    from the QR (`pairingMac`, the token itself is never sent). A token is live for 10 minutes
   *    until a device claims it; from then it works for that device only, and it is used up when
   *    the device gets its licence. Another device presenting a claimed token gets `pairing_used`;
   *  - a till the vendor re-issued the licence for (its copy is now older than the cloud's): it
   *    sends the copy it holds, which must be vendor-signed, this pharmacy's, list the device, and
   *    the key that signed the request. No pairing token is needed.
   * The answer is the newest revision, and only if it lists the device. Anything else is the same
   * 404. Own small rate bucket, counted before any storage is read.
   */
  private async licence(request: Request, core: TenantSyncCore): Promise<Response> {
    const notFound = () => refuse(404, 'not_found', 'No licence for this device yet');
    const now = this.now();
    if (!core.hitUnauthenticated('licence', now)) {
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    // A till's own copy travels inside the JSON, escaped: allow twice its largest size.
    const body = await readLimited(request, 2 * SYNC_LIMITS.maxLicenceHeaderBytes + 1024);
    if (!body) return refuse(413, 'too_large', 'The request is too large');
    let req: {
      licenceId?: unknown;
      deviceId?: unknown;
      nonce?: unknown;
      mac?: unknown;
      pubKey?: unknown;
      current?: unknown;
    };
    try {
      req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as typeof req;
    } catch {
      return refuse(400, 'invalid_request', 'The request could not be read');
    }
    const byPairing = typeof req.mac === 'string' && /^[0-9a-f]{64}$/.test(req.mac);
    const byLicence = typeof req.current === 'string' && req.current.length > 0;
    if (
      req.licenceId !== core.tenant ||
      typeof req.deviceId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(req.deviceId) ||
      typeof req.nonce !== 'string' ||
      !/^[0-9a-f]{16,64}$/.test(req.nonce) ||
      byPairing === byLicence ||
      (byPairing && (typeof req.pubKey !== 'string' || !/^[0-9a-f]{64}$/.test(req.pubKey)))
    ) {
      return refuse(400, 'invalid_request', 'The request is not valid');
    }
    const deviceId = req.deviceId;
    const settings = readSettings(this.env);
    const bodyHash = await sha256Hex(body);
    const usage = core.usageStore(this.now, null, () => undefined);

    if (byLicence) {
      // A till whose copy is older: its own copy authenticates it.
      const held = verifyLicenceOnce(req.current as string, settings.licenceKeys, {
        allowTestLicence: settings.allowTestLicence,
      });
      if (!held.ok || held.licence.licenceId !== core.tenant) return notFound();
      const proof = verifyDeviceProof(
        request.headers.get(SYNC_DEVICE_HEADER) ?? '',
        held.licence,
        SYNC_LICENCE_PURPOSE,
        now,
        bodyHash,
      );
      if (!proof.ok || proof.deviceId !== deviceId) return notFound();
      if ((await usage.incr(`nonce:${core.tenant}:${proof.nonce}`, 600)) > 1) return notFound();
      const json = await core.newestLicence();
      if (!json) return notFound();
      const v = verifyLicenceOnce(json, settings.licenceKeys, {
        allowTestLicence: settings.allowTestLicence,
      });
      if (!v.ok || !v.licence.devices.some((d) => d.deviceId === deviceId)) return notFound();
      return reply(200, { licence: json });
    }

    // The request must be signed by the key it names, BEFORE the code is looked at: a stranger
    // with a photo of the QR but no signature cannot claim it and lock the real phone out (#88).
    const pubKey = req.pubKey as string;
    const signed = verifyDeviceProof(
      request.headers.get(SYNC_DEVICE_HEADER) ?? '',
      {
        licenceId: core.tenant,
        devices: [{ deviceId, pubKey }] as unknown as Licence['devices'],
      },
      SYNC_LICENCE_PURPOSE,
      now,
      bodyHash,
    );
    if (!signed.ok || signed.deviceId !== deviceId) return notFound();
    if ((await usage.incr(`nonce:${core.tenant}:${signed.nonce}`, 600)) > 1) return notFound();
    const pairing = await core.findPairing(
      req.mac as string,
      core.tenant,
      deviceId,
      req.nonce,
      now,
    );
    if (!pairing) return notFound();
    const claim = await core.claimOrRefusePairing(pairing.key, deviceId, pubKey, now);
    if (!claim.claimed) {
      if (claim.gone) return notFound();
      return refuse(409, 'pairing_used', 'This code was already used by another device');
    }
    const { row } = claim;
    const json = await core.newestLicence();
    if (!json) return notFound();
    const v = verifyLicenceOnce(json, settings.licenceKeys, {
      allowTestLicence: settings.allowTestLicence,
    });
    // Not listed yet (the vendor has not added it), or listed with another key: 404, the claim
    // stays for when the vendor adds THIS key.
    if (!v.ok || !v.licence.devices.some((d) => d.deviceId === deviceId && d.pubKey === pubKey)) {
      return notFound();
    }
    await core.consumePairing(pairing.key, { ...row, device: deviceId, pubKey }, now);
    return reply(200, { licence: json });
  }

  /**
   * The vendor's signing tool asks, before adding a device to the licence, whether that device and
   * key claimed a pairing code its activation request proves it scanned (#88). No licence: the
   * answer (yes or no for one device, key and proof) is of no use to a stranger. Rate-limited
   * like the licence fetch.
   */
  private async pairingCheck(request: Request, core: TenantSyncCore): Promise<Response> {
    const now = this.now();
    if (!core.hitUnauthenticated('licence', now)) {
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    const body = await readLimited(request, 1024);
    if (!body) return refuse(413, 'too_large', 'The request is too large');
    let req: { licenceId?: unknown; deviceId?: unknown; pubKey?: unknown; join?: unknown };
    try {
      req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as typeof req;
    } catch {
      return refuse(400, 'invalid_request', 'The request could not be read');
    }
    if (
      req.licenceId !== core.tenant ||
      typeof req.deviceId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(req.deviceId) ||
      typeof req.pubKey !== 'string' ||
      !/^[0-9a-f]{64}$/.test(req.pubKey) ||
      typeof req.join !== 'string'
    ) {
      return refuse(400, 'invalid_request', 'The request is not valid');
    }
    const r = await core.checkPairingClaim(req.join, core.tenant, req.deviceId, req.pubKey, now);
    return r.claimed
      ? reply(200, r)
      : refuse(404, 'not_found', 'No device with this key claimed a pairing code');
  }

  /**
   * Anyone (the vendor, the licensing service, a till) may hand over a newer vendor-signed licence
   * revision; the Worker has verified the signature. The revision mark rises at once, so a device
   * the vendor removed is refused from now on, without waiting for a till to sync, and open
   * sockets are closed. Own rate bucket, like `licence`.
   */
  private async revision(request: Request, core: TenantSyncCore): Promise<Response> {
    const now = this.now();
    if (!core.hitUnauthenticated('revision', now)) {
      return refuse(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    const body = await readLimited(request, SYNC_LIMITS.maxLicenceHeaderBytes);
    if (!body) return refuse(413, 'too_large', 'The request is too large');
    const json = new TextDecoder().decode(body);
    const settings = readSettings(this.env);
    const v = verifyLicenceOnce(json, settings.licenceKeys, {
      allowTestLicence: settings.allowTestLicence,
    });
    if (!v.ok || v.licence.licenceId !== core.tenant) {
      return refuse(400, 'invalid_request', 'Not a licence for this pharmacy');
    }
    // Only a revision NEWER than the one this relay holds can change anything (a licence file is
    // not secret: re-posting an old one must not freeze a device that was added back since). The
    // same revision again is a no-op.
    const held = await core.newestRevision();
    if (held !== null && v.licence.revision < held) {
      return reply(409, {
        error: {
          code: 'stale_revision',
          message: 'A newer licence revision is already here',
          revision: held,
        },
      });
    }
    if (held !== null && v.licence.revision === held) {
      // A no-op only for the very licence the relay holds: another licence signed with the same
      // revision number (a vendor working from a stale file) would skip the bound check.
      if (sameLicence(json, await core.newestLicence())) return reply(200, { revision: held });
      return reply(409, {
        error: {
          code: 'revision_conflict',
          message: 'The relay holds a different licence with this revision: start from that one',
          revision: held,
        },
      });
    }
    // A device newly removed with a bound (ADR-026): the bound must be the head this relay holds
    // of that device, or the tills would refuse ops it already took (or take ops beyond). When it
    // is not, only THAT device is frozen (its pushes refused for an hour) and the head is answered:
    // the vendor's tool re-signs with it and posts again. The other tills keep syncing on the
    // revision they have; the revision mark rises only once a revision is taken.
    const moved = await core.removalBoundMismatch(v.licence.removed ?? [], now);
    if (moved) {
      await core.freezeDevice(moved.device, now);
      return reply(409, {
        error: {
          code: 'removal_bound',
          message: 'The removed device holds a different last op on the relay',
          ...moved,
        },
      });
    }
    if (v.keyId !== TEST_KEY_ID) {
      await this.usage(core).raiseMax(`rev:${core.tenant}`, v.licence.revision);
    }
    if (await core.rememberLicence(json, v.licence.revision)) {
      await core.dropSupersededRemovals(v.licence);
      await this.dequeueIfFreed(core, request, now);
    }
    return reply(200, { revision: v.licence.revision });
  }

  /** The route this object is (set by the Worker); a test-licence route is never queued. */
  private vendorRoute(request: Request, core: TenantSyncCore): string | null {
    const route = request.headers.get(ROUTE_HEADER) ?? routeName(core.tenant, null);
    return route === routeName(core.tenant, null) ? route : null;
  }

  /**
   * Puts this pharmacy in the vendor's queue index (KV, one key per pharmacy, gone after 30 days
   * by itself): the vendor's CLI lists the index, then asks each object for its entries.
   */
  private async enqueueForVendor(core: TenantSyncCore, request: Request, now: number) {
    const route = this.vendorRoute(request, core);
    if (route === null) return;
    // The index first: if it fails, the removal answers 500 and the app's retry (a duplicate)
    // writes it again; `Q` is set only once the index holds the pharmacy.
    await this.env.USAGE?.put(
      `${QUEUE_KV_PREFIX}${route}`,
      JSON.stringify({ tenant: core.tenant, route, at: now }),
      { expirationTtl: Math.ceil(REMOVAL_QUEUE_MS / 1000) },
    );
    await core.setQueuedForVendor(true);
  }

  /**
   * Takes the pharmacy out of the index once no removal waits for its seat. The index key goes
   * first, then `Q`; a removal taken meanwhile (the object lets requests in during the KV write)
   * is found by the check after and put back.
   */
  private async dequeueIfFreed(core: TenantSyncCore, request: Request, now: number) {
    if (!(await core.queuedForVendor())) return;
    if ((await core.pendingRemovals(now)).pending.length > 0) return;
    const route = this.vendorRoute(request, core);
    if (route !== null) await this.env.USAGE?.delete(`${QUEUE_KV_PREFIX}${route}`);
    await core.setQueuedForVendor(false);
    if ((await core.pendingRemovals(now)).pending.length > 0) {
      await this.enqueueForVendor(core, request, now);
    }
  }

  /**
   * The vendor's queue entries of this pharmacy, with its newest licence (the Worker checked the
   * vendor's signature). The vendor's CLI verifies every part of it again.
   */
  private async vendorRemovals(request: Request, core: TenantSyncCore): Promise<Response> {
    const now = this.now();
    const { licence, pending } = await core.pendingRemovals(now);
    if (pending.length === 0) await this.dequeueIfFreed(core, request, now);
    return reply(200, {
      tenant: core.tenant,
      licence,
      pending: pending.map((p) => ({ ...p, notice: JSON.parse(p.notice) as unknown })),
    });
  }

  /** Tells every other device's socket that there is something new (a cursor, nothing else). */
  private announce(cursor: string, from: string | null): void {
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

  /** Wakes the device being removed (its socket, if open): it pulls, sees the ask, and answers. */
  private tellRemoving(deviceId: string, now: number): void {
    const text = JSON.stringify({ op: 'removing', at: now });
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a || a.d !== deviceId) continue;
      try {
        ws.send(text);
      } catch {
        // A socket that cannot be written to is dropped by the runtime.
      }
    }
  }

  private socketsOf(deviceId: string): SyncSocketLike[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment() as Attachment | null;
      return a?.d === deviceId;
    });
  }

  private closeDeviceSockets(deviceId: string, code: number, reason: string): void {
    for (const ws of this.socketsOf(deviceId)) {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed.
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

  /**
   * A WebSocket signs in with a ticket: the Worker already checked its HMAC and expiry before
   * waking this object; here it is checked again and made single-use. Sockets hibernate while
   * idle, so a connected till costs almost nothing.
   */
  private async upgrade(request: Request, url: URL, core: TenantSyncCore): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return refuse(400, 'invalid_request', 'Expected a WebSocket');
    }
    const now = this.now();
    const secret = ticketSecret(this.env.SYNC_TICKET_SECRET);
    const claims = secret
      ? await verifyTicket(secret, url.searchParams.get('ticket') ?? '', now)
      : null;
    if (
      !claims ||
      claims.t !== core.tenant ||
      !(await core.useTicketNonce(claims.n, claims.exp, now))
    ) {
      return refuse(401, 'licence_invalid', 'The ticket is not valid');
    }
    // A device's new socket replaces its own oldest first, so a device that keeps reconnecting
    // never pushes other devices off.
    const own = this.socketsOf(claims.d);
    const open = this.ctx.getWebSockets();
    const evict =
      own.length >= MAX_SOCKETS_PER_DEVICE ? own[0] : open.length >= MAX_SOCKETS ? open[0] : null;
    if (evict) {
      try {
        evict.close(1013, 'replaced');
      } catch {
        // Already closed.
      }
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ d: claims.d } satisfies Attachment);
    server.send(JSON.stringify({ op: 'ready', cursor: await core.head(now) }));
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
    // Cleanup uses only the storage keys and does not need to know the tenant.
    const core =
      this.core ?? new TenantSyncCore(wrapStorage(this.ctx.storage), '', readQuotas(this.env));
    const now = this.now();
    const wiped = await core.runDueWipe(now);
    if (wiped) this.announce(`${wiped.epoch}:0`, null);
    const next = await core.purge(now);
    const due = await core.wipeDue();
    const at = next === null ? due : due === null ? next : Math.min(next, due);
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }
}

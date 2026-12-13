import {
  KID_RE,
  LICENCE_ID_RE,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  PHARMACY_RESET_MAX_BYTES,
  fromB64u,
  type SyncErrorCode,
} from '@dawa/sync';
import {
  TEST_KEY_ID,
  PENDING_REMOVALS_PAGE,
  TEST_LICENCE_ID,
  VENDOR_HEADER,
  verifyVendorRequest,
} from '@dawa/licensing';
import type { Env, Settings } from '../env.js';
import { CORS, json } from '../http.js';
import type { Deps } from '../index.js';
import {
  QUEUE_KV_PREFIX,
  ROUTE_HEADER,
  TENANT_HEADER,
  VENDOR_FORWARD_HEADER,
  routeName,
} from './tenant.js';
import { ticketSecret, verifyTicket } from './ticket.js';
import { verifyLicenceOnce } from '../licence-check.js';

function fail(status: number, code: SyncErrorCode, message: string): Response {
  return json(status, { error: { code, message } });
}

function withCors(res: Response, now?: number): Response {
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  // The relay's clock: tills date removal notices and key handoffs by it (Cloudflare sets it too).
  if (now !== undefined && !headers.has('date')) headers.set('date', new Date(now).toUTCString());
  return new Response(res.body, { status: res.status, headers });
}

/** Operation → allowed method and body limit. `blob/<key>` is matched separately. */
const OPS: Record<string, { methods: string[]; limit: number }> = {
  push: { methods: ['POST'], limit: SYNC_LIMITS.maxBatchBytes },
  pull: { methods: ['GET'], limit: 0 },
  heads: { methods: ['GET'], limit: 0 },
  held: { methods: ['GET'], limit: 0 },
  ticket: { methods: ['POST'], limit: 0 },
  wait: { methods: ['GET'], limit: 0 },
  pairing: { methods: ['POST'], limit: 256 },
  'pairing/status': { methods: ['POST'], limit: 256 },
  'compact/begin': { methods: ['POST'], limit: 256 },
  'compact/part': { methods: ['POST'], limit: SYNC_LIMITS.maxBatchBytes },
  'compact/commit': { methods: ['POST'], limit: 1024 * 1024 },
  wipe: { methods: ['POST'], limit: 256 },
  'wipe/cancel': { methods: ['POST'], limit: 0 },
  reset: { methods: ['POST'], limit: PHARMACY_RESET_MAX_BYTES },
  removal: { methods: ['POST'], limit: 2048 },
  'removal/ask': { methods: ['POST'], limit: 2048 },
  'removal/status': { methods: ['POST'], limit: 512 },
  'removal/request': { methods: ['POST'], limit: 2048 },
  'removal/cancel': { methods: ['POST'], limit: 512 },
  blobs: { methods: ['GET'], limit: 0 },
  rekey: { methods: ['GET'], limit: 0 },
};

/** Unauthenticated sync calls per client IP per minute (when no rate-limit binding is set). */
export const UNAUTH_PER_IP_MINUTE = 20;
const fallbackIp = new Map<string, number>();
let fallbackMinute = -1;
let fallbackWarned = false;

/**
 * Before any Durable Object is woken for a call that carries no licence (WebSocket, licence fetch,
 * revision hand-over): a per-IP limit. The Workers rate-limiting binding `SYNC_UNAUTH_LIMIT`
 * (declared in wrangler.toml for production and staging) is the real limit. Without it, a
 * fallback counter in this isolate's memory applies: each isolate (Cloudflare runs many) counts on
 * its own, so it slows a flood but does not bound it; and a request without `cf-connecting-ip`
 * (only in tests) counts as one address, 'unknown'.
 */
async function ipAllowed(env: Env, request: Request, now: number): Promise<boolean> {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (env.SYNC_UNAUTH_LIMIT) {
    try {
      return (await env.SYNC_UNAUTH_LIMIT.limit({ key: `sync:${ip}` })).success;
    } catch {
      // Fall through to the local counter.
    }
  } else if (env.ALLOW_TEST_LICENCE !== 'true' && !fallbackWarned) {
    // Production always binds it (check-bundle.mjs): say so in the logs if it is ever missing.
    fallbackWarned = true;
    console.warn('[sync] SYNC_UNAUTH_LIMIT is not bound: using the per-isolate fallback limit');
  }
  const minute = Math.floor(now / 60_000);
  if (minute !== fallbackMinute) {
    fallbackIp.clear();
    fallbackMinute = minute;
  }
  const n = (fallbackIp.get(ip) ?? 0) + 1;
  fallbackIp.set(ip, n);
  return n <= UNAUTH_PER_IP_MINUTE;
}

/** Tests: forget the per-isolate counter. */
export function resetSyncIpLimit(): void {
  fallbackIp.clear();
}

function declaredOver(request: Request, limit: number): boolean {
  const declared = request.headers.get('content-length');
  return declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > limit);
}

/**
 * Cloud sync's front door (ADR-026). It only routes, and refuses early:
 *  - everything, when `SYNC_ENABLED` is not "true" (production until its separate switch commit);
 *  - a request whose licence signature does not verify (pure, no storage), so a stranger cannot
 *    make Durable Objects spring up for made-up tenants;
 *  - the calls that carry no licence (WebSocket, licence fetch, revision) beyond a per-IP limit,
 *    and a WebSocket whose ticket HMAC does not verify;
 *  - a declared length over the limit, before anything is read.
 * The tenant's Durable Object then authenticates the request in full. Logs hold counts and timings
 * only: never a byte of data, a licence, a device or a pharmacy.
 */
export async function handleSync(
  request: Request,
  env: Env,
  settings: Settings,
  deps: Deps,
): Promise<Response> {
  const url = new URL(request.url);
  const started = deps.now();
  const op = url.pathname.slice(SYNC_PATHS.prefix.length);
  const opName = op.startsWith('blob/') ? 'blob' : op.replace('/', '-');
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    deps.log({ sync: opName, method: request.method, status, ms: deps.now() - started, ...extra });
  if (env.SYNC_ENABLED !== 'true') {
    log(503);
    return fail(503, 'not_enabled', 'Cloud sync is not switched on for this server yet');
  }
  if (!env.SYNC) {
    log(500);
    return fail(500, 'server', 'Cloud sync is not set up yet');
  }
  const forward = async (
    name: string,
    tenant: string,
    init: RequestInit & { duplex?: 'half' },
    vendorChecked = false,
  ) => {
    const headers = new Headers(init.headers);
    headers.set(TENANT_HEADER, tenant);
    headers.set(ROUTE_HEADER, name);
    // Only the Worker says a vendor request was checked: never a client's header.
    headers.delete(VENDOR_FORWARD_HEADER);
    if (vendorChecked) headers.set(VENDOR_FORWARD_HEADER, 'checked');
    const stub = (env.SYNC as NonNullable<Env['SYNC']>).get(
      (env.SYNC as NonNullable<Env['SYNC']>).idFromName(name),
    );
    const res = await stub.fetch(new Request(request.url, { ...init, headers }));
    return res;
  };

  // ---------------------------------------------------------------- the vendor's queue (part b)
  if (op === 'vendor/removals') {
    if (!(await ipAllowed(env, request, deps.now()))) {
      log(429);
      return fail(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    if (request.method !== 'GET') return fail(400, 'invalid_request', 'Unknown address');
    const check = verifyVendorRequest(request.headers.get(VENDOR_HEADER), {
      method: 'GET',
      host: url.host,
      pathAndQuery: url.pathname + url.search,
      nowMs: deps.now(),
      keys: settings.licenceKeys,
    });
    if (!check.ok) {
      log(401);
      return fail(401, 'licence_invalid', 'Only the vendor may read this');
    }
    const kv = env.USAGE;
    if (!kv?.list) {
      log(500);
      return fail(500, 'server', 'The removal queue is not set up here');
    }
    // One page of the index a request (a KV get and an object call per pharmacy): the vendor's
    // tool asks again with `after` for the rest, so the Worker's subrequests stay bounded.
    const after = url.searchParams.get('after');
    const tenants: unknown[] = [];
    const listed = await kv.list({
      prefix: QUEUE_KV_PREFIX,
      limit: PENDING_REMOVALS_PAGE,
      ...(after ? { cursor: after } : {}),
    });
    for (const { name } of listed.keys) {
      let tenant: unknown = null;
      try {
        tenant = (JSON.parse((await kv.get(name)) ?? '{}') as { tenant?: unknown }).tenant;
      } catch {
        tenant = null;
      }
      // Only a paid pharmacy's own object (a test-licence route is never queued).
      if (typeof tenant !== 'string' || !LICENCE_ID_RE.test(tenant) || tenant === TEST_LICENCE_ID) {
        await kv.delete(name);
        continue;
      }
      const route = routeName(tenant, null);
      const res = await forward(route, tenant, { method: 'GET' }, true);
      if (!res.ok) continue;
      const one = (await res.json()) as { pending?: unknown[] };
      if (Array.isArray(one.pending) && one.pending.length > 0) tenants.push(one);
    }
    const next = !listed.list_complete && listed.cursor ? listed.cursor : undefined;
    log(200, { tenants: tenants.length });
    return json(200, next ? { tenants, next } : { tenants });
  }

  // ---------------------------------------------------------------- calls without a licence
  if (op === 'ws' || op === 'licence' || op === 'pairing/check' || op === 'revision') {
    if (!(await ipAllowed(env, request, deps.now()))) {
      log(429);
      return fail(429, 'rate_limited', 'Too many requests. Wait a minute.');
    }
    if (op === 'ws') {
      if (request.method !== 'GET') return fail(400, 'invalid_request', 'Unknown address');
      const secret = ticketSecret(env.SYNC_TICKET_SECRET);
      const claims = secret
        ? await verifyTicket(secret, url.searchParams.get('ticket') ?? '', deps.now())
        : null;
      if (!claims || !LICENCE_ID_RE.test(claims.t)) {
        log(401);
        return fail(401, 'licence_invalid', 'The ticket is not valid');
      }
      const res = await forward(claims.r, claims.t, { method: 'GET', headers: request.headers });
      log(res.status);
      return withCors(res, deps.now());
    }
    if (request.method !== 'POST') return fail(400, 'invalid_request', 'Unknown address');
    // `licence` may carry a till's own (escaped) licence copy (#88): twice the largest licence.
    const limit =
      op === 'licence'
        ? 2 * SYNC_LIMITS.maxLicenceHeaderBytes + 1024
        : op === 'pairing/check'
          ? 1024
          : SYNC_LIMITS.maxLicenceHeaderBytes;
    if (request.headers.get('content-length') === null || declaredOver(request, limit)) {
      log(413);
      return fail(413, 'too_large', 'The request is too large');
    }
    const text = await request.text();
    if (text.length > limit) return fail(413, 'too_large', 'The request is too large');
    if (op === 'licence' || op === 'pairing/check') {
      let body: { licenceId?: unknown; kid?: unknown };
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        body = {};
      }
      const id = body.licenceId;
      const kid = typeof body.kid === 'string' && KID_RE.test(body.kid) ? body.kid : null;
      if (typeof id !== 'string' || !LICENCE_ID_RE.test(id)) {
        return fail(400, 'invalid_request', 'The request is not valid');
      }
      const isTest = id === TEST_LICENCE_ID;
      if (isTest && (!settings.allowTestLicence || kid === null)) {
        log(404);
        return fail(404, 'not_found', 'No licence for this device yet');
      }
      const res = await forward(routeName(id, isTest ? kid : null), id, {
        method: 'POST',
        headers: request.headers,
        body: text,
      });
      log(res.status);
      return withCors(res, deps.now());
    }
    // revision: a vendor-signed licence, checked here before anything is woken.
    const v = verifyLicenceOnce(text, settings.licenceKeys, {
      allowTestLicence: settings.allowTestLicence,
    });
    if (settings.licenceKeys.length === 0 || !v.ok) {
      log(400);
      return fail(400, 'invalid_request', 'Not a valid licence');
    }
    const isTest = v.keyId === TEST_KEY_ID;
    const kid = request.headers.get(SYNC_KID_HEADER);
    if (isTest && (kid === null || !KID_RE.test(kid))) {
      return fail(400, 'invalid_request', 'A test licence needs the sync key id');
    }
    const res = await forward(
      routeName(v.licence.licenceId, isTest ? kid : null),
      v.licence.licenceId,
      {
        method: 'POST',
        headers: request.headers,
        body: text,
      },
    );
    log(res.status);
    return withCors(res, deps.now());
  }

  // ---------------------------------------------------------------- authenticated calls
  const spec = op.startsWith('blob/')
    ? { methods: ['GET', 'PUT'], limit: request.method === 'PUT' ? SYNC_LIMITS.maxBlobBytes : 0 }
    : OPS[op];
  if (!spec || !spec.methods.includes(request.method)) {
    return fail(400, 'invalid_request', 'Unknown address');
  }
  if (declaredOver(request, spec.limit)) {
    log(413);
    return fail(413, 'too_large', 'The request is too large');
  }

  const header = request.headers.get(SYNC_LICENCE_HEADER);
  let licenceJson: string | null = null;
  if (header && header.length <= SYNC_LIMITS.maxLicenceHeaderBytes) {
    try {
      licenceJson = new TextDecoder('utf-8', { fatal: true }).decode(fromB64u(header));
    } catch {
      licenceJson = null;
    }
  }
  if (!licenceJson) {
    log(401);
    return fail(401, 'licence_invalid', 'No licence was sent');
  }
  if (settings.licenceKeys.length === 0) {
    log(401);
    return fail(401, 'licence_invalid', 'This server has no licence key configured');
  }
  const v = verifyLicenceOnce(licenceJson, settings.licenceKeys, {
    allowTestLicence: settings.allowTestLicence,
  });
  if (!v.ok) {
    log(401);
    return fail(401, 'licence_invalid', v.detail);
  }
  // The public test licence is shared by every tester: split its tenants by sync key id, so no
  // tester can pin the key of a tenant others use.
  const isTest = v.keyId === TEST_KEY_ID;
  const kid = request.headers.get(SYNC_KID_HEADER);
  if (isTest && (kid === null || !KID_RE.test(kid))) {
    log(400);
    return fail(400, 'invalid_request', 'A test licence needs the sync key id');
  }

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: request.headers,
  };
  if (request.method === 'POST' || request.method === 'PUT') {
    init.body = request.body;
    init.duplex = 'half';
  }
  const declared = request.headers.get('content-length');
  const res = await forward(
    routeName(v.licence.licenceId, isTest ? kid : null),
    v.licence.licenceId,
    init,
  );
  log(res.status, declared !== null ? { bytes: Number(declared) } : {});
  return withCors(res, deps.now());
}

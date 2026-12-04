import {
  LICENCE_ID_RE,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  fromB64u,
  type SyncErrorCode,
} from '@dawa/sync';
import { verifyLicence } from '@dawa/licensing';
import type { Env, Settings } from '../env.js';
import { CORS, json } from '../http.js';
import type { Deps } from '../index.js';
import { TENANT_HEADER } from './tenant.js';

function fail(status: number, code: SyncErrorCode, message: string): Response {
  return json(status, { error: { code, message } });
}

function withCors(res: Response): Response {
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

/** Operation → allowed method and body limit. `blob/<key>` is matched separately. */
const OPS: Record<string, { methods: string[]; limit: number }> = {
  push: { methods: ['POST'], limit: SYNC_LIMITS.maxBatchBytes },
  pull: { methods: ['GET'], limit: 0 },
  heads: { methods: ['GET'], limit: 0 },
  ticket: { methods: ['POST'], limit: 0 },
  wait: { methods: ['GET'], limit: 0 },
};

/**
 * Cloud sync's front door (ADR-025). It only routes: the licence signature is checked here (pure,
 * no storage) so that a stranger cannot make Durable Objects spring up for made-up tenants, and a
 * declared length over the limit is refused before anything is read. The tenant's Durable Object
 * then authenticates the request in full (device proof, single-use nonce, revision mark, feature)
 * and reads the body under the limit. Logs hold counts and timings only: never a byte of data, a
 * licence, a device or a pharmacy.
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
  const opName = op.startsWith('blob/') ? 'blob' : op;
  const log = (status: number, extra: Record<string, unknown> = {}) =>
    deps.log({ sync: opName, method: request.method, status, ms: deps.now() - started, ...extra });
  if (!env.SYNC) {
    log(500);
    return fail(500, 'server', 'Cloud sync is not set up yet');
  }

  if (op === 'ws') {
    const t = url.searchParams.get('t') ?? '';
    if (request.method !== 'GET' || !LICENCE_ID_RE.test(t)) {
      return fail(400, 'invalid_request', 'Unknown address');
    }
    const headers = new Headers(request.headers);
    headers.set(TENANT_HEADER, t);
    const stub = env.SYNC.get(env.SYNC.idFromName(`tenant:${t}`));
    const res = await stub.fetch(new Request(request.url, { method: 'GET', headers }));
    log(res.status);
    return withCors(res);
  }

  if (op === 'licence') {
    // The one call without a licence file: the caller is a device the vendor just added. Route by
    // the licence id in the (small) body; the Durable Object checks the device's proof.
    if (request.method !== 'POST') return fail(400, 'invalid_request', 'Unknown address');
    const declared = request.headers.get('content-length');
    if (declared === null || !/^\d{1,4}$/.test(declared) || Number(declared) > 1024) {
      log(413);
      return fail(413, 'too_large', 'The request is too large');
    }
    const text = await request.text();
    let licenceId: unknown;
    try {
      licenceId = (JSON.parse(text) as { licenceId?: unknown }).licenceId;
    } catch {
      licenceId = null;
    }
    if (typeof licenceId !== 'string' || !LICENCE_ID_RE.test(licenceId) || text.length > 1024) {
      return fail(400, 'invalid_request', 'The request is not valid');
    }
    const headers = new Headers(request.headers);
    headers.set(TENANT_HEADER, licenceId);
    const stub = env.SYNC.get(env.SYNC.idFromName(`tenant:${licenceId}`));
    const res = await stub.fetch(new Request(request.url, { method: 'POST', headers, body: text }));
    log(res.status);
    return withCors(res);
  }

  const spec = op.startsWith('blob/')
    ? { methods: ['GET', 'PUT'], limit: request.method === 'PUT' ? SYNC_LIMITS.maxBlobBytes : 0 }
    : OPS[op];
  if (!spec || !spec.methods.includes(request.method)) {
    return fail(400, 'invalid_request', 'Unknown address');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > spec.limit)) {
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
  const v = verifyLicence(licenceJson, settings.licenceKeys, {
    allowTestLicence: settings.allowTestLicence,
  });
  if (!v.ok) {
    log(401);
    return fail(401, 'licence_invalid', v.detail);
  }

  const headers = new Headers(request.headers);
  headers.set(TENANT_HEADER, v.licence.licenceId);
  const init: RequestInit & { duplex?: 'half' } = { method: request.method, headers };
  if (request.method === 'POST' || request.method === 'PUT') {
    init.body = request.body;
    init.duplex = 'half';
  }
  const stub = env.SYNC.get(env.SYNC.idFromName(`tenant:${v.licence.licenceId}`));
  const res = await stub.fetch(new Request(request.url, init));
  log(res.status, declared !== null ? { bytes: Number(declared) } : {});
  return withCors(res);
}

import {
  LINK_MAX_ITEM_BYTES,
  LINK_PATHS,
  LINK_PROOF_PURPOSE,
  LINK_SESSIONS_PER_HOUR,
  SESSION_ID_RE,
  TOKEN_HASH_RE,
  linkCreateBinding,
  type LinkErrorCode,
  type LinkOp,
} from '@dawa/cloud-reading';
import { authenticate } from '../entitlement.js';
import type { Env, Settings } from '../env.js';
import { CORS, json } from '../http.js';
import type { Deps } from '../index.js';

const OPS: ReadonlySet<string> = new Set<LinkOp>([
  'join',
  'items',
  'status',
  'ack',
  'disconnect',
  'ws',
]);
const MAX_CREATE_BYTES = 64 * 1024;
const MAX_HELLO_B64 = 2048;

function fail(status: number, code: LinkErrorCode, message: string): Response {
  return json(status, { error: { code, message } });
}

/** The DO's answer, with the Worker's CORS headers (a WebSocket upgrade is passed through as is). */
function withCors(res: Response): Response {
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

const hourKey = (ms: number): string => String(Math.floor(ms / 3_600_000));

/**
 * The phone link relay's front door (ADR-023). Creating a session needs the PC's licence and device
 * proof; everything after that is authorised by the secrets the Durable Object holds the hashes of.
 * Logs hold counts and timings only: never an item, a barcode, a token, a licence or a pharmacy.
 */
export async function handleLink(
  request: Request,
  env: Env,
  settings: Settings,
  deps: Deps,
): Promise<Response> {
  const url = new URL(request.url);
  const started = deps.now();
  const log = (op: string, status: number, extra: Record<string, unknown> = {}) =>
    deps.log({ link: op, status, ms: deps.now() - started, ...extra });
  if (!env.LINKS) {
    log('unbound', 500);
    return fail(500, 'server', 'The phone link is not set up yet');
  }

  if (url.pathname === LINK_PATHS.create) {
    if (request.method !== 'POST') return fail(400, 'invalid_request', 'Unknown address');
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_CREATE_BYTES) return fail(413, 'too_large', 'The request is too large');
    const text = await request.text();
    if (text.length > MAX_CREATE_BYTES) return fail(413, 'too_large', 'The request is too large');
    let body: { licence?: unknown; sessionId?: unknown; pcTokenHash?: unknown; hello?: unknown };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return fail(400, 'invalid_request', 'The request could not be read');
    }
    if (
      typeof body.sessionId !== 'string' ||
      !SESSION_ID_RE.test(body.sessionId) ||
      typeof body.pcTokenHash !== 'string' ||
      !TOKEN_HASH_RE.test(body.pcTokenHash) ||
      (body.hello !== undefined &&
        body.hello !== null &&
        (typeof body.hello !== 'string' || body.hello.length > MAX_HELLO_B64))
    ) {
      return fail(400, 'invalid_request', 'The request is not valid');
    }
    const nowMs = deps.now();
    const who = await authenticate({
      licenceJson: typeof body.licence === 'string' ? body.licence : null,
      deviceProof: request.headers.get('x-dawa-device'),
      purpose: LINK_PROOF_PURPOSE,
      bind: await linkCreateBinding(text),
      nowMs,
      settings,
      usage: deps.usage,
    });
    if (!who.ok) {
      log('create', who.status, { code: who.code });
      return fail(401, 'licence_invalid', who.message);
    }
    const id = who.licence.licenceId;
    if (
      (await deps.usage.incr(`link:${id}:${hourKey(nowMs)}`, 2 * 3600)) > LINK_SESSIONS_PER_HOUR
    ) {
      log('create', 429);
      return fail(429, 'rate_limited', 'Too many phone links this hour. Try again later.');
    }
    const stub = env.LINKS.get(env.LINKS.idFromName(body.sessionId));
    const res = await stub.fetch(
      new Request('https://link.internal/create', {
        method: 'POST',
        body: JSON.stringify({ pcTokenHash: body.pcTokenHash, hello: body.hello ?? null }),
      }),
    );
    log('create', res.status);
    return withCors(res);
  }

  // /v1/link/<session>/<op>
  const rest = url.pathname.slice(LINK_PATHS.prefix.length).split('/');
  const sessionId = rest[0] ?? '';
  const op = rest[1] ?? '';
  if (rest.length !== 2 || !SESSION_ID_RE.test(sessionId) || !OPS.has(op)) {
    return fail(400, 'invalid_request', 'Unknown address');
  }
  if (op === 'items' && request.method === 'POST') {
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > LINK_MAX_ITEM_BYTES + 64) {
      log('items', 413);
      return fail(413, 'too_large', 'The item is too large');
    }
  }
  const stub = env.LINKS.get(env.LINKS.idFromName(sessionId));
  const res = await stub.fetch(
    new Request(`https://link.internal/${op}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'POST' ? await request.arrayBuffer() : null,
    }),
  );
  if (op !== 'ws') log(op, res.status);
  return withCors(res);
}

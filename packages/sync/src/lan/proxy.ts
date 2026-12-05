/**
 * The hub PC proxies a till's own cloud pushes (ADR-027 §5, LAN5): when only the hub PC has
 * internet, a phone's own `push` (and the `held` lookup a push uses after an overlap) goes over the
 * channel to the hub, and the hub makes the HTTPS call to its own configured cloud origin.
 *
 * - P1: push only. `pull`, `heads`, and every other path is refused here, before anything is sent.
 * - P4: the hub sends only to its own cloud origin, never a URL the phone supplies; only a channel
 *   that already passed its challenge; only a request of this pharmacy, under this sync key, signed
 *   by a device on the licence; and it adds no credentials of its own: exactly the phone's licence,
 *   proof, key id and content type go up.
 * - P5: the hub sees the phone's licence, proof and sealed batches, as it does as a LAN relay.
 *
 * What comes back is the cloud's answer, passed on unchanged in status and body. The phone treats
 * all of it as provisional (P2): a hub can make up any answer.
 */
import {
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_PATHS,
} from '../cloud/protocol.js';

/** A proxied request goes to the hub under this prefix: `/v1/sync/proxy/push`, `.../held?seq=N`. */
export const LAN_PROXY_PREFIX = '/v1/sync/proxy';

/** The only requests proxied (P1), with their method. */
const PROXIED: Readonly<Record<string, 'POST' | 'GET'>> = {
  [SYNC_PATHS.push]: 'POST',
  [SYNC_PATHS.held]: 'GET',
};

/** The headers that go up: the phone's own, nothing the hub adds (P4). */
export const PROXIED_HEADERS = [
  SYNC_LICENCE_HEADER,
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  'content-type',
] as const;

/** An answer larger than this from the cloud is not passed on (a `held` batch is far smaller). */
export const MAX_PROXIED_ANSWER_BYTES = 3 * 1024 * 1024;

/** How long the hub waits for the cloud. */
export const PROXY_TIMEOUT_MS = 30_000;

/**
 * The cloud request a proxied path stands for: the cloud path and query, and its method; null for
 * anything that is not exactly a push or a `held?seq=N` (no other query, no dot segments, no
 * encoded characters: what the phone signed is what goes up).
 */
export function proxiedTarget(
  pathname: string,
  search: string,
): { path: string; pathAndQuery: string; method: 'POST' | 'GET' } | null {
  if (!pathname.startsWith(`${LAN_PROXY_PREFIX}/`)) return null;
  const path = SYNC_PATHS.prefix + pathname.slice(LAN_PROXY_PREFIX.length + 1);
  const method = Object.prototype.hasOwnProperty.call(PROXIED, path) ? PROXIED[path] : undefined;
  if (!method) return null;
  if (path === SYNC_PATHS.push) {
    if (search !== '') return null;
    return { path, pathAndQuery: path, method };
  }
  if (!/^\?seq=[1-9]\d{0,14}$/.test(search)) return null;
  return { path, pathAndQuery: path + search, method };
}

/** The cloud origin a hub proxies to: https only (http only for a test server on this machine). */
export function checkCloudOrigin(baseUrl: string): string {
  const u = new URL(baseUrl);
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('The hub proxies only to an https cloud origin');
  }
  if (u.username || u.password || u.search || u.hash) throw new Error('Not a plain cloud origin');
  return u.origin;
}

export interface CloudProxyOptions {
  /** The pharmacy's cloud origin (the hub PC's own sync base URL). */
  cloudBaseUrl: string;
  /** The hub PC's `fetch` (tests pass a fake cloud). */
  fetch?: (request: Request) => Promise<Response>;
  timeoutMs?: number;
}

/**
 * Sends one checked request to the cloud and passes the answer on (status, JSON body). A cloud
 * that cannot be reached is a 503, so the phone sees "not delivered" and tries again.
 */
export async function forwardToCloud(
  opts: CloudProxyOptions,
  target: { pathAndQuery: string; method: 'POST' | 'GET' },
  headers: Headers,
  body: Uint8Array,
): Promise<Response> {
  const origin = checkCloudOrigin(opts.cloudBaseUrl);
  const up: Record<string, string> = {};
  for (const h of PROXIED_HEADERS) {
    const v = headers.get(h);
    if (v !== null) up[h] = v;
  }
  if (target.method === 'GET') delete up['content-type'];
  const init: RequestInit = {
    method: target.method,
    headers: up,
    signal: AbortSignal.timeout(opts.timeoutMs ?? PROXY_TIMEOUT_MS),
    // The phone's proof is the only credential: no cookies, and no redirect anywhere else.
    credentials: 'omit',
    redirect: 'error',
  };
  if (target.method === 'POST') init.body = body;
  const unreachable = () =>
    new Response(
      JSON.stringify({
        error: { code: 'server', message: 'The PC could not reach the sync server' },
      }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  let res: Response;
  try {
    res = await (opts.fetch ?? ((r: Request) => fetch(r)))(
      new Request(new URL(target.pathAndQuery, origin).toString(), init),
    );
  } catch {
    return unreachable();
  }
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(res, MAX_PROXIED_ANSWER_BYTES);
  } catch {
    return unreachable();
  }
  return new Response(bytes, {
    status: res.status,
    headers: { 'content-type': 'application/json' },
  });
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) throw new Error('too large');
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error('too large');
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

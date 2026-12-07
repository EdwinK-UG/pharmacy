/**
 * A till's side of the hub's cloud proxy (ADR-027 §5, LAN5): a `fetch` for a second cloud
 * transport (same cloud base URL, same licence, same sync key, same relay id as the till's own
 * cloud transport) that sends each request over the channel to the hub instead of to the internet.
 * Only the device's own `push` and `held` go (P1); anything else fails as "unreachable", so the
 * cloud transport sees a network error and nothing is sent.
 *
 * The engine drives that transport with `SyncEngine.pushThrough`, whose acknowledgements are only
 * provisional (P2): the confirmed position moves only on a direct round with the cloud.
 */
import { SYNC_PATHS } from '../cloud/protocol.js';
import { lanBaseUrl } from './hub.js';
import { LAN_PROXY_PREFIX, PROXIED_HEADERS, proxiedTarget } from './proxy.js';
import type { LanConnection } from './webrtc.js';

/** A request the hub does not pass on (P1): the transport takes it as a network failure. */
export class NotProxiedError extends TypeError {
  constructor() {
    super('Only this device’s own changes go through the PC');
    this.name = 'NotProxiedError';
  }
}

export function lanProxyFetch(
  hubDeviceId: string,
  connection: Pick<LanConnection, 'fetch'>,
): (request: Request) => Promise<Response> {
  const base = lanBaseUrl(hubDeviceId);
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(SYNC_PATHS.prefix)) throw new NotProxiedError();
    const proxiedPath = `${LAN_PROXY_PREFIX}/${url.pathname.slice(SYNC_PATHS.prefix.length)}`;
    const target = proxiedTarget(proxiedPath, url.search);
    if (!target || request.method.toUpperCase() !== target.method) throw new NotProxiedError();
    const headers: Record<string, string> = {};
    for (const h of PROXIED_HEADERS) {
      const v = request.headers.get(h);
      if (v !== null) headers[h] = v;
    }
    const init: RequestInit = { method: target.method, headers };
    if (target.method === 'POST') init.body = new Uint8Array(await request.arrayBuffer());
    return connection.fetch(new Request(new URL(proxiedPath + url.search, base).toString(), init));
  };
}

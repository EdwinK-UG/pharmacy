import {
  LINK_JOIN_HEADER,
  LINK_PATHS,
  deriveJoinSecret,
  fromB64u,
  newItemId,
  openHello,
  sealItem,
  type LinkErrorCode,
  type LinkItemHeader,
  type LinkPhoneStatus,
} from '@dawa/cloud-reading';

export class LinkRequestError extends Error {
  constructor(
    readonly code: LinkErrorCode | 'network',
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
  /** The link is over: disconnected by the PC, expired, or never existed. */
  get ended(): boolean {
    return this.code === 'gone' || this.status === 410 || this.status === 404;
  }
}

export interface PhoneClientOptions {
  fetch?: typeof fetch;
  baseUrl: string;
  sessionId: string;
  key: Uint8Array;
  /** The secret that proves "this is the phone that joined"; the relay stores only its hash. */
  token: string;
  canRequest: () => boolean;
}

/** What the phone does with the relay: join, send encrypted items, read its own acknowledgements. */
export class PhoneClient {
  private readonly doFetch: typeof fetch;
  constructor(private readonly o: PhoneClientOptions) {
    this.doFetch = o.fetch ?? ((...a) => fetch(...a));
  }

  private url(op: string): string {
    return `${this.o.baseUrl}${LINK_PATHS.prefix}${this.o.sessionId}/${op}`;
  }

  private async call(op: string, init: RequestInit): Promise<Response> {
    // Joining and sending can finish preparing after the view's link has ended.
    if (!this.o.canRequest()) throw new LinkRequestError('gone', 'This scan link has ended');
    let res: Response;
    try {
      res = await this.doFetch(this.url(op), {
        ...init,
        headers: { ...(init.headers as Record<string, string>), 'x-dawa-link-token': this.o.token },
        credentials: 'omit',
      });
    } catch {
      throw new LinkRequestError('network', 'No connection');
    }
    if (!res.ok) {
      let code: LinkErrorCode = 'server';
      let message = 'The link failed';
      try {
        const body = (await res.json()) as { error?: { code?: LinkErrorCode; message?: string } };
        code = body.error?.code ?? code;
        message = body.error?.message ?? message;
      } catch {
        // Keep the defaults.
      }
      throw new LinkRequestError(code, message, res.status);
    }
    return res;
  }

  /** Joins by proving it has the key (the QR code): the session id alone is not enough. */
  async join(): Promise<number> {
    const secret = await deriveJoinSecret(this.o.key, this.o.sessionId);
    const response = await this.call('join', {
      method: 'POST',
      headers: { [LINK_JOIN_HEADER]: secret },
    });
    const { expiresAt } = (await response.json()) as { expiresAt: number };
    if (!Number.isFinite(expiresAt)) throw new Error('Missing scan link expiry');
    return expiresAt;
  }

  /** The PC's greeting (the pharmacy name) and which of this phone's items the PC has taken. */
  async status(): Promise<{ pharmacy: string | null; acked: string[]; expiresAt: number }> {
    const status = (await (await this.call('status', { method: 'GET' })).json()) as LinkPhoneStatus;
    let pharmacy: string | null = null;
    if (status.hello) {
      try {
        pharmacy = (await openHello(this.o.key, this.o.sessionId, fromB64u(status.hello))).pharmacy;
      } catch {
        // A greeting that does not open with this key is ignored: the link is not from this PC.
      }
    }
    if (!Number.isFinite(status.expiresAt)) throw new Error('Missing scan link expiry');
    return { pharmacy, acked: status.acked, expiresAt: status.expiresAt };
  }

  /** Encrypts on this phone and sends. The same `id` can be retried safely. */
  async send(
    header: Omit<LinkItemHeader, 'id' | 'at'> & { id?: string },
    photo?: Uint8Array,
  ): Promise<string> {
    const id = header.id ?? newItemId();
    const body = await sealItem(
      this.o.key,
      this.o.sessionId,
      { ...header, id, at: Date.now() },
      photo,
    );
    await this.call('items', {
      method: 'POST',
      headers: { 'x-dawa-item': id, 'content-type': 'application/octet-stream' },
      body: body as unknown as BodyInit,
    });
    return id;
  }
}

/** A phone's secret for one link, kept on the phone so a refresh or a reopened tab is the same phone. */
export async function phoneTokenFor(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  sessionId: string,
  make: () => string,
): Promise<string> {
  const k = `dawa-link-phone:${sessionId}`;
  try {
    const have = storage?.getItem(k);
    if (have) return have;
  } catch {
    // No storage: this phone is a new phone on every load.
  }
  const token = make();
  try {
    storage?.setItem(k, token);
  } catch {
    // Same.
  }
  return token;
}

const ADDRESS_KEY = 'dawa-link-phone-address';

/**
 * Reads the link from the address, then takes the session id and key OUT of the visible address
 * (replaceState), so they are not left in the browser history or the address bar. They are kept for
 * this tab only (sessionStorage) so a reload carries on. Opened as `/?link=start` (the installed
 * icon) with nothing stored, there is no link: the phone says to scan again.
 */
export function resolveLinkAddress(
  loc: Pick<Location, 'search' | 'hash' | 'pathname'>,
  store: Pick<Storage, 'getItem' | 'setItem'> | null,
  replace: (url: string) => void,
  parse: (search: string, hash: string) => { sessionId: string; key: Uint8Array } | null,
  encode: (key: Uint8Array) => string,
): { sessionId: string; key: Uint8Array } | null {
  const fromUrl = parse(loc.search, loc.hash);
  if (fromUrl) {
    try {
      store?.setItem(ADDRESS_KEY, JSON.stringify({ s: fromUrl.sessionId, k: encode(fromUrl.key) }));
    } catch {
      // Without storage a reload ends the link: the phone says to scan again.
    }
    replace(`${loc.pathname}?link=start`);
    return fromUrl;
  }
  try {
    const raw = store?.getItem(ADDRESS_KEY);
    if (raw) {
      const { s, k } = JSON.parse(raw) as { s: string; k: string };
      return parse(`?link=${s}`, `#${k}`) ?? null;
    }
  } catch {
    // A damaged note: no link.
  }
  return null;
}

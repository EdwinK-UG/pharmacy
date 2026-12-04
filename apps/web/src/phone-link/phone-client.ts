import {
  LINK_PATHS,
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
    return this.status === 410 || this.status === 404;
  }
}

export interface PhoneClientOptions {
  fetch?: typeof fetch;
  baseUrl: string;
  sessionId: string;
  key: Uint8Array;
  /** The secret that proves "this is the phone that joined"; the relay stores only its hash. */
  token: string;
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

  async join(): Promise<void> {
    await this.call('join', { method: 'POST' });
  }

  /** The PC's greeting (the pharmacy name) and which of this phone's items the PC has taken. */
  async status(): Promise<{ pharmacy: string | null; acked: string[] }> {
    const status = (await (await this.call('status', { method: 'GET' })).json()) as LinkPhoneStatus;
    let pharmacy: string | null = null;
    if (status.hello) {
      try {
        pharmacy = (await openHello(this.o.key, this.o.sessionId, fromB64u(status.hello))).pharmacy;
      } catch {
        // A greeting that does not open with this key is ignored: the link is not from this PC.
      }
    }
    return { pharmacy, acked: status.acked };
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

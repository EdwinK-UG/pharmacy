import {
  LINK_PATHS,
  LINK_PROOF_PURPOSE,
  LINK_SESSION_MS,
  fromB64u,
  joinHashFor,
  linkAddress,
  linkCreateBinding,
  newLinkKey,
  newLinkToken,
  newSessionId,
  openItem,
  sealHello,
  sha256Hex,
  toB64u,
  type LinkPcItem,
} from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import type { CloudIdentity } from '../reading/cloud-client.js';
import type { PhoneItem } from './hub.js';

export type LinkState =
  | { status: 'idle' }
  | { status: 'starting' }
  | {
      status: 'active';
      url: string;
      /** Last count reported by the relay. It measures pairing, independent of connectivity. */
      phones: number | null;
      expiresAt: number;
      /** `ws` = pushed at once; `poll` = checked every few seconds (the socket could not open). */
      transport: 'ws' | 'poll' | 'connecting';
    }
  | { status: 'ending' | 'end-pending'; expiresAt: number }
  | { status: 'ended'; reason: string }
  | { status: 'error'; message: string };

export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export interface PcLinkDeps {
  fetch: typeof fetch;
  makeSocket: ((url: string) => SocketLike) | null;
  baseUrl: string;
  /** The address phones open (the app's real address, even from the desktop shell). */
  appBase: string;
  now: () => number;
  identity: () => Promise<CloudIdentity | null>;
  pharmacyName: () => string;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** Received, decrypted, checked items. Return nothing; the hub decides what to do. */
  onItem: (item: PhoneItem) => unknown;
  pollMs?: number;
}

const STORE_KEY = 'dawa-phone-link-v1';
/**
 * A barcode that reaches the PC this long after it reached the relay is not typed in (review
 * R4-S3): it waited while the PC slept or was offline, and would land in whatever screen is open,
 * often a till's cart. A scan the person is doing now arrives within a second or two.
 */
export const STALE_BARCODE_MS = 60_000;
const JPEG = (b: Uint8Array): boolean =>
  b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

interface SessionCredentials {
  sessionId: string;
  token: string;
  expiresAt: number;
}

interface Saved extends SessionCredentials {
  key: string;
  /** Item ids already used, so a reload cannot make the relay's replay of one count again. */
  seen?: string[];
  /**
   * The smallest gap seen between this PC's clock and the relay's stamp on an item (or on the
   * session's opening). A fresh item arrives at about this gap, so an item's age is its own gap
   * minus this one: a PC clock set minutes wrong does not make every scan look old.
   */
  lag?: number;
}

interface PendingEnd extends SessionCredentials {
  kind: 'disconnect';
}

/**
 * The PC end of the phone link (ADR-023): opens the session with the licence and device proof,
 * shows the address for the QR code, listens for the phone's items (WebSocket, or polling when a
 * socket cannot open), decrypts them here (a damaged or forged one is dropped, never used), hands
 * good ones to `onItem` and tells the relay to delete them.
 */
export class PcLink {
  private state: LinkState = { status: 'idle' };
  private listeners = new Set<() => void>();
  private session: Saved | null = null;
  private pendingEnd: PendingEnd | null = null;
  private socket: SocketLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seen = new Set<string>();
  private emptyPolls = 0;
  private failures = 0;
  private generation = 0;
  /** Items that failed to decrypt or were not valid, since this session began (for tests and the UI). */
  rejected = 0;
  /** Barcodes not typed in because they arrived too late, since this session began. */
  staleBarcodes = 0;
  private staleListeners = new Set<(count: number) => void>();
  private staleWaiting = 0;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: PcLinkDeps) {}

  getState = (): LinkState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  /**
   * Hears how many old barcodes were not typed in. A burst (a queue let go after the PC woke)
   * is told once, as one count.
   */
  onStaleBarcodes(fn: (count: number) => void): () => void {
    this.staleListeners.add(fn);
    return () => this.staleListeners.delete(fn);
  }

  private set(s: LinkState): void {
    this.state = s;
    for (const l of this.listeners) l();
  }

  private url(op: string): string {
    return `${this.d.baseUrl}${LINK_PATHS.prefix}${this.session?.sessionId ?? ''}/${op}`;
  }

  /** Opens a new session (replacing any current one) and starts listening. */
  async start(): Promise<void> {
    if (this.state.status === 'starting') return;
    if (this.pendingEnd && this.pendingEnd.expiresAt > this.d.now()) return;
    this.stopReceiving();
    this.forgetLink();
    this.set({ status: 'starting' });
    const identity = await this.d.identity().catch(() => null);
    if (!identity) {
      this.set({
        status: 'error',
        message: 'This computer has no licence, so it cannot link a phone.',
      });
      return;
    }
    const sessionId = newSessionId();
    const token = newLinkToken();
    const key = newLinkKey();
    const hello = toB64u(await sealHello(key, sessionId, { pharmacy: this.d.pharmacyName() }));
    const body = JSON.stringify({
      licence: identity.licenceJson,
      sessionId,
      pcTokenHash: await sha256Hex(token),
      joinHash: await joinHashFor(key, sessionId),
      hello,
    });
    const proof = createDeviceProof({
      deviceId: identity.deviceId,
      secretKeyHex: identity.deviceSecretKeyHex,
      licenceId: identity.licenceId,
      purpose: LINK_PROOF_PURPOSE,
      nowMs: this.d.now(),
      bind: await linkCreateBinding(body),
    });
    let res: Response;
    try {
      res = await this.d.fetch(`${this.d.baseUrl}${LINK_PATHS.create}`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'x-dawa-device': proof },
        credentials: 'omit',
      });
    } catch {
      this.set({
        status: 'error',
        message: 'Could not reach the internet. The phone link needs a connection.',
      });
      return;
    }
    if (!res.ok) {
      let message = 'The phone link could not be opened.';
      try {
        message =
          ((await res.json()) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        // Keep the default.
      }
      this.set({ status: 'error', message });
      return;
    }
    const { expiresAt } = (await res.json()) as { expiresAt: number };
    this.session = { sessionId, token, key: toB64u(key), expiresAt };
    // The relay set the expiry from its own clock when it opened the session, just now.
    const opened = expiresAt - LINK_SESSION_MS;
    if (Number.isFinite(opened)) this.session.lag = this.d.now() - opened;
    this.save();
    this.begin(key);
  }

  /** After a page reload: carry on with the session this tab already opened, if it is still good. */
  resume(): void {
    if (this.session || this.pendingEnd || this.state.status === 'starting') return;
    try {
      const raw = this.d.storage?.getItem(STORE_KEY);
      if (!raw) return;
      const s = JSON.parse(raw) as Saved | PendingEnd;
      if (
        typeof s.sessionId !== 'string' ||
        typeof s.token !== 'string' ||
        !Number.isFinite(s.expiresAt)
      )
        return;
      if (this.d.now() >= s.expiresAt) {
        this.d.storage?.removeItem(STORE_KEY);
        return;
      }
      if ('kind' in s && s.kind === 'disconnect') {
        this.pendingEnd = s;
        this.set({ status: 'end-pending', expiresAt: s.expiresAt });
        return;
      }
      if (!('key' in s) || typeof s.key !== 'string') return;
      this.session = s;
      this.begin(fromB64u(s.key));
    } catch {
      // A damaged note: start fresh next time.
    }
  }

  private rememberSeen(): void {
    if (!this.session) return;
    this.session.seen = [...this.seen].slice(-200);
    this.save();
  }

  private save(link: Saved | PendingEnd | null = this.session): void {
    try {
      if (link) this.d.storage?.setItem(STORE_KEY, JSON.stringify(link));
    } catch {
      // If the pending end cannot be saved, discard the old active record before a reload.
      if (link && 'kind' in link) this.removeSavedLink();
    }
  }

  private begin(key: Uint8Array): void {
    const s = this.session;
    if (!s) return;
    this.generation += 1;
    this.seen = new Set(s.seen ?? []);
    this.failures = 0;
    this.rejected = 0;
    this.staleBarcodes = 0;
    this.set({
      status: 'active',
      url: linkAddress(this.d.appBase, s.sessionId, key),
      phones: null,
      expiresAt: s.expiresAt,
      transport: 'connecting',
    });
    this.connect();
  }

  private patch(p: Partial<Extract<LinkState, { status: 'active' }>>): void {
    if (this.state.status === 'active') this.set({ ...this.state, ...p });
  }

  private end(reason: string): void {
    this.stopReceiving();
    this.forgetLink();
    this.set({ status: 'ended', reason });
  }

  private stopReceiving(): void {
    this.generation += 1;
    this.closeSocket();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.session = null;
  }

  private forgetLink(): void {
    this.pendingEnd = null;
    this.removeSavedLink();
  }

  private removeSavedLink(): void {
    try {
      this.d.storage?.removeItem(STORE_KEY);
    } catch {
      // Nothing to remove.
    }
  }

  private closeSocket(): void {
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // Already closed.
      }
    }
  }

  private connect(): void {
    const gen = this.generation;
    if (!this.session) return;
    if (!this.d.makeSocket || this.failures >= 2) {
      this.patch({ transport: 'poll' });
      void this.poll(gen);
      // Try the socket again now and then: polling is the fallback, not the plan.
      if (this.d.makeSocket) this.retrySocketLater(gen);
      return;
    }
    let opened = false;
    let ws: SocketLike;
    try {
      ws = this.d.makeSocket(this.url('ws').replace(/^http/, 'ws'));
    } catch {
      this.failures += 1;
      this.connect();
      return;
    }
    this.socket = ws;
    ws.onopen = () => {
      // The relay removes acknowledged items. Reopen from the remaining queue after a lost reply.
      ws.send(JSON.stringify({ op: 'auth', token: this.session?.token, after: 0 }));
    };
    ws.onmessage = (e) => {
      if (gen !== this.generation) return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(String(e.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (m['op'] === 'ready') {
        opened = true;
        this.failures = 0;
      }
      if (m['op'] === 'ready' || m['op'] === 'phones') {
        const phones = m['phones'];
        this.patch({
          ...(m['op'] === 'ready' ? { transport: 'ws' as const } : {}),
          ...(typeof phones === 'number' && Number.isInteger(phones) && phones >= 0
            ? { phones }
            : {}),
        });
      } else if (m['op'] === 'item') {
        void this.take(m as unknown as LinkPcItem)
          .then((id) => {
            if (id && this.socket === ws) ws.send(JSON.stringify({ op: 'ack', ids: [id] }));
          })
          .catch(() => {
            // A closed socket leaves the item in the relay's queue for the next connection.
          });
      } else if (m['op'] === 'gone') {
        this.end('The phone link was disconnected or has expired.');
      } else if (m['op'] === 'error') {
        if (m['code'] === 'gone' || m['code'] === 'not_found' || m['code'] === 'unauthorized') {
          this.end('The phone link was disconnected or has expired.');
        }
      }
    };
    const lost = () => {
      if (gen !== this.generation) return;
      this.socket = null;
      if (!opened) this.failures += 1;
      this.patch({ transport: 'connecting' });
      const wait = Math.min(15_000, 300 * 2 ** Math.min(this.failures, 6));
      this.timer = setTimeout(
        () => {
          if (gen === this.generation) this.connect();
        },
        opened ? 500 : wait,
      );
    };
    ws.onclose = lost;
    ws.onerror = () => undefined;
  }

  private retrySocketLater(gen: number): void {
    this.timer = setTimeout(() => {
      if (gen !== this.generation) return;
      this.failures = 0;
      this.closeSocket();
      this.connect();
    }, 60_000);
  }

  private async poll(gen: number): Promise<void> {
    if (gen !== this.generation || !this.session) return;
    try {
      // Fetch the pending queue so a failed acknowledgement is offered again on the next poll.
      const res = await this.d.fetch(`${this.url('items')}?after=0`, {
        headers: { 'x-dawa-link-token': this.session.token },
        credentials: 'omit',
      });
      if (gen !== this.generation) return;
      if (res.status === 410 || res.status === 404 || res.status === 401) {
        this.end('The phone link was disconnected or has expired.');
        return;
      }
      if (res.ok) {
        const body = (await res.json()) as { items: LinkPcItem[]; phones: number };
        if (gen !== this.generation) return;
        if (Number.isInteger(body.phones) && body.phones >= 0) this.patch({ phones: body.phones });
        const ids: string[] = [];
        for (const item of body.items) {
          if (gen !== this.generation) return;
          const id = await this.take(item);
          if (id) ids.push(id);
        }
        if (gen !== this.generation) return;
        const acknowledged = ids.length > 0 && (await this.ackHttp(ids));
        if (gen !== this.generation) return;
        if (acknowledged) {
          // More may be waiting: ask again at once, and stay quick for a while.
          this.emptyPolls = 0;
          this.timer = setTimeout(() => void this.poll(gen), 50);
          return;
        }
        this.emptyPolls += 1;
      }
    } catch {
      // Offline for a moment: try again below.
    }
    if (gen === this.generation)
      this.timer = setTimeout(() => void this.poll(gen), this.pollDelay());
  }

  /**
   * Polling is the fallback, and every poll is a request on the free plan: quick (3 s) while things
   * are happening or the panel was just opened, slowing to 10 s when nothing has come for a while.
   */
  private pollDelay(): number {
    const base = this.d.pollMs ?? 3000;
    if (this.emptyPolls < 20) return base;
    return Math.max(base, 10_000);
  }

  /** Called when the panel is opened: someone is about to use the phone, so poll quickly again. */
  boost(): void {
    this.emptyPolls = 0;
  }

  private async ackHttp(ids: string[]): Promise<boolean> {
    const session = this.session;
    if (!session) return false;
    const remaining = session.expiresAt - this.d.now();
    if (remaining <= 0) return false;
    try {
      const response = await this.d.fetch(this.url('ack'), {
        method: 'POST',
        headers: { 'x-dawa-link-token': session.token, 'content-type': 'application/json' },
        body: JSON.stringify({ ids }),
        credentials: 'omit',
        signal: AbortSignal.timeout(Math.min(remaining, 10_000)),
      });
      return response.ok;
    } catch {
      // The item stays on the relay and is offered again; it is ignored here as already seen.
      return false;
    }
  }

  /** Opens one item, drops it if it is not genuine, hands a good one on, and asks to delete it. */
  private async take(raw: LinkPcItem): Promise<string | undefined> {
    const s = this.session;
    if (!s) return;
    if (this.seen.has(raw.id)) return raw.id;
    try {
      const { header, payload } = await openItem(fromB64u(s.key), s.sessionId, fromB64u(raw.data));
      if (this.session !== s) return;
      if (this.seen.has(raw.id)) return raw.id;
      this.seen.add(raw.id);
      this.rememberSeen();
      // The relay-visible id must be the sealed id: an item cannot be replayed under another id.
      if (header.id !== raw.id) throw new Error('id mismatch');
      const age = this.ageOf(s, raw.at);
      if (header.kind === 'barcode') {
        // Deleted from the relay like any other item, but never typed into a screen.
        if (age > STALE_BARCODE_MS) this.staleBarcode();
        else void this.d.onItem({ kind: 'barcode', text: header.text ?? '' });
      } else {
        if (!JPEG(payload)) throw new Error('not a jpeg');
        const file = new File([payload as BlobPart], `phone-${header.kind}.jpg`, {
          type: 'image/jpeg',
        });
        void this.d.onItem(
          header.kind === 'invoice'
            ? {
                kind: 'invoice',
                file,
                ...(header.set !== undefined ? { set: header.set } : {}),
                ...(header.page !== undefined ? { page: header.page } : {}),
              }
            : { kind: 'pack', file },
        );
      }
    } catch {
      if (this.session === s) this.rejected += 1;
    }
    if (this.session === s) return raw.id;
  }

  /**
   * How long ago the relay received an item, measured against the freshest gap seen so far
   * (see `Saved.lag`). Never negative; 0 when the relay gave no time.
   */
  private ageOf(s: Saved, at: number): number {
    if (!Number.isFinite(at)) return 0;
    const lag = this.d.now() - at;
    if (s.lag === undefined || !Number.isFinite(s.lag) || lag < s.lag) {
      s.lag = lag;
      this.save();
    }
    return lag - s.lag;
  }

  private staleBarcode(): void {
    this.staleBarcodes += 1;
    this.staleWaiting += 1;
    this.staleTimer ??= setTimeout(() => {
      const n = this.staleWaiting;
      this.staleWaiting = 0;
      this.staleTimer = null;
      for (const l of this.staleListeners) l(n);
    }, 300);
  }

  /** Stop receiving before asking the relay to close the link. Pending requests can be retried. */
  async disconnect(): Promise<void> {
    if (this.state.status === 'ending') return;
    if (this.session) {
      const { sessionId, token, expiresAt } = this.session;
      this.pendingEnd = { sessionId, token, expiresAt, kind: 'disconnect' };
      this.stopReceiving();
      this.save(this.pendingEnd);
    }
    const pending = this.pendingEnd;
    if (!pending) return;
    const remaining = pending.expiresAt - this.d.now();
    if (remaining <= 0) {
      this.end('The phone scan link has expired.');
      return;
    }
    this.set({ status: 'ending', expiresAt: pending.expiresAt });
    let ended = false;
    try {
      const res = await this.d.fetch(
        `${this.d.baseUrl}${LINK_PATHS.prefix}${pending.sessionId}/disconnect`,
        {
          method: 'POST',
          headers: { 'x-dawa-link-token': pending.token },
          credentials: 'omit',
          signal: AbortSignal.timeout(Math.min(remaining, 10_000)),
        },
      );
      if (res.ok || res.status === 404 || res.status === 410) {
        const body = (await res.json()) as { ok?: boolean; error?: { code?: string } };
        ended =
          (res.ok && body.ok === true) ||
          (res.status === 404 && body.error?.code === 'not_found') ||
          (res.status === 410 && body.error?.code === 'gone');
      }
    } catch {
      // This device already stopped receiving. The panel offers a retry before expiry.
    }
    if (this.pendingEnd !== pending) return;
    if (ended) this.end('The phone scan link has ended.');
    else if (pending.expiresAt <= this.d.now()) this.end('The phone scan link has expired.');
    else this.set({ status: 'end-pending', expiresAt: pending.expiresAt });
  }
}

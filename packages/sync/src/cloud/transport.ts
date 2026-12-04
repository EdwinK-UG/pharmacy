import type { Licence, LicenceDevice } from '@dawa/licensing';
import {
  isChainedSyncOp,
  type ChainedSyncOp,
  type SyncOpEnvelope,
  type SyncTransport,
} from '../index.js';
import {
  SyncCryptoError,
  deriveSyncKeys,
  deviceKeysFrom,
  openBatch,
  openBlob,
  sealBatch,
  sealBlob,
  type DeviceKeyLookup,
  type DeviceProofSigner,
  type SyncKeys,
} from './crypto.js';
import {
  BLOB_KEY_RE,
  CURSOR_RE,
  SYNC_DEVICE_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  SYNC_PROOF_PURPOSE,
  fromB64u,
  syncRequestBinding,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type PushResponse,
  type SyncErrorBody,
  type SyncErrorCode,
} from './protocol.js';

/**
 * The `cloud` sync transport (PLAN §3.4, ADR-025): this device's ops go up as sealed, signed
 * batches to the tenant's Durable Object; other devices' batches come down by cursor. The server
 * holds ciphertext only. Offline, pushed ops wait in a persisted outbox and are retried with
 * backoff; the pull cursor is persisted only when the caller says the ops are applied.
 */

/** Small persistent key-value store (the app backs it with its ledger database or storage). */
export interface SyncStateStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export function memoryStateStore(): SyncStateStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (k) => Promise.resolve(data.get(k) ?? null),
    set: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
  };
}

export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface CloudTransportOptions {
  /** e.g. `https://reader.dawatill.app` (staging: `https://reader-staging.dawatill.app`). */
  baseUrl: string;
  state: SyncStateStore;
  fetch?: (request: Request) => Promise<Response>;
  /** Opens a WebSocket; leave out to use long-polling only. */
  webSocket?: (url: string) => WebSocketLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 0..1, for backoff jitter. */
  random?: () => number;
  /** Attempts per request for network errors, 429 and 5xx (default 5). */
  maxAttempts?: number;
  /** Retry the outbox in the background after a failed flush (default true). */
  autoRetry?: boolean;
}

export interface CloudInit {
  /** The tenant sync key (32 bytes). It never leaves the device except by pairing. */
  syncKey: Uint8Array;
  /** The signed licence file as installed (sent with each request). */
  licenceJson: string;
  /** The same licence, verified and parsed by the app. */
  licence: Pick<Licence, 'licenceId' | 'devices'>;
  /** This device (must be listed in the licence). */
  deviceId: string;
  /** Makes a device proof with this device's key. */
  signer: DeviceProofSigner;
  /** Devices of earlier licence revisions, so batches from a since-removed till still verify. */
  formerDevices?: readonly LicenceDevice[];
  /** Reads this device's own ops after `afterSeq` from the ledger, to fill a gap the server reports. */
  readOwnOps?: (afterSeq: number, limit: number) => Promise<ChainedSyncOp[]>;
}

export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: SyncErrorCode | 'network',
    message: string,
    readonly high?: number,
  ) {
    super(message);
    this.name = 'SyncHttpError';
  }
  get retryable(): boolean {
    return this.code === 'network' || this.status === 429 || this.status >= 500;
  }
}

/** A batch that cannot be opened or verified; `cursor` lets the caller decide to skip it. */
export class SyncBatchError extends Error {
  constructor(
    readonly reason: SyncCryptoError,
    readonly cursor: string,
    readonly before: string,
  ) {
    super(reason.message);
    this.name = 'SyncBatchError';
  }
}

const K = {
  cursor: 'cloud.pullCursor.v1',
  acked: 'cloud.ackedSeq.v1',
  outbox: 'cloud.outbox.v1',
} as const;

/** Plaintext budget per batch, leaving room for JSON, signature, header and tag under 1 MB. */
const BATCH_PLAINTEXT_BUDGET = SYNC_LIMITS.maxBatchBytes - 64 * 1024;

interface Ready {
  keys: SyncKeys;
  licenceHeader: string;
  deviceId: string;
  signer: DeviceProofSigner;
  deviceKey: DeviceKeyLookup;
  readOwnOps?: CloudInit['readOwnOps'];
}

export interface PushResult {
  /** The highest seq of this device the server holds (as a string, per `SyncTransport`). */
  acceptedUpTo: string;
  /** Ops still waiting in the outbox (offline, or the server is busy). */
  queued: number;
}

export class CloudSyncTransport implements SyncTransport {
  readonly kind = 'cloud' as const;
  private ready: Ready | null = null;
  private readonly fetchFn: (request: Request) => Promise<Response>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxAttempts: number;
  private outbox: ChainedSyncOp[] | null = null;
  private acked: number | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryRound = 0;
  private closed = false;

  constructor(private readonly opts: CloudTransportOptions) {
    this.fetchFn = opts.fetch ?? ((r) => fetch(r));
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
  }

  async init(input: CloudInit): Promise<void> {
    if (!input.licence.devices.some((d) => d.deviceId === input.deviceId)) {
      throw new Error('This device is not listed in the licence');
    }
    this.ready = {
      keys: await deriveSyncKeys(input.syncKey, input.licence.licenceId),
      licenceHeader: toB64u(new TextEncoder().encode(input.licenceJson)),
      deviceId: input.deviceId,
      signer: input.signer,
      deviceKey: deviceKeysFrom(input.formerDevices ?? [], input.licence.devices),
      ...(input.readOwnOps ? { readOwnOps: input.readOwnOps } : {}),
    };
    this.closed = false;
  }

  private get r(): Ready {
    if (!this.ready) throw new Error('The cloud transport is not initialised');
    return this.ready;
  }

  /** Runs `fn` after everything queued before it (pushes and flushes never interleave). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  // ---------------------------------------------------------------- requests

  private backoffMs(attempt: number): number {
    const cap = Math.min(30_000, 500 * 2 ** attempt);
    return Math.floor(cap / 2 + (this.random() * cap) / 2);
  }

  /** One signed request (a fresh single-use proof per attempt). Throws `SyncHttpError`. */
  private async once(method: string, pathAndQuery: string, body?: Uint8Array): Promise<Response> {
    const { signer, licenceHeader } = this.r;
    const payload = body ?? new Uint8Array(0);
    const proof = await signer(
      SYNC_PROOF_PURPOSE,
      await syncRequestBinding(method, pathAndQuery, payload),
    );
    const headers: Record<string, string> = {
      [SYNC_LICENCE_HEADER]: licenceHeader,
      [SYNC_DEVICE_HEADER]: proof,
    };
    if (body) headers['content-type'] = 'application/octet-stream';
    let res: Response;
    try {
      const init: RequestInit = { method, headers };
      if (body) init.body = payload;
      res = await this.fetchFn(
        new Request(new URL(pathAndQuery, this.opts.baseUrl).toString(), init),
      );
    } catch {
      throw new SyncHttpError(0, 'network', 'The sync server cannot be reached');
    }
    if (res.ok) return res;
    let err: SyncErrorBody['error'] | undefined;
    try {
      err = ((await res.json()) as SyncErrorBody).error;
    } catch {
      err = undefined;
    }
    throw new SyncHttpError(
      res.status,
      err?.code ?? (res.status >= 500 ? 'server' : 'invalid_request'),
      err?.message ?? `The sync server answered ${String(res.status)}`,
      err?.high,
    );
  }

  /** `once` with retries and backoff for network errors, 429 and 5xx. */
  private async send(method: string, pathAndQuery: string, body?: Uint8Array): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, pathAndQuery, body);
      } catch (e) {
        if (!(e instanceof SyncHttpError) || !e.retryable || attempt + 1 >= this.maxAttempts) {
          throw e;
        }
        if (this.closed) throw e;
        await this.sleep(this.backoffMs(attempt));
      }
    }
  }

  // ---------------------------------------------------------------- push

  private async loadQueue(): Promise<ChainedSyncOp[]> {
    if (this.outbox === null) {
      const raw = await this.opts.state.get(K.outbox);
      this.outbox = raw ? (JSON.parse(raw) as ChainedSyncOp[]) : [];
    }
    if (this.acked === null) {
      const raw = await this.opts.state.get(K.acked);
      this.acked = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
    }
    return this.outbox;
  }

  private async saveQueue(): Promise<void> {
    await this.opts.state.set(K.outbox, JSON.stringify(this.outbox ?? []));
    if (this.acked !== null) await this.opts.state.set(K.acked, String(this.acked));
  }

  /**
   * Queues this device's ops and sends what it can. Resolves once they are on the server or safely
   * queued (offline, server busy); rejects only for what retrying cannot fix (licence refused, a
   * wrong sync key, a gap the transport cannot fill), with the ops still queued.
   */
  push(ops: SyncOpEnvelope[]): Promise<PushResult> {
    const own = ops.map((op) => {
      if (!isChainedSyncOp(op)) throw new Error('Cloud sync needs chained ops');
      if (op.deviceId !== this.r.deviceId) throw new Error("Push only this device's own ops");
      return op;
    });
    return this.serial(async () => {
      const queue = await this.loadQueue();
      const tail = queue[queue.length - 1]?.seq ?? this.acked ?? 0;
      const fresh = [...own].sort((a, b) => a.seq - b.seq).filter((op) => op.seq > tail);
      if (fresh.length > 0) {
        queue.push(...fresh);
        await this.saveQueue();
      }
      return this.flushNow();
    });
  }

  /** Sends whatever is queued now (also run in the background after a failure). */
  flush(): Promise<PushResult> {
    return this.serial(() => this.flushNow());
  }

  private result(): PushResult {
    return { acceptedUpTo: String(this.acked ?? 0), queued: this.outbox?.length ?? 0 };
  }

  private async flushNow(): Promise<PushResult> {
    const queue = await this.loadQueue();
    try {
      if (this.acked === null && queue.length > 0) {
        this.acked = (await this.heads()).devices[this.r.deviceId] ?? 0;
        await this.saveQueue();
      }
      while (queue.length > 0) {
        const acked = this.acked ?? 0;
        let drop = 0;
        while (drop < queue.length && (queue[drop] as ChainedSyncOp).seq <= acked) drop++;
        if (drop > 0) {
          queue.splice(0, drop);
          await this.saveQueue();
          continue;
        }
        const head = queue[0] as ChainedSyncOp;
        if (head.seq > acked + 1) {
          await this.fillGap(queue, acked, head.seq);
          continue;
        }
        const chunk = this.takeChunk(queue);
        const sealed = await sealBatch(this.r.keys, this.r.deviceId, chunk, this.r.signer);
        try {
          const res = (await (
            await this.send('POST', SYNC_PATHS.push, sealed)
          ).json()) as PushResponse;
          this.acked = res.high;
        } catch (e) {
          if (
            e instanceof SyncHttpError &&
            (e.code === 'seq_gap' || e.code === 'seq_overlap') &&
            typeof e.high === 'number'
          ) {
            // The server knows better what it holds (a reply lost on the way, a reinstall).
            this.acked = e.high;
          } else {
            throw e;
          }
        }
        await this.saveQueue();
      }
      this.retryRound = 0;
    } catch (e) {
      if (e instanceof SyncHttpError && e.retryable) {
        this.scheduleRetry();
        return this.result();
      }
      throw e;
    }
    return this.result();
  }

  /** The server lacks ops before the queue's head: read them from the ledger, or give up clearly. */
  private async fillGap(queue: ChainedSyncOp[], acked: number, headSeq: number): Promise<void> {
    const read = this.r.readOwnOps;
    if (!read) {
      throw new SyncHttpError(
        409,
        'seq_gap',
        `The server holds this device's ops up to ${String(acked)}; push from ${String(acked + 1)}`,
        acked,
      );
    }
    const missing = (await read(acked, SYNC_LIMITS.maxOpsPerBatch * 4)).filter(
      (op) => op.seq > acked && op.seq < headSeq && op.deviceId === this.r.deviceId,
    );
    if (missing.length === 0 || missing[0]?.seq !== acked + 1) {
      throw new SyncHttpError(409, 'seq_gap', 'The ledger cannot fill the gap', acked);
    }
    queue.unshift(...missing);
    await this.saveQueue();
  }

  private takeChunk(queue: readonly ChainedSyncOp[]): ChainedSyncOp[] {
    const out: ChainedSyncOp[] = [];
    let bytes = 0;
    for (const op of queue) {
      const size = new TextEncoder().encode(JSON.stringify(op)).length + 1;
      if (
        out.length > 0 &&
        (bytes + size > BATCH_PLAINTEXT_BUDGET || out.length >= SYNC_LIMITS.maxOpsPerBatch)
      ) {
        break;
      }
      if (size > BATCH_PLAINTEXT_BUDGET) {
        throw new SyncHttpError(413, 'too_large', `Op ${op.id} is too large to sync`);
      }
      out.push(op);
      bytes += size;
      // Keep only a contiguous run.
      const next = queue[out.length];
      if (next && next.seq !== op.seq + 1) break;
    }
    return out;
  }

  private scheduleRetry(): void {
    if (this.opts.autoRetry === false || this.closed || this.retryTimer) return;
    const delay = this.backoffMs(Math.min(this.retryRound++, 7)) * 2;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush().catch(() => undefined);
    }, delay);
  }

  // ---------------------------------------------------------------- pull

  /**
   * Other devices' ops after `cursor`, page by page, oldest first. Each page is opened and
   * verified before it is yielded. The cursor is NOT saved here: call `commitCursor` once the
   * page's ops are applied, so a crash in between pulls them again (ingest is idempotent).
   */
  async *pull(cursor: string | null): AsyncIterable<{ ops: ChainedSyncOp[]; cursor: string }> {
    let after = cursor ?? '0';
    if (!CURSOR_RE.test(after)) throw new Error('Not a sync cursor');
    for (;;) {
      const res = (await (
        await this.send('GET', `${SYNC_PATHS.pull}?after=${after}`)
      ).json()) as PullResponse;
      const ops: ChainedSyncOp[] = [];
      let before = after;
      for (const b of res.batches) {
        try {
          const opened = await openBatch(this.r.keys, fromB64u(b.data), this.r.deviceKey);
          if (opened.header.d !== b.device) {
            throw new SyncCryptoError('bad_batch', 'The server mislabelled a batch');
          }
          ops.push(...opened.ops);
        } catch (e) {
          if (e instanceof SyncCryptoError) throw new SyncBatchError(e, b.cursor, before);
          throw e;
        }
        before = b.cursor;
      }
      if (res.next !== after || ops.length > 0) yield { ops, cursor: res.next };
      if (!res.more || res.next === after) return;
      after = res.next;
    }
  }

  async savedCursor(): Promise<string | null> {
    return this.opts.state.get(K.cursor);
  }

  /** Records that everything up to `cursor` is applied locally. Never moves backwards. */
  async commitCursor(cursor: string): Promise<void> {
    if (!CURSOR_RE.test(cursor)) throw new Error('Not a sync cursor');
    const prev = await this.savedCursor();
    if (prev !== null && BigInt(prev) >= BigInt(cursor)) return;
    await this.opts.state.set(K.cursor, cursor);
  }

  async heads(): Promise<HeadsResponse> {
    return (await (await this.send('GET', SYNC_PATHS.heads)).json()) as HeadsResponse;
  }

  // ---------------------------------------------------------------- blobs

  async putBlob(key: string, data: Uint8Array): Promise<void> {
    if (!BLOB_KEY_RE.test(key)) throw new Error('Not a valid file name');
    const sealed = await sealBlob(this.r.keys, this.r.deviceId, key, data);
    if (sealed.length > SYNC_LIMITS.maxBlobBytes) throw new Error('The file is too large to sync');
    await this.send('PUT', `${SYNC_PATHS.blob}${key}`, sealed);
  }

  async getBlob(key: string): Promise<Uint8Array> {
    if (!BLOB_KEY_RE.test(key)) throw new Error('Not a valid file name');
    const res = await this.send('GET', `${SYNC_PATHS.blob}${key}`);
    return openBlob(this.r.keys, key, new Uint8Array(await res.arrayBuffer()));
  }

  // ---------------------------------------------------------------- notifications

  /**
   * Calls `onNew(cursor)` whenever another device pushed. Uses a WebSocket (a single-use ticket
   * from an authenticated request, since a browser cannot sign a WebSocket); after repeated
   * failures, or with no WebSocket, it long-polls. The message carries a cursor number only.
   */
  subscribe(onNew: (cursor: string) => void): () => void {
    let stopped = false;
    let socket: WebSocketLike | null = null;
    let failures = 0;
    let last = '0';
    const notify = (cursor: unknown) => {
      if (typeof cursor !== 'string' || !CURSOR_RE.test(cursor)) return;
      if (BigInt(cursor) <= BigInt(last)) return;
      last = cursor;
      onNew(cursor);
    };
    const longPoll = async () => {
      let attempt = 0;
      while (!stopped && !this.closed) {
        try {
          const res = (await (
            await this.once('GET', `${SYNC_PATHS.wait}?after=${last}`)
          ).json()) as { head: string };
          attempt = 0;
          notify(res.head);
        } catch (e) {
          if (e instanceof SyncHttpError && !e.retryable) return;
          await this.sleep(this.backoffMs(Math.min(attempt++, 6)));
        }
      }
    };
    const connect = async () => {
      if (stopped || this.closed) return;
      const factory = this.opts.webSocket;
      if (!factory || failures >= 3) {
        void longPoll();
        return;
      }
      let opened = false;
      try {
        const { ticket } = (await (await this.once('POST', SYNC_PATHS.ticket)).json()) as {
          ticket: string;
        };
        const base = new URL(this.opts.baseUrl);
        base.protocol = base.protocol === 'http:' ? 'ws:' : 'wss:';
        const url = new URL(SYNC_PATHS.ws, base);
        url.searchParams.set('t', this.r.keys.tenant);
        url.searchParams.set('ticket', ticket);
        socket = factory(url.toString());
        socket.onopen = () => {
          opened = true;
          failures = 0;
        };
        socket.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as { op?: unknown; cursor?: unknown };
            if (msg.op === 'new' || msg.op === 'ready') notify(msg.cursor);
          } catch {
            // Ignore anything unreadable.
          }
        };
        socket.onerror = () => undefined;
        socket.onclose = () => {
          socket = null;
          if (stopped) return;
          if (!opened) failures++;
          void this.sleep(this.backoffMs(Math.min(failures, 6))).then(connect);
        };
      } catch (e) {
        if (e instanceof SyncHttpError && !e.retryable) return;
        failures++;
        await this.sleep(this.backoffMs(Math.min(failures, 6)));
        void connect();
      }
    };
    void connect();
    return () => {
      stopped = true;
      try {
        socket?.close(1000, 'bye');
      } catch {
        // Already closed.
      }
    };
  }

  /** Stops background retries (subscriptions are stopped by their own unsubscribe). */
  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}

export function createCloudTransport(opts: CloudTransportOptions): CloudSyncTransport {
  return new CloudSyncTransport(opts);
}

/**
 * The pharmacy's local relay (ADR-027): the same wire contract as the cloud relay (ADR-026) for
 * what a till needs to sync (`push`, `pull`, `held`, `heads`), served by the hub PC to the tills on
 * its own network. It runs in the hub PC's app; the desktop shell carries the requests over WebRTC
 * data channels, and the hub PC's own sync calls it in-process.
 *
 * It stores the sealed batches exactly as the tills sealed them and never opens one. It is NOT
 * trusted for integrity: every till checks every batch itself (AEAD, the author's signature, the
 * chain, removal bounds) with the same transport code as for the cloud. What it checks here keeps
 * junk out of its file and refuses removed devices early: the licence (vendor signature, offline),
 * the request's device proof, the newest licence revision it has seen, the pharmacy's key id, and
 * each device's chain by seq AND hash, like the cloud relay.
 *
 * Offline clocks drift, so the proof's two-minute window (ADR-022) is not applied; a proof nonce is
 * single-use instead (and the WebRTC session's DTLS already prevents replay on the wire).
 */
import {
  CLOUD_SYNC_FEATURE,
  KID_RE,
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  SYNC_PROOF_PURPOSE,
  formatCursor,
  fromB64u,
  parseCursor,
  parseEnvelope,
  syncRequestBinding,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type PulledBatch,
  type PushResponse,
  type SyncErrorCode,
} from '../cloud/protocol.js';
import {
  TEST_KEY_ID,
  TEST_LICENCE_ID,
  evaluateLicence,
  verifyDeviceProof,
  verifyLicence,
  verifyRemovalNotice,
  type Licence,
} from '@dawa/licensing';

/** A device's first batch continues from this hash (ADR-025). */
const GENESIS_HASH = '0'.repeat(64);
/** Batch rows a pull looks at per page (own batches are skipped, so this bounds the work). */
const PULL_SCAN = 256;

/**
 * What the hub needs from its storage: ordered keys and values, and transactions. The desktop app
 * gives it a table in its own SQLite file (never the ledger); tests use `memoryHubStore`.
 */
export interface LanHubStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  /** Keys in order (`reverse`: last first). `start` is inclusive, `end` exclusive. */
  list<T>(options: {
    prefix: string;
    start?: string;
    end?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Map<string, T>>;
  /** Runs `fn` with all its writes committed together or not at all, one at a time. */
  transaction<T>(fn: (tx: LanHubStore) => Promise<T>): Promise<T>;
}

/** Resource bounds (ADR-027 §1): a LAN costs nothing, but a hub PC's disk and CPU are finite. */
export interface LanHubLimits {
  /** Everything the hub stores (sealed batches). */
  maxStoredBytes: number;
  /** Requests per minute from one device, and from all devices together. */
  perDeviceMinute: number;
  perHubMinute: number;
  /** Proof nonces remembered (single use). */
  nonceMemory: number;
}

export const LAN_HUB_LIMITS: LanHubLimits = {
  maxStoredBytes: 512 * 1024 * 1024,
  // A phone downloading a big pharmacy's history pulls a few dozen pages in a minute.
  perDeviceMinute: 240,
  perHubMinute: 1200,
  nonceMemory: 20_000,
};

export interface LanHubOptions {
  store: LanHubStore;
  /** The pharmacy this hub serves (its own licence id). */
  licenceId: string;
  /** The pharmacy's sync key id (`deriveSyncKeys(...).kid`): batches under another key are refused. */
  kid: string;
  /** Vendor public keys the app trusts (hex). */
  trustedKeys: readonly string[];
  /** True only in a TEST build: the public test licence is accepted (ADR-016). */
  allowTestLicence: boolean;
  /**
   * The owners' signed removal notices the hub PC's app holds (verified there, kept in its ledger's
   * `sync_local`). Served with every pull page (each till verifies them itself) and used to refuse
   * the removed key here.
   */
  removalNotices?: () => readonly unknown[];
  /** Called with the new head after a batch is stored (wakes the connected tills). */
  onHead?: (head: string) => void;
  now?: () => number;
  limits?: Partial<LanHubLimits>;
  /** Fresh random hex (tests pass a fixed one). */
  randomHex?: (bytes: number) => string;
}

interface Meta {
  epoch: string;
  /** Number of the newest stored batch. */
  head: number;
  heads: Record<string, number>;
  hashes: Record<string, string>;
  usedBytes: number;
  /** The newest licence revision seen, and that licence (the hub's freshest copy). */
  revision: number;
  licenceJson: string | null;
}

interface BatchRow {
  cursor: number;
  d: string;
  f: number;
  to: number;
  p: string;
  h: string;
  size: number;
  /** The sealed envelope, base64url. */
  data: string;
}

interface RangeRow {
  cursor: number;
  to: number;
  h: string;
}

const pad = (n: number) => String(n).padStart(15, '0');
const batchKey = (epoch: string, n: number) => `b:${epoch}:${pad(n)}`;
const rangeKey = (epoch: string, device: string, f: number) =>
  `r:${epoch}:${device}\u0000${pad(f)}`;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fail(
  status: number,
  code: SyncErrorCode,
  message: string,
  extra: { high?: number; highHash?: string; head?: string; notice?: unknown } = {},
): Response {
  return json(status, { error: { code, message, ...extra } });
}

function defaultRandomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

interface Caller {
  licence: Licence;
  deviceId: string;
  pubKey: string;
  canWrite: boolean;
}

export class LanHub {
  private readonly limits: LanHubLimits;
  private readonly now: () => number;
  private readonly randomHex: (bytes: number) => string;
  private readonly nonces = new Set<string>();
  private minute = -1;
  private hubCount = 0;
  private readonly deviceCount = new Map<string, number>();

  constructor(private readonly opts: LanHubOptions) {
    if (!KID_RE.test(opts.kid)) throw new Error('Not a sync key id');
    this.limits = { ...LAN_HUB_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    this.randomHex = opts.randomHex ?? defaultRandomHex;
  }

  /** One request, as the cloud relay would answer it. Never throws for a bad request. */
  async handle(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch {
      return fail(500, 'server', 'The local relay failed');
    }
  }

  /** The newest licence revision any till showed this hub (the hub PC may install it). */
  async newestLicence(): Promise<string | null> {
    return (await this.meta()).licenceJson;
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const op = url.pathname;
    const method = request.method.toUpperCase();
    const known: Record<string, string> = {
      [SYNC_PATHS.push]: 'POST',
      [SYNC_PATHS.pull]: 'GET',
      [SYNC_PATHS.held]: 'GET',
      [SYNC_PATHS.heads]: 'GET',
    };
    const want = known[op];
    if (!want) return fail(404, 'not_found', 'The local relay does not offer this');
    if (method !== want) return fail(405, 'invalid_request', 'Wrong method');
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > SYNC_LIMITS.maxBatchBytes) return fail(413, 'too_large', 'Too large');
    const body =
      method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
    if (body.length > SYNC_LIMITS.maxBatchBytes) return fail(413, 'too_large', 'Too large');

    const who = await this.authenticate(request, method, url.pathname + url.search, body);
    if (who instanceof Response) return who;
    if (!this.hit(who.deviceId)) {
      return fail(429, 'rate_limited', 'Too many requests to the local relay. Wait a minute.');
    }
    switch (op) {
      case SYNC_PATHS.push:
        if (!who.canWrite) {
          return fail(401, 'licence_invalid', 'The licence is read-only: changes cannot be sent');
        }
        return this.push(who, body);
      case SYNC_PATHS.pull:
        return this.pull(who, url.searchParams);
      case SYNC_PATHS.held:
        return this.held(who, url.searchParams);
      default:
        return json(200, await this.heads());
    }
  }

  /**
   * Who is asking: a vendor-signed licence of THIS pharmacy that includes sync, not older than
   * the newest revision seen, a device it lists that signed this exact request, once. No clock
   * window (offline clocks drift); nonces are single-use instead.
   */
  private async authenticate(
    request: Request,
    method: string,
    pathAndQuery: string,
    body: Uint8Array,
  ): Promise<Caller | Response> {
    const bad = (message: string) => fail(401, 'licence_invalid', message);
    const header = request.headers.get(SYNC_LICENCE_HEADER);
    if (!header || header.length > SYNC_LIMITS.maxLicenceHeaderBytes) {
      return bad('No licence was sent');
    }
    let licenceJson: string;
    try {
      licenceJson = new TextDecoder().decode(fromB64u(header));
    } catch {
      return bad('The licence could not be read');
    }
    const verification = verifyLicence(licenceJson, this.opts.trustedKeys, {
      allowTestLicence: this.opts.allowTestLicence,
    });
    if (!verification.ok) return bad(verification.detail);
    const licence = verification.licence;
    const viaTestKey = verification.keyId === TEST_KEY_ID;
    if (viaTestKey && licence.licenceId !== TEST_LICENCE_ID) {
      return bad('Only the built-in test licence is accepted from the test key');
    }
    if (licence.licenceId !== this.opts.licenceId) {
      return fail(403, 'wrong_tenant', 'This device belongs to another pharmacy');
    }
    if (!viaTestKey && !licence.features.includes(CLOUD_SYNC_FEATURE)) {
      return fail(402, 'not_entitled', 'The licence does not include sync');
    }
    const status = evaluateLicence({ verification, nowMs: this.now() });
    if (!status.canWrite && status.state !== 'read_only') return bad(status.message);

    const proofText = request.headers.get(SYNC_DEVICE_HEADER);
    if (!proofText) return bad('The request is not signed by a device');
    // The proof's own time stands in for "now": the hub checks who signed what, not the clock.
    const ts = Number(proofText.split('.').at(-4));
    const bind = await syncRequestBinding(method, pathAndQuery, body);
    const proof = verifyDeviceProof(proofText, licence, SYNC_PROOF_PURPOSE, ts, bind);
    if (!proof.ok) {
      return bad(
        proof.reason === 'unknown_device'
          ? 'This device is not on the licence'
          : 'The device signature is not valid',
      );
    }
    const nonceKey = `${proof.deviceId}|${proof.nonce}`;
    if (this.nonces.has(nonceKey)) return bad('This request was already used');
    this.nonces.add(nonceKey);
    if (this.nonces.size > this.limits.nonceMemory) {
      const oldest = this.nonces.values().next().value;
      if (oldest !== undefined) this.nonces.delete(oldest);
    }
    if (request.headers.get(SYNC_KID_HEADER) !== this.opts.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    // An older revision than one seen: re-issued since (a device removed). Not for the test key:
    // anyone can sign a test licence with any revision (ADR-026).
    if (!viaTestKey) {
      const stale = await this.opts.store.transaction(async (tx) => {
        const meta = await this.meta(tx);
        if (licence.revision < meta.revision) return true;
        if (licence.revision > meta.revision) {
          await tx.put<Meta>('m', { ...meta, revision: licence.revision, licenceJson });
        }
        return false;
      });
      if (stale) return bad('This device has an old copy of the licence. Load the current one.');
    }
    const pubKey = licence.devices.find((d) => d.deviceId === proof.deviceId)?.pubKey ?? '';
    const notice = this.removalOf(licence, proof.deviceId, pubKey);
    if (notice !== null) {
      return fail(423, 'device_removed', 'The owner removed this device', { notice });
    }
    return {
      licence,
      deviceId: proof.deviceId,
      pubKey,
      canWrite: status.canWrite,
    };
  }

  /** A verified owner's notice that removed this key (the same device id under a new key is not). */
  private removalOf(licence: Licence, deviceId: string, pubKey: string): unknown {
    for (const raw of this.opts.removalNotices?.() ?? []) {
      const v = verifyRemovalNotice(raw, licence);
      if (v.ok && v.notice.deviceId === deviceId && v.notice.pubKey === pubKey) return raw;
    }
    return null;
  }

  private hit(deviceId: string): boolean {
    const minute = Math.floor(this.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.hubCount = 0;
      this.deviceCount.clear();
    }
    const n = (this.deviceCount.get(deviceId) ?? 0) + 1;
    this.deviceCount.set(deviceId, n);
    this.hubCount += 1;
    return n <= this.limits.perDeviceMinute && this.hubCount <= this.limits.perHubMinute;
  }

  private async meta(store: LanHubStore = this.opts.store): Promise<Meta> {
    const m = await store.get<Meta>('m');
    if (m) return m;
    // Created once, in a transaction, so two first requests cannot mint two epochs.
    if (store === this.opts.store) return this.opts.store.transaction((tx) => this.meta(tx));
    const fresh: Meta = {
      epoch: this.randomHex(8),
      head: 0,
      heads: {},
      hashes: {},
      usedBytes: 0,
      revision: 0,
      licenceJson: null,
    };
    await store.put('m', fresh);
    return fresh;
  }

  /** The cloud relay's push rules (ADR-026 "Ordering"), minus quotas the LAN does not need. */
  private async push(who: Caller, bytes: Uint8Array): Promise<Response> {
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'ops') {
      return fail(400, 'invalid_request', 'Not a sealed op batch');
    }
    const h = env.header;
    if (h.t !== this.opts.licenceId) {
      return fail(403, 'wrong_tenant', 'The batch is for another pharmacy');
    }
    if (h.d !== who.deviceId)
      return fail(403, 'wrong_device', 'A device may only send its own ops');
    if (h.kid !== this.opts.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    let stored: string | null = null;
    const res = await this.opts.store.transaction(async (tx): Promise<Response> => {
      const meta = await this.meta(tx);
      const high = meta.heads[h.d] ?? 0;
      const highHash = meta.hashes[h.d];
      const at = { high, ...(highHash !== undefined ? { highHash } : {}) };
      if (h.to <= high) {
        const prior = await tx.get<RangeRow>(rangeKey(meta.epoch, h.d, h.f));
        if (prior && prior.to === h.to) {
          if (prior.h === h.h) {
            const body: PushResponse = {
              cursor: formatCursor(meta.epoch, prior.cursor),
              duplicate: true,
              high,
            };
            return json(200, body);
          }
          return fail(409, 'fork', 'The local relay holds different ops for this range', at);
        }
        return fail(409, 'seq_overlap', 'The local relay already holds some of these ops', at);
      }
      if (h.f > high + 1) return fail(409, 'seq_gap', 'Ops are missing before this batch', at);
      if (h.f <= high) {
        return fail(409, 'seq_overlap', 'The local relay already holds some of these ops', at);
      }
      const expected = high === 0 ? GENESIS_HASH : highHash;
      if (h.p !== expected) {
        return fail(409, 'fork', "This batch does not continue the device's chain", at);
      }
      if (meta.usedBytes + bytes.length > this.limits.maxStoredBytes) {
        return fail(413, 'quota_exceeded', 'The local relay is full. Sync through the cloud.');
      }
      const cursor = meta.head + 1;
      const row: BatchRow = {
        cursor,
        d: h.d,
        f: h.f,
        to: h.to,
        p: h.p,
        h: h.h,
        size: bytes.length,
        data: toB64u(bytes),
      };
      await tx.put(batchKey(meta.epoch, cursor), row);
      await tx.put<RangeRow>(rangeKey(meta.epoch, h.d, h.f), { cursor, to: h.to, h: h.h });
      const next: Meta = {
        ...meta,
        head: cursor,
        heads: { ...meta.heads, [h.d]: h.to },
        hashes: { ...meta.hashes, [h.d]: h.h },
        usedBytes: meta.usedBytes + bytes.length,
      };
      await tx.put('m', next);
      stored = formatCursor(meta.epoch, cursor);
      const body: PushResponse = { cursor: stored, duplicate: false, high: h.to };
      return json(200, body);
    });
    if (stored !== null) this.opts.onHead?.(stored);
    return res;
  }

  private async pull(who: Caller, q: URLSearchParams): Promise<Response> {
    const meta = await this.meta();
    const head = formatCursor(meta.epoch, meta.head);
    const after = parseCursor(q.get('after') ?? '');
    if (after === null) return fail(400, 'invalid_request', 'Bad cursor');
    if ((after.epoch !== null && after.epoch !== meta.epoch) || after.n > meta.head) {
      return fail(409, 'cursor_ahead', 'This cursor is not from this relay', { head });
    }
    const limitText = q.get('limit');
    const limit = limitText !== null && /^\d+$/.test(limitText) ? Number(limitText) : Infinity;
    const ownText = q.get('own');
    const ownAfter = ownText !== null && /^\d+$/.test(ownText) ? Number(ownText) : undefined;
    const onlyOwn = q.get('only') === 'own';
    const removals = [...(this.opts.removalNotices?.() ?? [])];
    const page = (batches: PulledBatch[], next: number, more: boolean): Response => {
      const body: PullResponse = {
        batches,
        next: formatCursor(meta.epoch, next),
        more,
        head,
        ...(removals.length > 0 ? { removals } : {}),
      };
      return json(200, body);
    };
    if (after.n === meta.head) return page([], after.n, false);
    const rows = await this.opts.store.list<BatchRow>({
      prefix: `b:${meta.epoch}:`,
      start: batchKey(meta.epoch, after.n + 1),
      limit: PULL_SCAN,
    });
    const batches: PulledBatch[] = [];
    let bytes = 0;
    let ops = 0;
    let next = after.n;
    let full = false;
    for (const row of rows.values()) {
      if (row.cursor > meta.head) break;
      if (
        batches.length >= SYNC_LIMITS.pullPageBatches ||
        (batches.length > 0 && (bytes + row.size > SYNC_LIMITS.pullPageBytes || ops >= limit))
      ) {
        full = true;
        break;
      }
      next = row.cursor;
      const own = row.d === who.deviceId;
      if (own && (ownAfter === undefined || row.to <= ownAfter)) continue;
      if (!own && onlyOwn) continue;
      batches.push({ cursor: formatCursor(meta.epoch, row.cursor), device: row.d, data: row.data });
      bytes += row.size;
      ops += row.to - row.f + 1;
    }
    return page(batches, next, full || next < meta.head);
  }

  /** The caller's own batch holding `seq` (the overlap check, ADR-026). */
  private async held(who: Caller, q: URLSearchParams): Promise<Response> {
    const seqText = q.get('seq') ?? '';
    if (!/^\d{1,15}$/.test(seqText)) return fail(400, 'invalid_request', 'Bad seq');
    const seq = Number(seqText);
    const meta = await this.meta();
    const rows = await this.opts.store.list<RangeRow>({
      prefix: `r:${meta.epoch}:${who.deviceId}\u0000`,
      end: rangeKey(meta.epoch, who.deviceId, seq + 1),
      reverse: true,
      limit: 1,
    });
    const range = [...rows.values()][0];
    if (!range || range.to < seq || range.cursor > meta.head) return json(200, { batch: null });
    const row = await this.opts.store.get<BatchRow>(batchKey(meta.epoch, range.cursor));
    if (!row) return json(200, { batch: null });
    const batch: PulledBatch = {
      cursor: formatCursor(meta.epoch, row.cursor),
      device: row.d,
      data: row.data,
    };
    return json(200, { batch });
  }

  async heads(): Promise<HeadsResponse> {
    const meta = await this.meta();
    return {
      head: formatCursor(meta.epoch, meta.head),
      epoch: meta.epoch,
      devices: { ...meta.heads },
      hashes: { ...meta.hashes },
      usedBytes: meta.usedBytes,
      quotaBytes: this.limits.maxStoredBytes,
    };
  }
}

/** An in-memory `LanHubStore` (tests; a hub with no disk). Transactions run one at a time. */
export function memoryHubStore(): LanHubStore & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  let queue: Promise<unknown> = Promise.resolve();
  const view = (target: Map<string, unknown>, deleted: Set<string> | null): LanHubStore => ({
    get: <T>(key: string) =>
      Promise.resolve(
        (deleted?.has(key)
          ? undefined
          : (target.get(key) ?? (deleted ? data.get(key) : undefined))) as T | undefined,
      ),
    put: <T>(key: string, value: T) => {
      target.set(key, structuredClone(value));
      deleted?.delete(key);
      return Promise.resolve();
    },
    delete: (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        target.delete(k);
        deleted?.add(k);
      }
      return Promise.resolve();
    },
    list: <T>(o: {
      prefix: string;
      start?: string;
      end?: string;
      reverse?: boolean;
      limit?: number;
    }) => {
      const merged = new Map(deleted ? data : target);
      if (deleted) {
        for (const k of deleted) merged.delete(k);
        for (const [k, v] of target) merged.set(k, v);
      }
      let keys = [...merged.keys()]
        .filter(
          (k) =>
            k.startsWith(o.prefix) &&
            (o.start === undefined || k >= o.start) &&
            (o.end === undefined || k < o.end),
        )
        .sort();
      if (o.reverse) keys.reverse();
      if (o.limit !== undefined) keys = keys.slice(0, o.limit);
      return Promise.resolve(new Map(keys.map((k) => [k, merged.get(k) as T])));
    },
    transaction: () => Promise.reject(new Error('Nested transactions are not supported')),
  });
  const root = view(data, null);
  return {
    data,
    ...root,
    transaction: <T>(fn: (tx: LanHubStore) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const writes = new Map<string, unknown>();
        const deleted = new Set<string>();
        const result = await fn(view(writes, deleted));
        for (const k of deleted) data.delete(k);
        for (const [k, v] of writes) data.set(k, v);
        return result;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

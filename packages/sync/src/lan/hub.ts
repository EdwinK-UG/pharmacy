/**
 * The pharmacy's local relay (ADR-027): the cloud relay's contract (ADR-026) for what a till needs
 * to sync (`push`, `pull`, `held`, `heads`), served by the hub PC to the tills on its own network,
 * plus `POST notices`. It runs in the hub PC's app; the desktop shell carries the requests over
 * WebRTC data channels, and the hub PC's own sync calls it in-process.
 *
 * It stores the sealed batches exactly as the tills sealed them and never opens one. It is NOT
 * trusted for integrity: every till checks every batch itself with the cloud transport's code.
 * What it checks keeps junk out of its file and removed devices out of the tills' view:
 *
 * - **Who asks** (§4): a vendor-signed licence of this pharmacy with sync, not older than the newest
 *   revision seen, a listed device that signed this exact request with the v2 binding: the hub's
 *   relay id and the channel's challenge, purpose `dawa-lan-v1`. No clock window and no nonce
 *   store: a proof is good on its own channel only.
 * - **Chains** by seq and hash, as the cloud; a device pushes only its own batches.
 * - **Removal bounds** (M1, M5): from the newest licence (final) and owners' notices tills present
 *   (provisional until the cloud confirms them); batches past a bound are dropped.
 * - **Erasure** (M2): a record of erased ops, kept outside the file; an erasure starts a new epoch
 *   seeded with the batches that cover no erased op; a batch covering one unmarked is `erased_op`.
 * - **Bounds** (§1): a per-device share, a new epoch when the hub is full, a one-hour loop guard.
 *
 * What must survive the file (the newest licence, the notices, the erased record, the rollover
 * guard) lives in `marks`, which the app keeps in its ledger's device-local `sync_local`.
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
  syncRequestBinding,
  formatCursor,
  fromB64u,
  parseCursor,
  parseEnvelope,
  scrubbedOffsetsOf,
  sha256Hex,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type PulledBatch,
  type PushResponse,
  type SyncErrorCode,
} from '../cloud/protocol.js';
import { relayIdOf } from '../cloud/transport.js';
import {
  LAN_PROXY_PREFIX,
  forwardToCloud,
  proxiedTarget,
  type CloudProxyOptions,
} from './proxy.js';
import {
  TEST_KEY_ID,
  TEST_LICENCE_ID,
  deviceProofTime,
  evaluateLicence,
  verifyDeviceProof,
  verifyLicence,
  verifyRemovalNotice,
  type Licence,
  type RemovalNotice,
} from '@dawa/licensing';

/** A device's first batch continues from this hash (ADR-025). */
const GENESIS_HASH = '0'.repeat(64);
/** Batch rows a pull looks at per page (own batches are skipped, so this bounds the work). */
const PULL_SCAN = 256;
/** Rows copied or deleted per transaction during a rollover. */
const ROLL_PAGE = 128;

/** The proof purpose of a request to a LAN relay (ADR-027 §4). */
export const LAN_PROOF_PURPOSE = 'dawa-lan-v1';
/** The notices endpoint (LAN only). */
export const LAN_NOTICES_PATH = '/v1/sync/notices';

/**
 * What a LAN request's device proof is bound to (v2): the relay's identity and the channel's
 * challenge, then the request. A proof is useless at another relay and on another channel.
 */
export async function lanRequestBinding(
  relayId: string,
  challenge: string,
  method: string,
  pathAndQuery: string,
  body: Uint8Array,
): Promise<string> {
  return sha256Hex(
    `dawa-sync-req-v2\n${relayId}\n${challenge}\n${method.toUpperCase()}\n${pathAndQuery}\n${await sha256Hex(body)}`,
  );
}

/** The base URL of a hub's relay: its own origin, so its `relayId` (and cursor) is its own. */
export function lanBaseUrl(hubDeviceId: string): string {
  return `https://lan-${hubDeviceId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}.dawatill.invalid`;
}

/**
 * What the hub needs from its file: ordered keys and values, and transactions. The desktop app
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

/** Facts that must survive the hub's file (the app keeps them in `sync_local`). */
export interface LanHubMarks {
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
}

export function memoryMarks(): LanHubMarks & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (k) => Promise.resolve(data.get(k) ?? null),
    set: (k, v) => {
      if (v === null) data.delete(k);
      else data.set(k, v);
      return Promise.resolve();
    },
  };
}

/** Resource bounds (ADR-027 §1). */
export interface LanHubLimits {
  /** Everything the hub stores (sealed batches). */
  maxStoredBytes: number;
  /** A device's share is the cap over the licence's devices, at least this. */
  minDeviceShareBytes: number;
  /** Requests per minute from one device, and from all devices together. */
  perDeviceMinute: number;
  perHubMinute: number;
  /** Requests that fail authentication, per channel per minute (counted before the checks). */
  failedPerChannelMinute: number;
  /** `POST notices` per minute per device, and notices per request. */
  noticesPerMinute: number;
  noticesPerRequest: number;
  /** A second rollover within this long stops the hub ("Local network full"). */
  rolloverGuardMs: number;
}

export const LAN_HUB_LIMITS: LanHubLimits = {
  maxStoredBytes: 512 * 1024 * 1024,
  minDeviceShareBytes: 64 * 1024 * 1024,
  perDeviceMinute: 240,
  perHubMinute: 1200,
  failedPerChannelMinute: 20,
  noticesPerMinute: 10,
  noticesPerRequest: 16,
  rolloverGuardMs: 60 * 60_000,
};

export interface LanHubOptions {
  /** The hub's file. */
  store: LanHubStore;
  /** What survives the file. */
  marks: LanHubMarks;
  /** The pharmacy this hub serves (its own licence id), its sync key id, and the hub PC. */
  licenceId: string;
  kid: string;
  hubDeviceId: string;
  /** Vendor public keys the app trusts (hex). */
  trustedKeys: readonly string[];
  /** True only in a TEST build: the public test licence is accepted (ADR-016). */
  allowTestLicence: boolean;
  /** Called with the new head after a batch is stored or the log changed (wakes the tills). */
  onHead?: (head: string) => void;
  now?: () => number;
  limits?: Partial<LanHubLimits>;
  /** Fresh random hex (tests pass a fixed one). */
  randomHex?: (bytes: number) => string;
  /**
   * The hub PC proxies tills' own cloud pushes to this cloud origin (ADR-027 §5, LAN5). Without
   * it, a proxied request is refused as unknown.
   */
  proxy?: CloudProxyOptions;
}

interface Meta {
  epoch: string;
  /** Number of the newest stored batch. */
  head: number;
  heads: Record<string, number>;
  hashes: Record<string, string>;
  usedBytes: number;
  deviceBytes: Record<string, number>;
  /** The sync key id the epoch's batches are sealed under (a rekey starts a new epoch). */
  kid?: string;
}

interface BatchRow {
  cursor: number;
  d: string;
  f: number;
  to: number;
  p: string;
  h: string;
  size: number;
  /** Seqs the sender marked scrubbed. */
  sc: number[];
  /** The sealed envelope, base64url. */
  data: string;
}

interface RangeRow {
  cursor: number;
  to: number;
  h: string;
}

/**
 * A notice the hub holds: final once the cloud confirms it (or the hub PC's own cloud engine saw
 * it). Every verified notice is kept, several per device and key (review M-3): a hostile one
 * presented first never shuts out the real one.
 */
interface HeldNotice {
  notice: RemovalNotice;
  raw: unknown;
  state: 'provisional' | 'final';
}

const keyOf = (n: Pick<RemovalNotice, 'deviceId' | 'pubKey'>) => `${n.deviceId}|${n.pubKey}`;

/**
 * The notice whose bound the hub enforces for each key: the lowest final one, or the lowest
 * provisional one while none is final (M-3).
 */
function effective(held: readonly HeldNotice[]): Map<string, HeldNotice> {
  const out = new Map<string, HeldNotice>();
  for (const h of held) {
    const k = keyOf(h.notice);
    const cur = out.get(k);
    const better =
      !cur ||
      (h.state === 'final' && cur.state !== 'final') ||
      (h.state === cur.state && h.notice.lastSeq < cur.notice.lastSeq);
    if (better) out.set(k, h);
  }
  return out;
}

/** The served order: each key's enforced notice first (a till takes the first per key). */
function servedOrder(held: readonly HeldNotice[]): HeldNotice[] {
  const first = new Set(effective(held).values());
  return [...held].sort((a, b) => Number(first.has(b)) - Number(first.has(a)));
}

const MARK = {
  licence: 'lan.licence',
  notices: 'lan.notices',
  denied: 'lan.notices.denied',
  erased: 'lan.erased',
  rollover: 'lan.rollover',
} as const;

const pad = (n: number) => String(n).padStart(15, '0');
/** A stored batch row's bytes beyond its base64 data (keys, JSON, the range row). */
const ROW_OVERHEAD = 256;
/** Provisional notices kept per device and key (the lowest bounds). */
const NOTICES_PER_KEY = 4;
const batchKey = (epoch: string, n: number) => `b:${epoch}:${pad(n)}`;
// The device id is percent-encoded, so the `/` after it is unambiguous: one device's prefix never
// matches another's ranges. No NUL: the hub file's store compares text keys (M-2).
const rangePrefix = (epoch: string, device: string) => `r:${epoch}:${encodeURIComponent(device)}/`;
const rangeKey = (epoch: string, device: string, f: number) =>
  `${rangePrefix(epoch, device)}${pad(f)}`;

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

/** Ranges of erased seqs per device, merged. */
type ErasedRecord = Record<string, Array<[number, number]>>;

function mergeRanges(list: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [f, t] of sorted) {
    const last = out[out.length - 1];
    if (last && f <= last[1] + 1) last[1] = Math.max(last[1], t);
    else out.push([f, t]);
  }
  return out;
}

function erasedIn(rec: ErasedRecord, device: string, from: number, to: number): number[] {
  const out: number[] = [];
  for (const [f, t] of rec[device] ?? []) {
    for (let s = Math.max(f, from); s <= Math.min(t, to); s++) out.push(s);
  }
  return out;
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
  private readonly relay: Promise<string>;
  private minute = -1;
  private hubCount = 0;
  private readonly deviceCount = new Map<string, number>();
  private readonly noticeCount = new Map<string, number>();
  /** Failed authentications per channel (its challenge) this minute. */
  private readonly failedCount = new Map<string, number>();
  /** Channels (by challenge) that made an authenticated request (bounded, oldest forgotten). */
  /** ... and the device that proved each (review N1: a channel carries that device's requests). */
  private readonly provenChannels = new Map<string, string>();
  /** A rollover in progress: writes wait for it. */
  private rolling: Promise<void> | null = null;

  constructor(private readonly opts: LanHubOptions) {
    if (!KID_RE.test(opts.kid)) throw new Error('Not a sync key id');
    this.limits = { ...LAN_HUB_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    this.randomHex = opts.randomHex ?? defaultRandomHex;
    this.relay = relayIdOf(lanBaseUrl(opts.hubDeviceId), opts.licenceId, opts.kid);
  }

  /** This hub's relay id: what a till's proofs must name. */
  relayId(): Promise<string> {
    return this.relay;
  }

  /** A fresh challenge for a channel that just opened (16 random bytes, hex). */
  newChallenge(): string {
    return this.randomHex(16);
  }

  /**
   * One request on a channel whose challenge is `challenge`, as the cloud relay would answer it.
   * Never throws for a bad request.
   */
  async handle(request: Request, ctx: { challenge: string }): Promise<Response> {
    try {
      // At start, before anything is served: the file is under this key (a rekey starts a new
      // epoch), and a purge cut short (a stop, a crash) is finished.
      await (this.started ??= this.underThisKey()
        .then(() => this.heal())
        .catch((e: unknown) => {
          this.started = null;
          throw e;
        }));
      return await this.route(request, ctx.challenge);
    } catch {
      return fail(500, 'server', 'The local relay failed');
    }
  }

  // ------------------------------------------------------------------ marks (outside the file)

  private async markJson<T>(key: string, fallback: T): Promise<T> {
    const raw = await this.opts.marks.get(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  /** The newest licence any till showed this hub, as installed (bytes) and parsed. */
  async newestLicence(): Promise<{ json: string; licence: Licence } | null> {
    const held = await this.markJson<{ json: string } | null>(MARK.licence, null);
    if (!held) return null;
    const v = verifyLicence(held.json, this.opts.trustedKeys, {
      allowTestLicence: this.opts.allowTestLicence,
    });
    return v.ok ? { json: held.json, licence: v.licence } : null;
  }

  private async heldNotices(): Promise<HeldNotice[]> {
    return this.markJson<HeldNotice[]>(MARK.notices, []);
  }

  /**
   * Whether the channel with this challenge is worth keeping (review SHOULD): `proven` once it made
   * an authenticated request (a listed device's proof); `refused` when its requests keep failing
   * (past `failedPerChannelMinute`); else `unproven`. The app closes a channel that is refused, or
   * still unproven 12 s after it opened, so someone holding only the code cannot keep a slot.
   */
  channelState(challenge: string): 'proven' | 'refused' | 'unproven' {
    if (this.provenChannels.has(challenge)) return 'proven';
    this.tick();
    if ((this.failedCount.get(challenge) ?? 0) >= this.limits.failedPerChannelMinute) {
      return 'refused';
    }
    return 'unproven';
  }

  /** Notices the hub holds that the cloud has not confirmed yet (the app asks the cloud). */
  async provisionalNotices(): Promise<RemovalNotice[]> {
    return (await this.heldNotices()).filter((n) => n.state === 'provisional').map((n) => n.notice);
  }

  /**
   * What the cloud said of ONE notice the hub holds (M5, M-3): `final` (it holds this very
   * notice), or `denied` (it does not: the device is not removed there, or it was removed with
   * another notice, which the app then adds with `addFinalNotice`). A denied notice is dropped
   * and never taken again; the device is served again up to whatever other notice still bounds
   * it (its author pushes what was dropped).
   */
  async confirmNotice(notice: RemovalNotice, outcome: 'final' | 'denied'): Promise<void> {
    const held = await this.heldNotices();
    if (outcome === 'final') {
      const n = held.find((h) => h.notice.sig === notice.sig);
      if (!n || n.state === 'final') return;
      n.state = 'final';
      await this.opts.marks.set(MARK.notices, JSON.stringify(held));
      await this.enforce(n.notice);
      return;
    }
    const denied = await this.markJson<string[]>(MARK.denied, []);
    if (!denied.includes(notice.sig)) denied.push(notice.sig);
    await this.opts.marks.set(MARK.denied, JSON.stringify(denied.slice(-1000)));
    await this.opts.marks.set(
      MARK.notices,
      JSON.stringify(held.filter((n) => n.notice.sig !== notice.sig)),
    );
  }

  /**
   * A notice the hub PC's own cloud engine saw (a global notice, or the cloud's own answer to
   * `removal/status`): final at once (S20). It takes precedence over any provisional notice for
   * that key (M-3). False when it does not verify, or the hub already holds it as final.
   */
  async addFinalNotice(raw: unknown): Promise<boolean> {
    const newest = (await this.newestLicence())?.licence;
    if (!newest) return false;
    const v = verifyRemovalNotice(raw, newest);
    if (!v.ok) return false;
    const held = await this.heldNotices();
    const same = held.find((h) => h.notice.sig === v.notice.sig);
    if (same?.state === 'final') return false;
    if (same) same.state = 'final';
    else held.push({ notice: v.notice, raw, state: 'final' });
    await this.opts.marks.set(MARK.notices, JSON.stringify(held));
    await this.enforce(v.notice);
    return true;
  }

  /** Drops what the hub holds past the bound now enforced for that notice's key. */
  private async enforce(n: Pick<RemovalNotice, 'deviceId' | 'pubKey'>): Promise<void> {
    const e = effective(await this.heldNotices()).get(keyOf(n));
    if (e) await this.applyBound(e.notice.deviceId, e.notice.lastSeq, e.notice.lastHash);
  }

  /** Whether the hub has stopped taking batches (two full-hub rollovers within the guard). */
  async isStopped(): Promise<boolean> {
    return (await this.markJson<{ stopped?: boolean }>(MARK.rollover, {})).stopped === true;
  }

  private keyed: Promise<void> | null = null;

  /**
   * The hub file's batches are sealed under the sync key the hub runs with (ADR-026 key handoff,
   * #128 review N14): a file of another key (the pharmacy's key changed since, and the hub was
   * started again under the new one) cannot be served, so it starts a new, empty epoch. Each till
   * then sends its own chain again under the new key; a till still on the old key gets `wrong_key`.
   * Checked once per hub, before anything reads the file.
   */
  private underThisKey(): Promise<void> {
    // The meta read and the rollover under one lock (review M-4): a rollover finished meanwhile
    // (already under this key) is never followed by a second, empty one.
    this.keyed ??= this.locked(async () => {
      const m = await this.opts.store.get<Meta>('m');
      if (!m || m.kid === this.opts.kid) return;
      await this.rollOver({ seeded: false, reason: 'rekey' });
    }).catch((e: unknown) => {
      this.keyed = null;
      throw e;
    });
    return this.keyed;
  }

  /** The owner starts the local network afresh: an empty file, and batches taken again. */
  async startAfresh(): Promise<void> {
    await this.opts.marks.set(MARK.rollover, JSON.stringify({ stopped: false }));
    await this.rollover({ seeded: false, reason: 'owner' });
  }

  // ------------------------------------------------------------------ requests

  private async route(request: Request, challenge: string): Promise<Response> {
    const url = new URL(request.url);
    const op = url.pathname;
    const method = request.method.toUpperCase();
    if (op.startsWith(`${LAN_PROXY_PREFIX}/`)) return this.proxy(request, url, method, challenge);
    const known: Record<string, string> = {
      [SYNC_PATHS.push]: 'POST',
      [SYNC_PATHS.pull]: 'GET',
      [SYNC_PATHS.held]: 'GET',
      [SYNC_PATHS.heads]: 'GET',
      [LAN_NOTICES_PATH]: 'POST',
    };
    const want = known[op];
    if (!want) return fail(404, 'not_found', 'The local relay does not offer this');
    if (method !== want) return fail(405, 'invalid_request', 'Wrong method');
    const limit = op === LAN_NOTICES_PATH ? 64 * 1024 : SYNC_LIMITS.maxBatchBytes;
    // Where a declared length arrives (not in a webview, which drops it), refuse before reading;
    // the cap after reading always holds.
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > limit) return fail(413, 'too_large', 'Too large');
    const body =
      method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
    if (body.length > limit) return fail(413, 'too_large', 'Too large');

    // A channel whose requests keep failing authentication is refused before the (costly) checks:
    // licence and device signatures are verified only for so many a minute (review SHOULD).
    this.tick();
    if ((this.failedCount.get(challenge) ?? 0) >= this.limits.failedPerChannelMinute) {
      return fail(429, 'rate_limited', 'Too many refused requests. Wait a minute.');
    }
    const who = await this.authenticate(
      request,
      method,
      url.pathname + url.search,
      body,
      challenge,
    );
    if (who instanceof Response) {
      if (who.status === 401 || who.status === 403) {
        if (this.failedCount.size >= 10_000) this.failedCount.clear();
        this.failedCount.set(challenge, (this.failedCount.get(challenge) ?? 0) + 1);
      }
      return who;
    }
    if (!this.provenChannels.has(challenge)) {
      if (this.provenChannels.size >= 4096) {
        const oldest = this.provenChannels.keys().next().value;
        if (oldest !== undefined) this.provenChannels.delete(oldest);
      }
      this.provenChannels.set(challenge, who.deviceId);
    }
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
        // An own overlap check still needs a licence that can push.
        if (!who.canWrite && !url.searchParams.has('device')) {
          return fail(401, 'licence_invalid', 'The licence is read-only: changes cannot be sent');
        }
        return this.held(who, url.searchParams);
      case LAN_NOTICES_PATH:
        return this.takeNotices(who, body);
      default:
        return json(200, await this.heads());
    }
  }

  /**
   * A till's own cloud request, proxied to the hub PC's cloud origin (ADR-027 §5, P1–P5). Checked
   * here before anything goes up: a proxied path the hub allows (push, held), a channel that already
   * passed its challenge, the hub's own pharmacy and sync key, and a cloud proof that verifies for
   * a device on the licence over exactly this request. The hub adds nothing of its own; the cloud
   * then judges the request itself (licence revision, removal, the chain).
   */
  private async proxy(
    request: Request,
    url: URL,
    method: string,
    challenge: string,
  ): Promise<Response> {
    const target = this.opts.proxy ? proxiedTarget(url.pathname, url.search) : null;
    if (!this.opts.proxy || !target) {
      return fail(404, 'not_found', 'The PC does not pass this on');
    }
    if (method !== target.method) return fail(405, 'invalid_request', 'Wrong method');
    // Only a channel that proved itself with a LAN request (P4): an unproven one never reaches out.
    if (!this.provenChannels.has(challenge)) {
      return fail(403, 'licence_invalid', 'Sync with the PC first');
    }
    this.tick();
    if ((this.failedCount.get(challenge) ?? 0) >= this.limits.failedPerChannelMinute) {
      return fail(429, 'rate_limited', 'Too many refused requests. Wait a minute.');
    }
    const limit = SYNC_LIMITS.maxBatchBytes;
    if (Number(request.headers.get('content-length') ?? '0') > limit) {
      return fail(413, 'too_large', 'Too large');
    }
    const body =
      method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
    if (body.length > limit) return fail(413, 'too_large', 'Too large');
    const refused = (status: number, code: SyncErrorCode, message: string) => {
      if (this.failedCount.size >= 10_000) this.failedCount.clear();
      this.failedCount.set(challenge, (this.failedCount.get(challenge) ?? 0) + 1);
      return fail(status, code, message);
    };
    const header = request.headers.get(SYNC_LICENCE_HEADER);
    if (!header || header.length > SYNC_LIMITS.maxLicenceHeaderBytes) {
      return refused(401, 'licence_invalid', 'No licence was sent');
    }
    let licenceJson: string;
    try {
      licenceJson = new TextDecoder().decode(fromB64u(header));
    } catch {
      return refused(401, 'licence_invalid', 'The licence could not be read');
    }
    const verification = verifyLicence(licenceJson, this.opts.trustedKeys, {
      allowTestLicence: this.opts.allowTestLicence,
    });
    if (!verification.ok) return refused(401, 'licence_invalid', verification.detail);
    const licence = verification.licence;
    if (verification.keyId === TEST_KEY_ID && licence.licenceId !== TEST_LICENCE_ID) {
      return refused(401, 'licence_invalid', 'Only the built-in test licence is accepted');
    }
    // No tenant mixing (P4): only this pharmacy, under this sync key.
    if (licence.licenceId !== this.opts.licenceId) {
      return refused(403, 'wrong_tenant', 'This device belongs to another pharmacy');
    }
    if (request.headers.get(SYNC_KID_HEADER) !== this.opts.kid) {
      return refused(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    // The phone's cloud proof over exactly what goes up. Its clock window is the cloud's to judge
    // (the hub's clock may be wrong offline): the proof's own time stands in for "now" here.
    const proofText = request.headers.get(SYNC_DEVICE_HEADER);
    if (!proofText) return refused(401, 'licence_invalid', 'The request is not signed by a device');
    const ts = deviceProofTime(proofText);
    if (ts === null) return refused(401, 'licence_invalid', 'The device signature is not valid');
    const bind = await syncRequestBinding(target.method, target.pathAndQuery, body);
    const proof = verifyDeviceProof(proofText, licence, SYNC_PROOF_PURPOSE, ts, bind);
    if (!proof.ok) {
      return refused(401, 'licence_invalid', 'The device signature is not valid');
    }
    // Only the device that proved this channel has its own pushes passed on over it (review N1): a
    // till cannot pass on another device's signed request it got hold of.
    if (proof.deviceId !== this.provenChannels.get(challenge)) {
      return refused(403, 'wrong_device', 'A device may only send its own changes');
    }
    if (!this.hit(proof.deviceId)) {
      return fail(429, 'rate_limited', 'Too many requests to the local relay. Wait a minute.');
    }
    return forwardToCloud(this.opts.proxy, target, request.headers, body);
  }

  private async authenticate(
    request: Request,
    method: string,
    pathAndQuery: string,
    body: Uint8Array,
    challenge: string,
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
    // Judged by the hub's clock, which may be wrong offline: accepted (ADR-027 §4).
    const status = evaluateLicence({ verification, nowMs: this.now() });
    if (!status.canWrite && status.state !== 'read_only') return bad(status.message);

    const proofText = request.headers.get(SYNC_DEVICE_HEADER);
    if (!proofText) return bad('The request is not signed by a device');
    // No clock window: the proof's own time stands in for "now". Freshness comes from the
    // channel's challenge, which the binding includes.
    const ts = deviceProofTime(proofText);
    if (ts === null) return bad('The device signature is not valid for this local network');
    const bind = await lanRequestBinding(await this.relay, challenge, method, pathAndQuery, body);
    const proof = verifyDeviceProof(proofText, licence, LAN_PROOF_PURPOSE, ts, bind);
    if (!proof.ok) {
      return bad(
        proof.reason === 'unknown_device'
          ? 'This device is not on the licence'
          : 'The device signature is not valid for this local network',
      );
    }
    if (request.headers.get(SYNC_KID_HEADER) !== this.opts.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    // The newest revision, kept outside the file. Not for the test key: anyone can sign a test
    // licence with any revision (ADR-026).
    if (!viaTestKey) {
      const held = await this.markJson<{ revision: number; json: string } | null>(
        MARK.licence,
        null,
      );
      if (held && licence.revision < held.revision) {
        // With the newest revision the hub holds (vendor-signed: the till verifies it before it
        // installs it), so a till that missed it while offline can load it and retry (M-4).
        return json(401, {
          error: {
            code: 'licence_invalid',
            message: 'This device has an old copy of the licence. Load the current one.',
          },
          licence: held.json,
        });
      }
      if (held && licence.revision === held.revision && licenceJson !== held.json) {
        return fail(409, 'revision_conflict', 'Another licence with this revision is in use');
      }
      if (!held || licence.revision > held.revision) {
        await this.opts.marks.set(
          MARK.licence,
          JSON.stringify({ revision: licence.revision, json: licenceJson }),
        );
        // Its removal bounds are final: drop what the hub holds past them.
        for (const r of licence.removed ?? []) {
          if (!licence.devices.some((d) => d.deviceId === r.deviceId && d.pubKey === r.pubKey)) {
            await this.applyBound(r.deviceId, r.lastSeq, r.lastHash);
          }
        }
      }
    } else {
      // TEST builds: the test licence is kept too (its devices give the shares and verify the
      // notices, as in production), but never ordered by revision: anyone can sign one.
      const held = await this.markJson<{ json: string } | null>(MARK.licence, null);
      if (held?.json !== licenceJson) {
        await this.opts.marks.set(
          MARK.licence,
          JSON.stringify({ revision: licence.revision, json: licenceJson }),
        );
      }
    }
    const pubKey = licence.devices.find((d) => d.deviceId === proof.deviceId)?.pubKey ?? '';
    const held = await this.heldNotices();
    const notice = effective(held).get(keyOf({ deviceId: proof.deviceId, pubKey }));
    if (notice) {
      // With the hub's whole current set: tills replace their LAN notices with it (M7).
      const all = servedOrder(held).map((n) => n.raw);
      return json(423, {
        error: {
          code: 'device_removed',
          message: 'Refused on this local network',
          notice: notice.raw,
        },
        removals: all,
      });
    }
    return { licence, deviceId: proof.deviceId, pubKey, canWrite: status.canWrite };
  }

  private hit(deviceId: string): boolean {
    this.tick();
    const n = (this.deviceCount.get(deviceId) ?? 0) + 1;
    this.deviceCount.set(deviceId, n);
    // A device over its own limit is refused before it is counted toward the hub total, and only
    // accepted requests count there: one busy device cannot slow every other device down.
    if (n > this.limits.perDeviceMinute) return false;
    if (this.hubCount >= this.limits.perHubMinute) return false;
    this.hubCount += 1;
    return true;
  }

  private tick(): void {
    const minute = Math.floor(this.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.hubCount = 0;
      this.deviceCount.clear();
      this.noticeCount.clear();
      this.failedCount.clear();
    }
  }

  private async meta(store: LanHubStore = this.opts.store): Promise<Meta> {
    const m = await store.get<Meta>('m');
    if (m) return { ...m, deviceBytes: m.deviceBytes ?? {} };
    // Created once, in a transaction, so two first requests cannot mint two epochs.
    if (store === this.opts.store) return this.opts.store.transaction((tx) => this.meta(tx));
    const fresh: Meta = {
      epoch: this.randomHex(8),
      head: 0,
      heads: {},
      hashes: {},
      usedBytes: 0,
      deviceBytes: {},
      kid: this.opts.kid,
    };
    await store.put('m', fresh);
    return fresh;
  }

  // ------------------------------------------------------------------ push

  private async push(who: Caller, bytes: Uint8Array): Promise<Response> {
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'ops') {
      return fail(400, 'invalid_request', 'Not a sealed op batch');
    }
    const h = env.header;
    if (h.t !== this.opts.licenceId) {
      return fail(403, 'wrong_tenant', 'The batch is for another pharmacy');
    }
    if (h.d !== who.deviceId) {
      return fail(403, 'wrong_device', 'A device may only send its own ops');
    }
    if (h.kid !== this.opts.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    if (this.rolling) await this.rolling;
    const scrubbed = new Set(scrubbedOffsetsOf(h).map((i) => h.f + i));
    const newest = await this.newestLicence();
    const share = Math.max(
      this.limits.minDeviceShareBytes,
      Math.floor(this.limits.maxStoredBytes / Math.max(1, newest?.licence.devices.length ?? 1)),
    );
    let full = false;
    let stored: string | null = null;
    const res = await this.opts.store.transaction(async (tx): Promise<Response> => {
      // A rollover copying the epoch would not see this batch: refused, the till sends it again.
      if (this.rollingOver) {
        return fail(503, 'busy', 'The local network is busy. It tries again shortly.');
      }
      // Read inside the transaction (review SHOULD): an erasure or a stop that lands while this
      // push waits is seen here, so the original of an erased record never enters the file.
      if (await this.isStopped()) {
        return fail(
          413,
          'quota_exceeded',
          'The local network is full. Changes go through the cloud until the owner starts it afresh.',
        );
      }
      // Erased ops (M2): a batch that covers one without marking it scrubbed is refused.
      const erased = await this.markJson<ErasedRecord>(MARK.erased, {});
      if (erasedIn(erased, h.d, h.f, h.to).some((s) => !scrubbed.has(s))) {
        return fail(
          409,
          'erased_op',
          'This batch holds a patient record erased elsewhere. Sync the erasure into this device first.',
        );
      }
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
      if ((meta.deviceBytes[h.d] ?? 0) + bytes.length > share) {
        return fail(
          413,
          'quota_exceeded',
          "This device's share of the local network is used up. Its changes go through the cloud.",
        );
      }
      if (meta.usedBytes + bytes.length > this.limits.maxStoredBytes) {
        full = true;
        return fail(503, 'server', 'The local network is starting afresh. Try again.');
      }
      const cursor = meta.head + 1;
      const data = toB64u(bytes);
      const row: BatchRow = {
        cursor,
        d: h.d,
        f: h.f,
        to: h.to,
        p: h.p,
        h: h.h,
        // What the row takes in the file (base64 in JSON), not the raw bytes: the cap is on disk.
        size: data.length + ROW_OVERHEAD,
        sc: [...scrubbed],
        data,
      };
      await tx.put(batchKey(meta.epoch, cursor), row);
      await tx.put<RangeRow>(rangeKey(meta.epoch, h.d, h.f), { cursor, to: h.to, h: h.h });
      await tx.put<Meta>('m', {
        ...meta,
        head: cursor,
        heads: { ...meta.heads, [h.d]: h.to },
        hashes: { ...meta.hashes, [h.d]: h.h },
        usedBytes: meta.usedBytes + bytes.length,
        deviceBytes: { ...meta.deviceBytes, [h.d]: (meta.deviceBytes[h.d] ?? 0) + bytes.length },
      });
      stored = formatCursor(meta.epoch, cursor);
      const body: PushResponse = { cursor: stored, duplicate: false, high: h.to };
      return json(200, body);
    });
    if (full) {
      // The hub as a whole is full: a new, empty epoch (the tills push again), unless the loop
      // guard stops it. Either way the till retries.
      await this.rollover({ seeded: false, reason: 'full' });
    }
    if (stored !== null) this.opts.onHead?.(stored);
    return res;
  }

  // ------------------------------------------------------------------ pull, held, heads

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
    const notices = servedOrder(await this.heldNotices());
    const newest = await this.markJson<{ json: string } | null>(MARK.licence, null);
    const page = (batches: PulledBatch[], next: number, more: boolean): Response => {
      const body: PullResponse & {
        removalState?: Record<string, 'provisional' | 'final'>;
        licence?: string;
      } = {
        batches,
        next: formatCursor(meta.epoch, next),
        more,
        head,
        // Always the whole set, empty included: tills replace theirs with it (M7); a page
        // without one means "no change".
        removals: notices.map((n) => n.raw),
        // By signature: several notices may name one key (M-3). A label only: never promotes.
        removalState: Object.fromEntries(notices.map((n) => [n.notice.sig, n.state])),
        ...(newest ? { licence: newest.json } : {}),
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
    // Never served, whatever the file holds (defence in depth, review M-3): a batch covering a
    // recorded erased op it does not mark scrubbed ends the page before it.
    const erased = await this.erasedRecord();
    for (const row of rows.values()) {
      if (row.cursor > meta.head) break;
      const sc = new Set(row.sc ?? []);
      if (erasedIn(erased, row.d, row.f, row.to).some((sq) => !sc.has(sq))) {
        return page(batches, next, false);
      }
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
    // Rows dropped (a removal bound) leave holes in the numbering: when the scan found every row
    // left, the cursor moves to the head.
    if (!full && rows.size < PULL_SCAN) next = meta.head;
    return page(batches, next, full || next < meta.head);
  }

  private async held(who: Caller, q: URLSearchParams): Promise<Response> {
    const seqText = q.get('seq') ?? '';
    if (!/^\d{1,15}$/.test(seqText)) return fail(400, 'invalid_request', 'Bad seq');
    const seq = Number(seqText);
    const target = q.get('device');
    if (target !== null) {
      const bound = who.licence.removed?.find((r) => r.deviceId === target);
      if (!bound || seq > bound.lastSeq || who.licence.devices.some((d) => d.deviceId === target)) {
        return fail(400, 'invalid_request', 'No removed history at this position');
      }
    }
    const device = target ?? who.deviceId;
    const meta = await this.meta();
    const reply = (batch: PulledBatch | null) =>
      json(200, {
        batch,
        ...(target === null ? {} : { head: formatCursor(meta.epoch, meta.head) }),
      });
    const rows = await this.opts.store.list<RangeRow>({
      prefix: rangePrefix(meta.epoch, device),
      end: rangeKey(meta.epoch, device, seq + 1),
      reverse: true,
      limit: 1,
    });
    const range = [...rows.values()][0];
    if (!range || range.to < seq || range.cursor > meta.head) return reply(null);
    const row = await this.opts.store.get<BatchRow>(batchKey(meta.epoch, range.cursor));
    if (!row) return reply(null);
    if (target !== null) {
      const scrubbed = new Set(row.sc ?? []);
      const erased = await this.erasedRecord();
      if (erasedIn(erased, device, row.f, row.to).some((sq) => !scrubbed.has(sq))) {
        return reply(null);
      }
    }
    const batch: PulledBatch = {
      cursor: formatCursor(meta.epoch, row.cursor),
      device: row.d,
      data: row.data,
    };
    return reply(batch);
  }

  async heads(): Promise<HeadsResponse> {
    await this.underThisKey();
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

  // ------------------------------------------------------------------ removal (M1, M5)

  /** `POST notices`: owners' removal notices a till holds. Provisional until the cloud confirms. */
  private async takeNotices(who: Caller, body: Uint8Array): Promise<Response> {
    this.tick();
    const n = (this.noticeCount.get(who.deviceId) ?? 0) + 1;
    this.noticeCount.set(who.deviceId, n);
    if (n > this.limits.noticesPerMinute) {
      return fail(429, 'rate_limited', 'Too many notices. Wait a minute.');
    }
    let list: unknown[];
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { notices?: unknown };
      list = Array.isArray(parsed.notices) ? parsed.notices : [];
    } catch {
      return fail(400, 'invalid_request', 'Not a list of notices');
    }
    if (list.length > this.limits.noticesPerRequest) {
      return fail(413, 'too_large', 'Too many notices at once');
    }
    const newest = (await this.newestLicence())?.licence ?? who.licence;
    const denied = new Set(await this.markJson<string[]>(MARK.denied, []));
    const held = await this.heldNotices();
    let accepted = 0;
    for (const raw of list) {
      const v = verifyRemovalNotice(raw, newest);
      if (!v.ok || denied.has(v.notice.sig)) continue;
      // Every verified notice is kept (M-3), provisional until the cloud confirms it; the same
      // one again is not. Bounded: at most this many per key, the highest bounds go first.
      if (held.some((x) => x.notice.sig === v.notice.sig)) continue;
      held.push({ notice: v.notice, raw, state: 'provisional' });
      const same = held
        .filter((x) => keyOf(x.notice) === keyOf(v.notice) && x.state === 'provisional')
        .sort((a, b) => a.notice.lastSeq - b.notice.lastSeq);
      for (const extra of same.slice(NOTICES_PER_KEY)) held.splice(held.indexOf(extra), 1);
      accepted += 1;
      await this.opts.marks.set(MARK.notices, JSON.stringify(held));
      await this.enforce(v.notice);
    }
    return json(200, { accepted });
  }

  /**
   * Drops every batch of `device` that reaches past the bound (a batch straddling it goes whole,
   * as tills refuse it whole; a batch ending at the bound with another hash too), and rewrites
   * the device's head, so no till's pull stops at a batch it would refuse.
   */
  private async applyBound(device: string, lastSeq: number, lastHash: string): Promise<void> {
    // Under the lock: a rollover never copies rows a bound is dropping (M-4 audit).
    return this.locked(() => this.dropPastBound(device, lastSeq, lastHash));
  }

  private async dropPastBound(device: string, lastSeq: number, lastHash: string): Promise<void> {
    let changed = false;
    await this.opts.store.transaction(async (tx) => {
      const meta = await this.meta(tx);
      const ranges = await tx.list<RangeRow>({ prefix: rangePrefix(meta.epoch, device) });
      let head = 0;
      let hash: string | undefined;
      let freed = 0;
      for (const [key, r] of ranges) {
        const past = r.to > lastSeq || (r.to === lastSeq && lastHash !== '' && r.h !== lastHash);
        if (!past) {
          if (r.to > head) {
            head = r.to;
            hash = r.h;
          }
          continue;
        }
        const row = await tx.get<BatchRow>(batchKey(meta.epoch, r.cursor));
        freed += row?.size ?? 0;
        await tx.delete([key, batchKey(meta.epoch, r.cursor)]);
        changed = true;
      }
      if (!changed) return;
      const others = <V>(rec: Record<string, V>) =>
        Object.fromEntries(Object.entries(rec).filter(([d]) => d !== device));
      const heads: Record<string, number> = others(meta.heads);
      const hashes: Record<string, string> = others(meta.hashes);
      if (head > 0) {
        heads[device] = head;
        if (hash !== undefined) hashes[device] = hash;
      }
      await tx.put<Meta>('m', {
        ...meta,
        heads,
        hashes,
        usedBytes: Math.max(0, meta.usedBytes - freed),
        deviceBytes: {
          ...meta.deviceBytes,
          [device]: Math.max(0, (meta.deviceBytes[device] ?? 0) - freed),
        },
      });
    });
    if (changed) {
      const meta = await this.meta();
      this.opts.onHead?.(formatCursor(meta.epoch, meta.head));
    }
  }

  // ------------------------------------------------------------------ erasure (M2) and rollover

  /**
   * The hub PC's ledger learned of erased ops (device, from, to). New ones are added to the record
   * (never dropped) and the hub starts a new epoch, seeded with the batches that cover none.
   */
  async learnErasure(ranges: ReadonlyArray<readonly [string, number, number]>): Promise<void> {
    await this.underThisKey();
    // The record's read, merge and write under the lock: two at once never lose one (M-4 audit).
    await this.locked(async () => {
      const rec = await this.markJson<ErasedRecord>(MARK.erased, {});
      let added = false;
      for (const [device, from, to] of ranges) {
        if (!(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 1 && to >= from)) {
          continue;
        }
        const before = JSON.stringify(rec[device] ?? []);
        rec[device] = mergeRanges([...(rec[device] ?? []), [from, to]]);
        if (JSON.stringify(rec[device]) !== before) added = true;
      }
      if (added) await this.opts.marks.set(MARK.erased, JSON.stringify(rec));
      this.erased = rec;
    });
    // At once: the erased data must be gone (M8). Not counted by the full-hub guard. Also when
    // nothing was added: an earlier purge may have been cut short after the record was kept.
    await this.heal();
  }

  /** The epoch and erasure record last found clean (no other epoch, nothing erased served). */
  private healedFor: string | null = null;
  private started: Promise<void> | null = null;

  /**
   * Finishes any purge cut short (review M-3): a stop or a crash part way through a rollover can
   * leave the record kept but the erased batch still in the current epoch, a half-copied epoch,
   * or the old epoch's rows after the switch. Idempotent; run at start, after each erasure, and on
   * each upkeep: rows of any epoch but the current one are deleted, and a current epoch that still
   * holds a batch covering a recorded erased op it does not mark scrubbed rolls over again.
   */
  async heal(): Promise<void> {
    const dirty = await this.locked(async () => {
      // Read under the lock (review M-4): no rollover can switch the epoch until this is done.
      const m = await this.opts.store.get<Meta>('m');
      if (!m) return false;
      const erased = await this.erasedRecord();
      // A push never adds such a batch (it is refused), and other epochs' rows appear only with a
      // rollover (a new epoch): one clean check per epoch and record is enough.
      const key = `${m.epoch}|${JSON.stringify(erased)}`;
      if (this.healedFor === key) return false;
      for (const kind of ['b', 'r']) {
        for (const range of [{ end: `${kind}:${m.epoch}:` }, { start: `${kind}:${m.epoch};` }]) {
          for (;;) {
            const keys = [
              ...(
                await this.opts.store.list({ prefix: `${kind}:`, ...range, limit: ROLL_PAGE })
              ).keys(),
            ];
            if (keys.length === 0) break;
            await this.opts.store.transaction((tx) => tx.delete(keys));
          }
        }
      }
      const serves = await this.servesErased(m.epoch, erased);
      if (!serves) this.healedFor = key;
      return serves;
    });
    if (dirty) {
      await this.rollover({ seeded: true, reason: 'erasure' });
      return this.heal();
    }
  }

  /** The erasure record, as this hub last read or wrote it (pulls read it on every page). */
  private erased: ErasedRecord | null = null;
  private async erasedRecord(): Promise<ErasedRecord> {
    if (!this.erased) this.erased = await this.markJson<ErasedRecord>(MARK.erased, {});
    return this.erased;
  }

  /** A rollover is copying or switching the epoch: a push now is refused (it would be lost). */
  private rollingOver = false;

  /**
   * Runs `f` as the one holder of the hub's lock (rollovers, `heal`, a removal bound, the erasure
   * record). Taken synchronously after the wait, before any await (review M-4), and released only
   * by its own holder.
   */
  private async locked<T>(f: () => Promise<T>): Promise<T> {
    while (this.rolling) await this.rolling;
    let done: () => void = () => undefined;
    const mine = new Promise<void>((r) => (done = r));
    this.rolling = mine;
    try {
      return await f();
    } finally {
      if (this.rolling === mine) this.rolling = null;
      done();
    }
  }

  /** Whether `epoch` holds a batch covering a recorded erased op it does not mark scrubbed. */
  private async servesErased(epoch: string, erased: ErasedRecord): Promise<boolean> {
    for (const [device, ranges] of Object.entries(erased)) {
      if (ranges.length === 0) continue;
      let start: string | undefined;
      for (;;) {
        const rows = await this.opts.store.list<RangeRow>({
          prefix: rangePrefix(epoch, device),
          ...(start !== undefined ? { start } : {}),
          limit: ROLL_PAGE,
        });
        for (const [k, r] of rows) {
          const f = Number(k.slice(rangePrefix(epoch, device).length));
          const hit = erasedIn(erased, device, f, r.to);
          if (hit.length === 0) continue;
          const row = await this.opts.store.get<BatchRow>(batchKey(epoch, r.cursor));
          const sc = new Set(row?.sc ?? []);
          if (!row || hit.some((sq) => !sc.has(sq))) return true;
        }
        const last = [...rows.keys()].at(-1);
        if (last === undefined || rows.size < ROLL_PAGE) break;
        start = rangeKey(epoch, device, Number(last.slice(rangePrefix(epoch, device).length)) + 1);
      }
    }
    return false;
  }

  /**
   * A new epoch: an empty file, or (`seeded`) the old file's batches that cover no erased op,
   * copied byte for byte in log order, each device's chain up to its first batch that covers one.
   * A full-hub rollover is guarded: a second one within the guard stops the hub instead. An erasure
   * (or the owner) always rolls over, and is not counted (M8). Returns whether it rolled.
   */
  private async rollover(o: {
    seeded: boolean;
    reason: 'full' | 'erasure' | 'owner' | 'rekey';
  }): Promise<boolean> {
    // A full hub that finds a rollover (or another holder) under way does not roll again; an
    // erasure or the owner waits for it, then rolls anyway.
    if (o.reason === 'full' && this.rollingOver) {
      await this.rolling;
      return false;
    }
    // Two rollovers never run at once (each would flip the meta and delete the other's rows).
    return this.locked(() => this.rollOver(o));
  }

  private async rollOver(o: {
    seeded: boolean;
    reason: 'full' | 'erasure' | 'owner' | 'rekey';
  }): Promise<boolean> {
    this.rollingOver = true;
    try {
      // A barrier: a push whose transaction began before this has committed (its batch is in
      // the old epoch, so it is copied); one that begins after is refused (M-4 audit).
      await this.opts.store.transaction(() => Promise.resolve());
      const guard = await this.markJson<{ lastFullAt?: number; stopped?: boolean }>(
        MARK.rollover,
        {},
      );
      const now = this.now();
      if (o.reason === 'full') {
        if (
          guard.lastFullAt !== undefined &&
          now - guard.lastFullAt < this.limits.rolloverGuardMs
        ) {
          await this.opts.marks.set(MARK.rollover, JSON.stringify({ ...guard, stopped: true }));
          return false;
        }
        await this.opts.marks.set(
          MARK.rollover,
          JSON.stringify({ ...guard, lastFullAt: now, stopped: false }),
        );
      }
      const old = await this.meta();
      const epoch = this.randomHex(8);
      const erased = await this.markJson<ErasedRecord>(MARK.erased, {});
      const fresh: Meta = {
        epoch,
        head: 0,
        heads: {},
        hashes: {},
        usedBytes: 0,
        deviceBytes: {},
        kid: this.opts.kid,
      };
      const blocked = new Set<string>();
      if (o.seeded) {
        let start = batchKey(old.epoch, 1);
        for (;;) {
          const rows = await this.opts.store.list<BatchRow>({
            prefix: `b:${old.epoch}:`,
            start,
            limit: ROLL_PAGE,
          });
          if (rows.size === 0) break;
          await this.opts.store.transaction(async (tx) => {
            for (const row of rows.values()) {
              if (row.cursor > old.head || blocked.has(row.d)) continue;
              const sc = new Set(row.sc ?? []);
              if (erasedIn(erased, row.d, row.f, row.to).some((s) => !sc.has(s))) {
                blocked.add(row.d);
                continue;
              }
              const cursor = fresh.head + 1;
              await tx.put(batchKey(epoch, cursor), { ...row, cursor });
              await tx.put<RangeRow>(rangeKey(epoch, row.d, row.f), {
                cursor,
                to: row.to,
                h: row.h,
              });
              fresh.head = cursor;
              fresh.heads[row.d] = row.to;
              fresh.hashes[row.d] = row.h;
              fresh.usedBytes += row.size;
              fresh.deviceBytes[row.d] = (fresh.deviceBytes[row.d] ?? 0) + row.size;
            }
          });
          const last = [...rows.values()].at(-1);
          if (!last || rows.size < ROLL_PAGE) break;
          start = batchKey(old.epoch, last.cursor + 1);
        }
      }
      // The flip: from now on readers see the new epoch (their cursors get `cursor_ahead`).
      await this.opts.store.transaction(async (tx) => {
        await tx.put<Meta>('m', fresh);
      });
      // The old epoch's rows go, a page at a time.
      for (const prefix of [`b:${old.epoch}:`, `r:${old.epoch}:`]) {
        for (;;) {
          const keys = [...(await this.opts.store.list({ prefix, limit: ROLL_PAGE })).keys()];
          if (keys.length === 0) break;
          await this.opts.store.transaction((tx) => tx.delete(keys));
        }
      }
      this.opts.onHead?.(formatCursor(epoch, fresh.head));
      return true;
    } finally {
      this.rollingOver = false;
    }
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

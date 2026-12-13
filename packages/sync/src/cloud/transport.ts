import {
  canonicalJson,
  computeOpHash,
  isScrubPlaceholder,
  OP_SCHEMA_VERSION,
  PatientErasedPayloadSchema,
} from '@dawa/core';
import type { SyncBlock } from '../engine.js';
import {
  TEST_LICENCE_ID,
  verifyRemovalNotice,
  type Licence,
  type LicenceDevice,
  type LicenceRemovedDevice,
  type RemovalAsk,
  type RemovalNotice,
  type PharmacyReset,
  type PharmacyHistoryReset,
  verifiedHistoryReset,
  type RemovalRequest,
} from '@dawa/licensing';
import {
  isChainedSyncOp,
  type ChainedSyncOp,
  type RelayPullResult,
  type SyncOpEnvelope,
  type SyncTransport,
} from '../index.js';
import {
  BatchTooLargeError,
  SyncCryptoError,
  deriveSyncKeys,
  deviceKeysFrom,
  openBatch,
  openBlob,
  sealBatch,
  sealBlob,
  sealFitting,
  sealSegment,
  type Attestation,
  type DeviceKeyLookup,
  type DeviceProofSigner,
  type OpenedBlob,
  type ScrubbedCheck,
  type SyncKeys,
} from './crypto.js';
import {
  MAX_RELAY_CLOCK_OFFSET_MS,
  MAX_REKEY_CHAIN,
  buildRekey,
  openRekey,
  verifyRekeyChain,
  type KeyAgreement,
  type RekeyMessage,
  type RekeyRefusal,
} from './rekey.js';
import {
  COMPACTION_LOCK,
  CompactionRunningError,
  memoryPartSpool,
  singleFlight,
  type PartSpool,
} from './spool.js';
import {
  GENESIS_HASH,
  HISTORY_OP_LIMIT,
  HistoryState,
  historyRetry,
  type HistoryEraseTarget,
} from './history-state.js';
import {
  BLOB_KEY_RE,
  CURSOR_RE,
  KID_RE,
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_LICENCE_PURPOSE,
  SYNC_LIMITS,
  SYNC_PATHS,
  SYNC_PROOF_PURPOSE,
  beaconKeyFor,
  cursorAfter,
  decodePullBody,
  ENVELOPE_COMPRESSED,
  fromB64u,
  parseCursor,
  PULL_BINARY_TYPE,
  SYNC_READER_VERSION,
  readCapped,
  ResponseTooLargeError,
  pairingMac,
  scrubbedOffsetsOf,
  sha256Hex,
  syncRequestBinding,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type PulledBatch,
  type PendingWipeInfo,
  type PushResponse,
  type RemovalRequestInfo,
  type SyncErrorBody,
  type SyncErrorCode,
} from './protocol.js';

/**
 * The `cloud` sync transport (PLAN §3.4, ADR-026): this device's ops go up as sealed, signed
 * batches to the tenant's Durable Object; other devices' batches come down by cursor. The server
 * holds ciphertext only. Unsent ops wait in memory (the ledger is the durable queue) and are
 * retried with backoff; the pull cursor is saved only when the caller says the ops are applied.
 * Everything saved is keyed by the relay's identity (`relayId`).
 */

/** Small persistent key-value store (the app backs it with its ledger database or storage). */
export interface SyncStateStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/**
 * Where a till keeps the removals the handoff of its current sync key carried (one row: the
 * current key only, by key id, so it outlives the relay id).
 */
export const KEY_REMOVALS_STATE = 'cloud.keyRemovals.v1';

/** One notice, whatever key it is held under (its signature). */
const noticeId = (n: RemovalNotice) => n.sig;
/** At most this many removals travel in a pairing code (#131 review S4). */
export const MAX_INHERITED_REMOVALS = 16;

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
  /** Opens a WebSocket; leave out to poll only. */
  webSocket?: (url: string) => WebSocketLike;
  /**
   * How long the device has been unattended (ms; 0 while someone uses it). Polling `wait` slows
   * to every `POLL_QUIET_MS` once it has been unattended `POLL_QUIET_AFTER_MS` (R2-P7).
   */
  quietMs?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 0..1, for backoff jitter. */
  random?: () => number;
  /** Attempts per request for network errors, 429 and 5xx (default 5). */
  maxAttempts?: number;
  /** Retry the outbox in the background after a failed flush (default true). */
  autoRetry?: boolean;
  /**
   * Makes the store where a compaction keeps the base parts it seals before it begins (default:
   * memory). The sealed history can be as large as the pharmacy's cloud copy, so pass
   * `opfsOrMemorySpool` (the function itself) in the web app and the desktop webview, or a spool
   * on the desktop shell's file system. It is called once per run, while the run holds the
   * device's compaction lock.
   */
  spool?: () => Promise<PartSpool>;
  /**
   * How requests are signed, when not the cloud's v1 (ADR-027: a LAN relay takes only its v2
   * binding, with its relay id and the channel's challenge, under its own purpose).
   */
  proof?: {
    purpose: string;
    binding(method: string, pathAndQuery: string, body: Uint8Array): Promise<string>;
  };
  /**
   * The relay's removal notices replace this till's on every pull page and refusal, instead of
   * adding up (ADR-027 M7: a LAN hub's set, provisional ones included, is only as good as the
   * hub's latest word). The licence's bounds and `savedNotices` (the till's global notices) always
   * stay; give no `onNotices`, so what the relay serves is never kept as global.
   */
  replaceNotices?: boolean;
}

/**
 * A compaction or rekey that ran out of time (the relay answered `compaction_expired`): the relay
 * drops a compaction an hour after its begin, and a rekey holds the other tills for at most 20
 * minutes. The line is too slow; retrying on it would fail again. `ownerMessage` is for the owner.
 */
export class CompactionTooSlowError extends Error {
  readonly ownerMessage =
    'The internet connection is too slow to finish updating the cloud copy. Try again on a ' +
    'faster connection. For a key change, first ask staff to close the app on the other tills.';
  constructor(readonly elapsedMs: number | null) {
    super('The compaction could not finish in time on this connection');
    this.name = 'CompactionTooSlowError';
  }
}

const HISTORY_PAGES_PER_PULL = 16;
const HISTORY_BATCH_BYTES = Math.ceil(SYNC_LIMITS.maxBatchBytes / 3) * 4;

/** A pulled batch as it came: base64url in a JSON page, raw bytes in a binary one (R2-P4). */
type WireBatch = Omit<PulledBatch, 'data'> & { data?: string; bytes?: Uint8Array };
/** A wipe that waits, as the relay sent it (anything else: none). */
function pendingWipeOf(v: unknown): PendingWipeInfo | null {
  if (typeof v !== 'object' || v === null) return null;
  const w = v as Record<string, unknown>;
  if (
    typeof w.at !== 'number' ||
    typeof w.due !== 'number' ||
    typeof w.by !== 'string' ||
    w.by.length > 128
  ) {
    return null;
  }
  return { at: w.at, due: w.due, by: w.by, forgetKey: w.forgetKey === true };
}

type PullWire = Omit<PullResponse, 'batches'> & { batches: WireBatch[]; licence?: unknown };
type HistoryBudget = { pages: number; signal?: AbortSignal };
interface HistoryScan {
  after: string;
  head: string;
}
interface HeldDelivery {
  after: string;
  batchCursor: string;
  device: string;
  scan: HistoryScan;
  deliveryErase?: { target: HistoryEraseTarget; retryAt?: number; attempts?: number };
}

const historyKey = (licenceId: string, device: string) => JSON.stringify([licenceId, device]);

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
  /**
   * The current licence's removal bounds (`removed`, ADR-026): a removed key's ops verify only up
   * to `lastSeq`, and its op at `lastSeq` must have `lastHash`. Every till reads them from the
   * same signed revision, so all refuse the same ops.
   */
  removedBounds?: readonly LicenceRemovedDevice[];
  historyReset?: PharmacyHistoryReset | undefined;
  /** The local ledger already holds this device's signed bound. */
  hasHistoryBound?: (device: string, seq: number, hash: string) => Promise<boolean>;
  /** Trusted erase records already committed to this till's ledger. */
  readHistoryErases?: (opId: string) => Promise<readonly { deviceId: string; payload: unknown }[]>;
  /**
   * Owners' removal notices this till verified before (kept on disk by the app): checked again
   * and enforced from the start, so a relay that stops serving one cannot lift its bound.
   */
  savedNotices?: readonly unknown[];
  /**
   * Called with the notices verified for the first time in one batch (a pull page, a reply),
   * and awaited, so the app keeps them before the batch counts as taken. If it throws, they are
   * offered again next time (they are still enforced meanwhile).
   */
  onNotices?: (notices: RemovalNotice[]) => Promise<void>;
  /** Reads this device's own ops after `afterSeq` from the ledger, to fill a gap the server reports. */
  readOwnOps?: (afterSeq: number, limit: number) => Promise<ChainedSyncOp[]>;
  /**
   * Says whether the ledger holds an op scrubbed (an erased patient's, ADR-024). Batches list
   * such ops in their header; the relay refuses a batch that covers an op it recorded as erased
   * without listing it, so a till that has not ingested an erasure cannot upload the original.
   */
  isScrubbed?: ScrubbedCheck;
  /**
   * The X25519 share of THIS device's key with a rekey message's ephemeral key (ADR-026, key
   * handoff). Without it the till cannot follow a rekey and is paired again by QR.
   */
  keyAgreement?: KeyAgreement;
  /** Called with the new sync key once this till switched to it: the app must keep it. */
  onRekey?: (newSyncKey: Uint8Array) => void | Promise<void>;
  /** Key ids this till moved away from before (it never follows a message back to one). */
  retiredKids?: readonly string[];
}

/** A rekey this till could not follow (ADR-026, key handoff): it is paired again by QR. */
export class RekeyRefusedError extends Error {
  constructor(readonly reason: RekeyRefusal | 'no_message' | 'cannot_open' | 'no_key_agreement') {
    // `chain_incomplete` is not a refusal for good: the app waits for the next link.
    super(
      reason === 'no_message'
        ? 'The sync key changed, but the cloud holds no key for this device. Pair this device again.'
        : 'The sync key changed and this device could not take the new one. Pair this device again.',
    );
    this.name = 'RekeyRefusedError';
  }
}

/** A removal notice dated further ahead of this till's clock is not taken. */
const NOTICE_MAX_AHEAD_MS = 24 * 60 * 60_000;

/** The relay's clock and this till's differ by more than an hour: nothing is signed. */
export class ClockSkewError extends Error {
  constructor() {
    super("Check this device's date and time, then try again.");
    this.name = 'ClockSkewError';
  }
}

export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: SyncErrorCode | 'network',
    message: string,
    readonly high?: number,
    /** With `seq_overlap`, `seq_gap`, `fork`: the hash of the device's op at `high`. */
    readonly highHash?: string,
    /** With `device_removed`: the signed notice the relay holds (unverified: check it). */
    readonly notice?: unknown,
  ) {
    super(message);
    this.name = 'SyncHttpError';
  }
  get retryable(): boolean {
    if (this.code === 'not_enabled') return false;
    // The day's compactions or key changes are used up: it continues tomorrow, not in a minute.
    if (this.code === 'daily_limit') return false;
    // Another till is compacting, or the key is being changed: both clear within minutes.
    if (this.code === 'compaction_busy' || this.code === 'rekey_in_progress') return true;
    return this.code === 'network' || this.status === 429 || this.status >= 500;
  }
}

/**
 * A LAN relay refused this device as removed (ADR-027 M6): "refused on this local network", never
 * the cloud's word. Not a `SyncHttpError` at all (re-review NIT), so nothing that locks on the
 * cloud's refusal can match it, by type or by name.
 */
export class LanDeviceRefusedError extends Error {
  readonly lan = true;
  readonly code = 'device_removed' as const;
  constructor(
    readonly status: number,
    message: string,
    /** The signed notice the hub holds (unverified: check it). */
    readonly notice?: unknown,
  ) {
    super(message);
    this.name = 'LanDeviceRefusedError';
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

const utf8 = new TextEncoder();

/**
 * Plaintext budget per batch, as estimated from its ops: under the limit a batch is sealed to
 * (`SYNC_LIMITS.maxBatchPlainBytes`), leaving room for the JSON around them and the signature.
 * Sealing checks the exact size; a run over it is split.
 */
const BATCH_PLAINTEXT_BUDGET = SYNC_LIMITS.maxBatchPlainBytes - 64 * 1024;
/**
 * Ops per pull page while a device catches up (R2-P3): about 10 batches a request instead of one.
 * The engine still applies them about a batch at a time (`RelayPullResult.parts`).
 */
export const CATCH_UP_PAGE_OPS = 5_000;

/** How long a till trusts its last look at which envelope version the tills read (R2-P2). */
export const COMPRESSION_CHECK_MS = 10 * 60_000;
/** After the reader check failed (a dropped line, a proxy that refuses heads): ask again after this. */
export const READER_CHECK_RETRY_MS = 60_000;

/** Polling (no WebSocket): how often to ask when nothing is new. */
export const POLL_IDLE_MS = 60_000;
/**
 * Polling on a device nobody has used for `POLL_QUIET_AFTER_MS`: ask only this often (every
 * request costs the relay row writes, R2-P7). It is checked each `POLL_IDLE_MS`, so it speeds up
 * again within a minute of someone using the device.
 */
export const POLL_QUIET_MS = 5 * 60_000;
export const POLL_QUIET_AFTER_MS = 10 * 60_000;

interface Ready {
  keys: SyncKeys;
  relayId: string;
  licenceHeader: string;
  deviceId: string;
  signer: DeviceProofSigner;
  deviceKey: DeviceKeyLookup;
  /** Signed bounds for keys learned only from a removal entry, by device id. */
  historyBounds: ReadonlyMap<string, LicenceRemovedDevice>;
  hasHistoryBound?: CloudInit['hasHistoryBound'];
  readHistoryErases?: CloudInit['readHistoryErases'];
  historyTag: string;
  /**
   * `deviceId|pubKey` → the last op that key may sign: the licence's `removedBounds`, then the
   * owners' removal notices this till verified (ADR-026).
   */
  bounds: Map<string, { lastSeq: number; lastHash: string }>;
  /** The bounds that stay when notices are replaced: the licence's, then `savedNotices`'. */
  licenceBounds: ReadonlyMap<string, { lastSeq: number; lastHash: string }>;
  historyResetAt?: number;
  /** The notices that stay when notices are replaced (`savedNotices`). */
  fixedNotices: ReadonlyMap<string, RemovalNotice>;
  /**
   * With `replaceNotices`: per key, the notice the relay enforces (the first it served for that
   * key) in its last served set (null before any).
   */
  served: ReadonlyMap<string, RemovalNotice> | null;
  /** The licence the notices are checked against. */
  licence: Pick<Licence, 'licenceId' | 'devices'>;
  /** Owners' removal notices verified against `licence`, by `deviceId|pubKey`. */
  notices: Map<string, RemovalNotice>;
  onNotices?: (notices: RemovalNotice[]) => Promise<void>;
  readOwnOps?: CloudInit['readOwnOps'];
  isScrubbed?: ScrubbedCheck;
  keyAgreement?: KeyAgreement;
  onRekey?: CloudInit['onRekey'];
  retiredKids: Set<string>;
  /** Keys this device signed a removal for (never a recipient of its handoffs). */
  signedRemovals: Set<string>;
}

export interface PairingStatus {
  state: 'waiting' | 'claimed' | 'used' | 'expired';
  /** The device that claimed it. */
  device?: string;
  /** That device's public key. */
  pubKey?: string;
  /** Other devices refused after the claim. */
  refused: number;
}

export interface PushResult {
  /** The highest seq of this device the server holds (as a string, per `SyncTransport`). */
  acceptedUpTo: string;
  /** Ops still waiting in memory (offline, or the server is busy). */
  queued: number;
}

/** The answer to a one-shot push (`pushOnce`, the engine's relay). */
export interface RelayPushResult {
  /** Highest seq of this device the relay holds. */
  acceptedSeq: number;
  /**
   * Set when the relay did not take what was sent: `gap` (it lacks ops before them; push again
   * from `acceptedSeq + 1`) or `fork` (it holds a different chain for this device). Decide on
   * this field, never by comparing `acceptedSeq` with what was sent.
   */
  conflict?: 'fork' | 'gap';
}

export interface PullPage {
  ops: ChainedSyncOp[];
  /** Pass back as `cursor` for the next page. */
  cursor: string;
  more: boolean;
  /** The pharmacy's newest cursor. */
  head: string;
  atomic?: true;
  historyIssue?: SyncBlock;
  checkpoint?: string;
  /** Where each batch of `ops` ends (see `RelayPullResult.parts`). */
  parts: Array<{ cursor: string; ops: number }>;
}

interface OpenedPulled {
  cursor: string;
  device: string;
  ops: ChainedSyncOp[];
  atts: Attestation[];
  /** Ids of the ops its header lists as scrubbed. */
  scrubbed: Set<string>;
  /** Its plaintext size without its signatures: bounds its ops' JSON (no second serialisation). */
  opsBytes: number;
}

interface OpenedPage {
  batches: OpenedPulled[];
  next: string;
  more: boolean;
  head: string;
  atomic?: true;
  historyIssue?: SyncBlock;
  checkpoint?: string;
}

interface BeaconBody {
  v: 1;
  /** When the till wrote it (ms). */
  at: number;
  devices: Record<string, { seq: number; hash: string }>;
}

/** A till's published view of every device's head. */
export interface Beacon {
  deviceId: string;
  at: number;
  devices: Record<string, { seq: number; hash: string }>;
}

export interface HeadFinding {
  /**
   * `fork`: another till saw a different hash at `seq`. `behind`: the relay holds the device
   * further than this till has (by another till's beacon) for longer than the grace period, so
   * the relay may be withholding it from this till. `rollback`: this till's own beacon is older
   * than it last wrote. `missing`: this till's own beacon is gone after it wrote one.
   */
  kind: 'fork' | 'behind' | 'rollback' | 'missing';
  /** The device whose chain the finding is about. */
  device: string;
  /** The till whose beacon showed it. */
  reportedBy: string;
  seq: number;
  /** For `behind`: how far this till has that device. */
  mine?: number;
}

export interface PullOptions {
  /** Ops per page, roughly (whole batches; at least one batch). */
  limit?: number;
  /**
   * Also return this device's OWN batches holding ops after this seq (a till restored from an
   * older backup gets its later ops back before writing). Left out: own batches are skipped.
   */
  includeOwnAfterSeq?: number;
  /** Only this device's own batches (with `includeOwnAfterSeq`). */
  onlyOwn?: boolean;
  deferredHistory?: Set<string>;
}

/** Erased ops as ranges `[device, from, to]` (contiguous seqs folded), for the commit. */
function erasedRanges(list: readonly { d: string; s: number }[]): [string, number, number][] {
  const sorted = [...list].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.s - b.s));
  const out: [string, number, number][] = [];
  for (const { d, s } of sorted) {
    const last = out[out.length - 1];
    if (last && last[0] === d && s <= last[2] + 1) last[2] = Math.max(last[2], s);
    else out.push([d, s, s]);
  }
  return out;
}

export class CloudSyncTransport implements SyncTransport {
  readonly kind = 'cloud' as const;
  private ready: Ready | null = null;
  private readonly fetchFn: (request: Request) => Promise<Response>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxAttempts: number;
  /**
   * Ops waiting to go up, in memory only: the ledger is the durable queue (an op is never kept a
   * second time, unencrypted, outside it). After a restart the caller pushes again from the ledger,
   * or `readOwnOps` fills what the server reports missing.
   */
  private outbox: ChainedSyncOp[] = [];
  /** The notices the handoff of this till's last rekey carried (kept at the switch). */
  private committedNotices: RekeyMessage['notices'] | null = null;
  private acked: number | null = null;
  private ackedLoaded = false;
  private ackedVerified = false;
  private chain: Promise<unknown> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryRound = 0;
  private closed = false;
  /** Removal notices not taken because they are dated more than a day ahead of this till. */
  private datedAhead = 0;

  /** How many removal notices were dated more than a day ahead (this till's clock is behind). */
  get noticesDatedAhead(): number {
    return this.datedAhead;
  }

  /** The relay's clock minus this till's, from the last answer's `Date` header (ms). */
  private clockOffset = 0;
  /** When this till last wrote its beacon (kept in the state store: survives a restart). */
  private lastBeaconAt: { at: number; epoch: string } | null = null;
  /** Whether every till reads compressed batches, and when that was last asked (R2-P2). */
  private compression: { at: number; ok: boolean; failed?: true } | null = null;
  /** Removed devices (history keys) whose whole history this ledger holds (review #160). */
  private readonly historyHeld = new Set<string>();
  private historyCheck: Promise<void> | null = null;
  private beaconLoaded = false;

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
    const keys = await deriveSyncKeys(input.syncKey, input.licence.licenceId);
    const reset = verifiedHistoryReset(input.historyReset, input.licence, keys.kid, this.now());
    const cleared = (input.removedBounds ?? []).filter(
      (bound) => reset && Date.parse(bound.removedAt) <= Date.parse(reset.at),
    );
    const gone = new Set(cleared.map((bound) => `${bound.deviceId}|${bound.pubKey}`));
    const bounds = (input.removedBounds ?? []).filter(
      (bound) => !gone.has(`${bound.deviceId}|${bound.pubKey}`),
    );
    const deviceKey = deviceKeysFrom(
      (input.formerDevices ?? []).filter((d) => !gone.has(`${d.deviceId}|${d.pubKey}`)),
      bounds,
      input.licence.devices,
    );
    this.ready = {
      keys,
      relayId: await relayIdOf(this.opts.baseUrl, input.licence.licenceId, keys.kid),
      licenceHeader: toB64u(new TextEncoder().encode(input.licenceJson)),
      deviceId: input.deviceId,
      signer: input.signer,
      deviceKey,
      historyBounds: new Map(
        bounds
          .filter(
            (r) =>
              deviceKey(r.deviceId) === r.pubKey &&
              !input.licence.devices.some(
                (d) => d.deviceId === r.deviceId && d.pubKey === r.pubKey,
              ),
          )
          .map((r) => [historyKey(input.licence.licenceId, r.deviceId), r]),
      ),
      ...(input.hasHistoryBound ? { hasHistoryBound: input.hasHistoryBound } : {}),
      ...(input.readHistoryErases ? { readHistoryErases: input.readHistoryErases } : {}),
      historyTag: await sha256Hex(
        canonicalJson([input.licenceJson, input.licence.devices, bounds, reset?.id ?? null]),
      ),
      bounds: new Map(),
      ...(reset ? { historyResetAt: Date.parse(reset.at) } : {}),
      licenceBounds: new Map(
        (input.removedBounds ?? [])
          // A device the current licence lists with that key again was added back: unbounded.
          .filter(
            (r) =>
              !input.licence.devices.some(
                (d) => d.deviceId === r.deviceId && d.pubKey === r.pubKey,
              ),
          )
          .map((r) => [`${r.deviceId}|${r.pubKey}`, { lastSeq: r.lastSeq, lastHash: r.lastHash }]),
      ),
      licence: { licenceId: input.licence.licenceId, devices: input.licence.devices },
      notices: new Map(),
      signedRemovals: new Set(),
      fixedNotices: new Map(),
      served: null,
      ...(input.onNotices ? { onNotices: input.onNotices } : {}),
      ...(input.readOwnOps ? { readOwnOps: input.readOwnOps } : {}),
      ...(input.isScrubbed ? { isScrubbed: input.isScrubbed } : {}),
      ...(input.keyAgreement ? { keyAgreement: input.keyAgreement } : {}),
      ...(input.onRekey ? { onRekey: input.onRekey } : {}),
      retiredKids: new Set(input.retiredKids ?? []),
    };
    this.r.bounds = new Map(this.r.licenceBounds);
    // Notices kept from earlier sessions: enforced at once, not saved again.
    // In the order this till took them: a notice taken before its signer's removal stays.
    await this.applyRemovalNotices(input.savedNotices ?? [], false, { ordered: true });
    this.r.licenceBounds = new Map(this.r.bounds);
    this.r.fixedNotices = new Map(this.r.notices);
    this.lastBeaconAt = null;
    this.beaconLoaded = false;
    this.outbox = [];
    this.acked = null;
    this.ackedLoaded = false;
    this.ackedVerified = false;
    this.closed = false;
  }

  /**
   * Refuses an op signed by a removed device's key beyond its signed bound, or a different op at
   * the bound (a fork of that chain): the licence revision that removed it says how far its key
   * may sign (ADR-026), so a relay that kept taking that device cannot get more of it into a
   * ledger. A key the current licence lists (a device added back) is not bounded.
   */
  // Per batch: one that straddles the bound is refused whole, its earlier ops too. A relay frozen
  // at the bound never makes one (the vendor's bound is its head when the device was cut off).
  private checkRemovalBounds(ops: readonly ChainedSyncOp[]): void {
    if (this.r.bounds.size === 0) return;
    for (const op of ops) {
      const key = this.r.deviceKey(op.deviceId);
      const b = key === undefined ? undefined : this.r.bounds.get(`${op.deviceId}|${key}`);
      if (!b) continue;
      if (
        op.seq > b.lastSeq ||
        (op.seq === b.lastSeq && b.lastHash !== '' && op.hash !== b.lastHash)
      ) {
        throw new SyncCryptoError(
          'beyond_removal',
          `A change from ${op.deviceId} after it was removed from the licence (seq ${String(op.seq)}; its last allowed is ${String(b.lastSeq)})`,
          op.deviceId,
        );
      }
    }
  }

  /**
   * Takes the owners' removal notices the relay served (ADR-026): each one that verifies against
   * this till's licence (signed by a listed device, allowed to remove that one) bounds the removed
   * key from now on, exactly like a licence bound. Anything else is ignored: a notice whose
   * device the licence no longer lists is superseded by the licence's own bound.
   *
   * A notice signed by a device this till knows was removed is ignored too, unless this till
   * already held it (removal-notice hardening): a removed key can sign anything, and a relay
   * that serves it is not trusted for order. "Known" includes a removal in the same list, whatever
   * its place in it (the relay orders the list). With `ordered` (this till's own kept notices, in
   * the order it took them), only removals before a notice count against it.
   */
  async applyRemovalNotices(
    list: readonly unknown[],
    save = true,
    opts: { ordered?: boolean; held?: ReadonlySet<string> } = {},
  ): Promise<void> {
    const verified: RemovalNotice[] = [];
    for (const item of list) {
      const v = verifyRemovalNotice(item, this.r.licence);
      if (v.ok) verified.push(v.notice);
    }
    const inList = opts.ordered
      ? new Set<string>()
      : new Set(verified.map((n) => `${n.deviceId}|${n.pubKey}`));
    const fresh: RemovalNotice[] = [];
    for (const notice of verified) {
      // Dated more than a day ahead of this till's clock: it could never be superseded, so it
      // is not taken (#128 review S7); an honest relay refuses such a notice anyway.
      if (Date.parse(notice.at) > this.now() + NOTICE_MAX_AHEAD_MS) {
        // A till whose own clock is more than a day behind ignores real removals: the app says
        // to set its date and time (#128 review N13).
        this.datedAhead += 1;
        continue;
      }
      const key = `${notice.deviceId}|${notice.pubKey}`;
      if (this.r.notices.has(key)) continue;
      if (!opts.held?.has(noticeId(notice)) && this.signerRemoved(notice, inList)) {
        this.signedByRemoved += 1;
        continue;
      }
      this.r.notices.set(key, notice);
      if (!this.r.bounds.has(key)) {
        const bound =
          notice.reason === 'pharmacy_started_over' ||
          (this.r.historyResetAt !== undefined && Date.parse(notice.at) <= this.r.historyResetAt)
            ? { lastSeq: 0, lastHash: '' }
            : { lastSeq: notice.lastSeq, lastHash: notice.lastHash };
        this.r.bounds.set(key, bound);
      }
      fresh.push(notice);
    }
    if (!save || fresh.length === 0 || !this.r.onNotices) return;
    try {
      // One awaited save for the whole batch (two notices on one page are both kept).
      await this.r.onNotices(fresh);
    } catch {
      // Not kept: offered again on the next pull (the bounds stay enforced meanwhile).
      for (const n of fresh) this.r.notices.delete(`${n.deviceId}|${n.pubKey}`);
    }
  }

  /** Notices ignored because a device this till knows was removed signed them. */
  private signedByRemoved = 0;
  get noticesSignedByRemoved(): number {
    return this.signedByRemoved;
  }

  /**
   * Whether the device that signed `notice` (another device's removal) is known here to be
   * removed: by a notice this till holds, a licence bound, a removal it signed, or `also`.
   */
  signerRemoved(notice: RemovalNotice, also: ReadonlySet<string> = new Set()): boolean {
    if (notice.by === notice.deviceId) return false;
    const signer = this.r.licence.devices.find((d) => d.deviceId === notice.by);
    if (!signer) return false;
    const key = `${signer.deviceId}|${signer.pubKey}`;
    return this.isRemovedKey(signer.deviceId, signer.pubKey) || also.has(key);
  }

  /**
   * Replaces the notices this till holds with `list` (the relay's whole current set): bounds from
   * notices no longer listed are lifted; the licence's stay. With `replaceNotices` only.
   */
  private async replaceRemovalNotices(list: readonly unknown[]): Promise<void> {
    const served = new Map<string, RemovalNotice>();
    for (const item of list) {
      const v = verifyRemovalNotice(item, this.r.licence);
      const key = v.ok ? `${v.notice.deviceId}|${v.notice.pubKey}` : null;
      if (v.ok && key !== null && !served.has(key)) served.set(key, v.notice);
    }
    this.r.served = served;
    // Those it held before stay exempt from the signer check: it took them before it knew.
    const held = new Set([...this.r.notices.values()].map(noticeId));
    this.r.notices = new Map(this.r.fixedNotices);
    this.r.bounds = new Map(this.r.licenceBounds);
    await this.applyRemovalNotices(list, true, { held });
  }

  /**
   * With `replaceNotices`: the fixed (global) notices the relay's last served set lacks, all of
   * them before its first page. A till presents these before it pulls (ADR-027 M9).
   */
  fixedNoticesMissingFromRelay(): RemovalNotice[] {
    const served = this.r.served;
    // Counted as served only when the relay enforces this very notice, or a bound at or below it
    // (review M-1): another notice for the key with a higher bound still leaves it missing.
    const covers = (s: RemovalNotice | undefined, f: RemovalNotice) =>
      !!s &&
      (s.sig === f.sig ||
        s.lastSeq < f.lastSeq ||
        (s.lastSeq === f.lastSeq && s.lastHash === f.lastHash));
    return [...this.r.fixedNotices.entries()]
      .filter(([key, f]) => !covers(served?.get(key), f))
      .map(([, n]) => n);
  }

  /** The fixed (global) notices this till holds (the LAN maps any `beyond_removal` to them). */
  fixedNotices(): RemovalNotice[] {
    return [...this.r.fixedNotices.values()];
  }

  /**
   * Presents removal notices to a relay that takes them at `path` (a LAN hub's `POST notices`, at
   * most 16 a call). Returns how many it took.
   */
  async presentRemovalNotices(path: string, notices: readonly unknown[]): Promise<number> {
    const body = new TextEncoder().encode(JSON.stringify({ notices: notices.slice(0, 16) }));
    const r = (await (await this.send('POST', path, body, 1)).json()) as { accepted?: unknown };
    return typeof r.accepted === 'number' ? r.accepted : 0;
  }

  private servedLicenceJson: string | null = null;

  /**
   * The licence the relay last served (a LAN hub serves its newest with each page and with an
   * old-revision refusal), as sent: NOT verified. `newerServedLicence` checks it.
   */
  servedLicence(): string | null {
    return this.servedLicenceJson;
  }

  /** The owners' removal notices this till holds, verified (for the Devices screen). */
  removalNotices(): RemovalNotice[] {
    return [...this.r.notices.values()];
  }

  /**
   * Sends an owner's removal notice this device signed (ADR-026). The relay blocks that device at
   * once. Throws `SyncHttpError`: `removal_bound` (409) with the relay's head of that device in
   * `high`/`highHash` when it sent more meanwhile (sign again with that), `removal_refused` (403 or
   * 409) when the rule or the last-device check refuses it. Returns the notice the relay holds.
   */
  async postRemoval(notice: RemovalNotice): Promise<{ notice: RemovalNotice; duplicate: boolean }> {
    // This device never hands the key to a device it signed a removal for, whatever any check
    // says of the notice later (#128 review M2). Kept in memory only: after a restart the kept
    // notices do this (a removal that would not count is never sent: below).
    this.r.signedRemovals.add(`${notice.deviceId}|${notice.pubKey}`);
    // A removal that would not count here (dated wrongly, so superseded) is never sent: it would
    // look done while the device kept syncing.
    // (Every other refusal is the relay's to answer, as before.)
    const own = verifyRemovalNotice(notice, this.r.licence);
    if (!own.ok && own.reason === 'superseded') {
      throw new Error(
        "This removal is dated before the device was added. Check this device's date and time, then try again.",
      );
    }
    const body = new TextEncoder().encode(JSON.stringify(notice));
    const r = (await (await this.send('POST', SYNC_PATHS.removal, body)).json()) as {
      notice?: unknown;
      duplicate?: unknown;
    };
    await this.applyRemovalNotices([r.notice]);
    const held = verifyRemovalNotice(r.notice, this.r.licence);
    return { notice: held.ok ? held.notice : notice, duplicate: r.duplicate === true };
  }

  private removalAsk: unknown = null;
  private pendingRequests: RemovalRequestInfo[] = [];
  private waitingWipe: PendingWipeInfo | null = null;

  /** A wipe of the cloud copy that waits, as of the last pull: every till shows it with Cancel. */
  get pendingWipe(): PendingWipeInfo | null {
    return this.waitingWipe;
  }

  /** Cancels a wipe of the cloud copy that waits. `none` when there was none (or it already ran). */
  async cancelWipe(): Promise<'cancelled' | 'none'> {
    const r = (await (
      await this.send('POST', SYNC_PATHS.wipeCancel, new Uint8Array(0))
    ).json()) as {
      outcome?: unknown;
    };
    this.waitingWipe = null;
    return r.outcome === 'cancelled' ? 'cancelled' : 'none';
  }

  /**
   * Pending requests by a newer device to remove an older one, as of the last pull (ADR-026): the
   * older device shows a banner with Cancel; the requester finishes once the wait is over.
   */
  get removalRequests(): readonly RemovalRequestInfo[] {
    return this.pendingRequests;
  }

  /**
   * Asks to remove an OLDER device (this one joined later): it may be removed after 24 hours,
   * unless cancelled. `removed` when it already is.
   */
  async requestRemoval(
    /** Signed by this device (`signRemovalRequest`): the relay keeps it for the finishing notice. */
    signed: RemovalRequest,
  ): Promise<
    ({ state: 'requested' } & RemovalRequestInfo) | { state: 'removed'; notice: RemovalNotice }
  > {
    const reason = signed.reason;
    const body = new TextEncoder().encode(JSON.stringify({ request: signed }));
    const r = (await (await this.send('POST', SYNC_PATHS.removalRequest, body)).json()) as {
      state?: unknown;
      notice?: unknown;
    } & Partial<RemovalRequestInfo>;
    if (r.state === 'removed') {
      const s = await this.removalStateOf(r);
      if (s.state === 'removed') return s;
    }
    return {
      state: 'requested',
      deviceId: String(r.deviceId),
      pubKey: String(r.pubKey),
      by: String(r.by),
      reason: r.reason ?? reason,
      waitFrom: String(r.waitFrom),
      until: Number(r.until),
      seen: r.seen === true,
      expires: Number(r.expires),
      ...(r.request !== undefined ? { request: r.request } : {}),
    };
  }

  /**
   * Cancels a pending request to remove a device (and an ask it authorised). Says what was there:
   * `cancelled`, `removed` (too late: it is removed already) or `none` (lapsed, or never made).
   */
  async cancelRemovalRequest(deviceId: string): Promise<'cancelled' | 'removed' | 'none'> {
    const body = new TextEncoder().encode(JSON.stringify({ deviceId }));
    const r = (await (await this.send('POST', SYNC_PATHS.removalCancel, body)).json()) as {
      cancelled?: unknown;
      outcome?: unknown;
    };
    if (r.outcome === 'cancelled' || r.outcome === 'removed' || r.outcome === 'none') {
      return r.outcome;
    }
    return r.cancelled === true ? 'cancelled' : 'none';
  }

  /**
   * The ask to THIS device, on the last pull, to send everything and retire (a broken or replaced
   * device, ADR-026), as the relay served it: NOT verified. The app checks it with
   * `verifyRemovalAsk` against its licence before it does anything.
   */
  get removalRequested(): unknown {
    return this.removalAsk;
  }

  /**
   * Asks a device (added after this one) to send everything it holds, then retire itself: the
   * relay tells it at once if its socket is open, else on its next pull. `until` is when the ask
   * lapses; the caller then removes it at its head. `removed` when it already is.
   */
  async askToSend(
    ask: RemovalAsk,
  ): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }> {
    const body = new TextEncoder().encode(JSON.stringify(ask));
    const r = (await (await this.send('POST', SYNC_PATHS.removalAsk, body)).json()) as {
      state?: unknown;
      until?: unknown;
      notice?: unknown;
    };
    return (await this.removalStateOf(r)) as
      | { state: 'waiting'; until: number }
      | { state: 'removed'; notice: RemovalNotice };
  }

  /** Where the removal of a device stands at the relay. */
  async removalStatus(
    deviceId: string,
  ): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  > {
    const body = new TextEncoder().encode(JSON.stringify({ deviceId }));
    const r = (await (await this.send('POST', SYNC_PATHS.removalStatus, body)).json()) as {
      state?: unknown;
      until?: unknown;
      notice?: unknown;
    };
    return this.removalStateOf(r);
  }

  private async removalStateOf(r: {
    state?: unknown;
    until?: unknown;
    notice?: unknown;
  }): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  > {
    if (r.state === 'removed') {
      // Checked like any notice: one this till's licence does not accept is not taken as done.
      await this.applyRemovalNotices([r.notice]);
      const v = verifyRemovalNotice(r.notice, this.r.licence);
      if (v.ok) return { state: 'removed', notice: v.notice };
      return { state: 'none' };
    }
    if (r.state === 'waiting' && typeof r.until === 'number') {
      return { state: 'waiting', until: r.until };
    }
    return { state: 'none' };
  }

  /** This device's id (as given to `init`). */
  get deviceId(): string {
    return this.r.deviceId;
  }

  /**
   * Who this relay is: the server address, the pharmacy and the sync key id. Sync state (cursor,
   * pushed seq) belongs to one relay; key it by this so a till moved to another server, pharmacy
   * or key never carries a cursor across.
   */
  get relayId(): string {
    return this.r.relayId;
  }

  private get r(): Ready {
    if (!this.ready) throw new Error('The cloud transport is not initialised');
    return this.ready;
  }

  /**
   * Whether this ledger already holds the whole history of every removed device the licence
   * lists. Until it does, a pulled page can be atomic (applied in one transaction), so the engine
   * asks for normal pages, not catch-up ones, and such a transaction stays small (review #160).
   * Answers from what is known now, and checks the rest in the background for the next ask.
   */
  removedHistoryHeld(): boolean {
    const r = this.ready;
    if (!r) return false;
    const pending = [...r.historyBounds].filter(([key]) => !this.historyHeld.has(key));
    if (pending.length === 0) return true;
    this.historyCheck ??= (async () => {
      for (const [key, bound] of pending) {
        const held = await r
          .hasHistoryBound?.(bound.deviceId, bound.lastSeq, bound.lastHash)
          .catch(() => false);
        if (held) this.historyHeld.add(key);
      }
    })().finally(() => {
      this.historyCheck = null;
    });
    return false;
  }

  private key(name: 'pullCursor' | 'ackedSeq' | 'beaconAt'): string {
    return `cloud.${this.r.relayId}.${name}.v2`;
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
  private async once(
    method: string,
    pathAndQuery: string,
    body?: Uint8Array,
    signal?: AbortSignal,
    accept?: string,
  ): Promise<Response> {
    const { signer, licenceHeader, keys } = this.r;
    const payload = body ?? new Uint8Array(0);
    const custom = this.opts.proof;
    const proof = custom
      ? await signer(custom.purpose, await custom.binding(method, pathAndQuery, payload))
      : await signer(SYNC_PROOF_PURPOSE, await syncRequestBinding(method, pathAndQuery, payload));
    const headers: Record<string, string> = {
      [SYNC_LICENCE_HEADER]: licenceHeader,
      [SYNC_DEVICE_HEADER]: proof,
      [SYNC_KID_HEADER]: keys.kid,
    };
    if (body) headers['content-type'] = 'application/octet-stream';
    if (accept) headers['accept'] = accept;
    let res: Response;
    try {
      const init: RequestInit = { method, headers };
      if (body) init.body = payload;
      if (signal) init.signal = signal;
      res = await this.fetchFn(
        new Request(new URL(pathAndQuery, this.opts.baseUrl).toString(), init),
      );
    } catch {
      throw new SyncHttpError(0, 'network', 'The sync server cannot be reached');
    }
    // The relay's clock (its `Date` header): notices and handoffs are dated by it, so a till whose
    // own clock is off can still remove a stolen device (#128 review S3).
    const date = Date.parse(res.headers.get('date') ?? '');
    if (Number.isFinite(date)) this.clockOffset = date - this.now();
    if (res.ok) return res;
    let err: SyncErrorBody['error'] | undefined;
    try {
      const b = (await res.json()) as SyncErrorBody & { removals?: unknown; licence?: unknown };
      err = b.error;
      // A hub gives a till on an older revision the newest it holds (unverified here).
      if (typeof b.licence === 'string' && b.licence.length <= 64 * 1024) {
        this.servedLicenceJson = b.licence;
      }
      // A refusal from a hub carries its whole notice set (ADR-027 M7).
      if (this.opts.replaceNotices && Array.isArray(b.removals) && this.ready) {
        await this.replaceRemovalNotices(b.removals);
      }
    } catch {
      err = undefined;
    }
    const code = err?.code ?? (res.status >= 500 ? 'server' : 'invalid_request');
    const message = err?.message ?? `The sync server answered ${String(res.status)}`;
    // A LAN relay's "removed" means only "refused on this local network": its own type, so the
    // app can never take it for the cloud's word and lock the till (ADR-027 M6).
    if (this.opts.replaceNotices && code === 'device_removed') {
      throw new LanDeviceRefusedError(res.status, message, err?.notice);
    }
    throw new SyncHttpError(res.status, code, message, err?.high, err?.highHash, err?.notice);
  }

  /** `once` with retries and backoff for network errors, 429 and 5xx. */
  private async send(
    method: string,
    pathAndQuery: string,
    body?: Uint8Array,
    attempts = this.maxAttempts,
    accept?: string,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, pathAndQuery, body, undefined, accept);
      } catch (e) {
        if (!(e instanceof SyncHttpError) || !e.retryable || attempt + 1 >= attempts) throw e;
        if (this.closed) throw e;
        await this.sleep(this.backoffMs(attempt));
      }
    }
  }

  private checkOwn(ops: readonly SyncOpEnvelope[]): ChainedSyncOp[] {
    return ops.map((op) => {
      if (!isChainedSyncOp(op)) throw new Error('Cloud sync needs chained ops');
      if (op.deviceId !== this.r.deviceId) throw new Error("Push only this device's own ops");
      return op;
    });
  }

  /** Seals and sends one contiguous run. Returns the server's high mark for this device. */
  private async sendChunk(chunk: readonly ChainedSyncOp[], attempts: number): Promise<number> {
    const compress = await this.compressWrites();
    // Normally one batch; a run over the sealing limit goes as two or more, in order.
    const parts = await sealFitting(chunk, (run) =>
      sealBatch(this.r.keys, this.r.deviceId, run, this.r.signer, this.r.isScrubbed, {
        compress,
      }),
    );
    let high = 0;
    for (const part of parts) {
      const res = (await (
        await this.send('POST', SYNC_PATHS.push, part.sealed, attempts)
      ).json()) as PushResponse;
      high = res.high;
    }
    return high;
  }

  /**
   * Compare one indexed position to the op this device already holds. A redacted relay payload
   * can still represent the same stored op, and the local ledger supplies the trusted hash.
   */
  private async holdsSameOp(op: ChainedSyncOp): Promise<boolean> {
    const response = await this.send('GET', `${SYNC_PATHS.held}?seq=${String(op.seq)}`);
    try {
      const wire = await readCapped(response, HISTORY_BATCH_BYTES + 1024);
      const { batch } = JSON.parse(new TextDecoder().decode(wire)) as { batch: PulledBatch | null };
      if (!batch || batch.device !== this.r.deviceId) return false;
      const opened = await openBatch(this.r.keys, fromB64u(batch.data), this.r.deviceKey);
      if (opened.header.d !== this.r.deviceId) return false;
      const held = opened.ops.find((entry) => entry.seq === op.seq);
      return (
        held !== undefined &&
        held.id === op.id &&
        held.hash === op.hash &&
        held.prevHash === op.prevHash
      );
    } catch (err) {
      if (err instanceof SyncCryptoError || err instanceof ResponseTooLargeError) return false;
      throw err;
    }
  }

  /**
   * After `seq_overlap` with the server holding up to `high` (hash `highHash`): the ops not yet
   * held, if the relay's copy of the overlapping part is this same chain; null if it is a
   * different chain (a fork). When this push includes the op at `high` the answer is local (its
   * hash against `highHash`); otherwise the relay's batch holding the last overlapping op is read.
   */
  private async afterOverlap(
    ops: readonly ChainedSyncOp[],
    high: number,
    highHash: string | undefined,
  ): Promise<ChainedSyncOp[] | null> {
    const rest = ops.filter((o) => o.seq > high);
    const atHigh = ops.find((o) => o.seq === high);
    if (atHigh && highHash !== undefined) return atHigh.hash === highHash ? rest : null;
    const held = ops.filter((o) => o.seq <= high);
    const probe = held[held.length - 1];
    if (probe && !(await this.holdsSameOp(probe))) return null;
    return rest;
  }

  // ---------------------------------------------------------------- push (relay: one shot)

  /**
   * Sends `ops` (this device's, seq-contiguous, oldest first) once, as as many batches as needed,
   * with no queue and no retry: the ledger is the queue and the caller tries again next round.
   * After an overlap (a reply that was lost, then a longer re-send) it checks the relay holds the
   * same ops and carries on with the rest. A gap or a different chain comes back as `conflict`.
   * Network and server errors throw `SyncHttpError`.
   */
  async pushOnce(ops: readonly SyncOpEnvelope[]): Promise<RelayPushResult> {
    let rest = this.checkOwn(ops).sort((a, b) => a.seq - b.seq);
    if (rest.length === 0) {
      return { acceptedSeq: (await this.heads()).devices[this.r.deviceId] ?? 0 };
    }
    let high = (rest[0] as ChainedSyncOp).seq - 1;
    while (rest.length > 0) {
      const chunk = this.takeChunk(rest);
      try {
        high = await this.sendChunk(chunk, 1);
        rest = rest.slice(chunk.length);
      } catch (e) {
        if (!(e instanceof SyncHttpError) || typeof e.high !== 'number') throw e;
        if (e.code === 'seq_gap') return { acceptedSeq: e.high, conflict: 'gap' };
        if (e.code === 'fork') return { acceptedSeq: e.high, conflict: 'fork' };
        if (e.code !== 'seq_overlap') throw e;
        const left = await this.afterOverlap(rest, e.high, e.highHash);
        if (left === null) return { acceptedSeq: e.high, conflict: 'fork' };
        high = e.high;
        rest = left;
      }
    }
    return { acceptedSeq: high };
  }

  // ---------------------------------------------------------------- push (SyncTransport: queued)

  private async loadAcked(): Promise<void> {
    if (this.ackedLoaded) return;
    const raw = await this.opts.state.get(this.key('ackedSeq'));
    this.acked = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
    this.ackedLoaded = true;
  }

  private async saveAcked(): Promise<void> {
    if (this.acked !== null) await this.opts.state.set(this.key('ackedSeq'), String(this.acked));
  }

  /**
   * Queues this device's ops (in memory) and sends what it can, retrying with backoff. Resolves
   * once they are on the server or waiting (offline, server busy); rejects only for what retrying
   * cannot fix (licence refused, wrong sync key, a fork, a gap the ledger cannot fill).
   */
  push(ops: SyncOpEnvelope[]): Promise<PushResult> {
    const own = this.checkOwn(ops);
    return this.serial(async () => {
      await this.loadAcked();
      const queue = this.outbox;
      // Only against the queue: what the server holds is dropped at flush, once its mark is known.
      const tail = queue[queue.length - 1]?.seq ?? 0;
      queue.push(...[...own].sort((a, b) => a.seq - b.seq).filter((op) => op.seq > tail));
      return this.flushNow();
    });
  }

  /** Sends whatever is queued now (also run in the background after a failure). */
  flush(): Promise<PushResult> {
    return this.serial(() => this.flushNow());
  }

  private result(): PushResult {
    return { acceptedUpTo: String(this.acked ?? 0), queued: this.outbox.length };
  }

  private async flushNow(): Promise<PushResult> {
    await this.loadAcked();
    const queue = this.outbox;
    try {
      // The server's mark is the truth: checked once per session (and after a wipe or a rekey),
      // since the relay may have been wiped or compacted since the saved mark was written.
      if (!this.ackedVerified && queue.length > 0) {
        this.acked = (await this.heads()).devices[this.r.deviceId] ?? 0;
        this.ackedVerified = true;
        await this.saveAcked();
      }
      while (queue.length > 0) {
        const acked = this.acked ?? 0;
        let drop = 0;
        while (drop < queue.length && (queue[drop] as ChainedSyncOp).seq <= acked) drop++;
        if (drop > 0) {
          queue.splice(0, drop);
          continue;
        }
        const head = queue[0] as ChainedSyncOp;
        if (head.seq > acked + 1) {
          await this.fillGap(queue, acked, head.seq);
          continue;
        }
        const chunk = this.takeChunk(queue);
        try {
          this.acked = await this.sendChunk(chunk, this.maxAttempts);
        } catch (e) {
          if (e instanceof SyncHttpError && typeof e.high === 'number' && e.code === 'seq_gap') {
            this.acked = e.high;
          } else if (
            e instanceof SyncHttpError &&
            typeof e.high === 'number' &&
            e.code === 'seq_overlap'
          ) {
            // The server holds some of these (a reply lost on the way): if it is this chain, carry
            // on after it; if not, this device's history forked.
            if ((await this.afterOverlap(chunk, e.high, e.highHash)) === null) {
              throw new SyncHttpError(409, 'fork', 'The relay holds a different chain', e.high);
            }
            this.acked = e.high;
          } else {
            throw e;
          }
        }
        await this.saveAcked();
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
   * A verified page of ops after `cursor` (more than one wire page if needed for a removal bound).
   * Other devices' ops only, unless
   * `includeOwnAfterSeq` asks for this device's own later ops too. Nothing is saved. A cursor this
   * relay does not recognise (another epoch, or past its head) throws `SyncHttpError`
   * `cursor_ahead`: start again from `null`.
   */
  async pullPage(cursor: string | null, options: PullOptions = {}): Promise<PullPage> {
    const page = await this.verifiedBatches(cursor, options, options.deferredHistory !== undefined);
    return {
      ops: page.batches.flatMap((b) => b.ops),
      parts: page.batches.map((b) => ({ cursor: b.cursor, ops: b.ops.length })),
      cursor: page.next,
      more: page.more,
      head: page.head,
      ...(page.atomic ? { atomic: true as const } : {}),
      ...(page.historyIssue ? { historyIssue: page.historyIssue } : {}),
      ...(page.checkpoint !== undefined ? { checkpoint: page.checkpoint } : {}),
    };
  }

  private historyScope(): string {
    return `removed-history:v2:${this.r.relayId}:${this.r.historyTag}`;
  }

  private historyIssue(reason: SyncBlock['reason'], message: string, deviceId: string): SyncBlock {
    return { reason, message, deviceId };
  }

  private checkingHistory(deviceId: string): SyncBlock {
    return this.historyIssue(
      'removed_history_checking',
      'Still checking the removed device’s history. The next sync continues from here.',
      deviceId,
    );
  }

  private incompleteHistory(deviceId: string): SyncBlock {
    return this.historyIssue(
      'removed_history_incomplete',
      'The relay has not supplied all of a removed device’s changes up to its signed bound. Sync will retry.',
      deviceId,
    );
  }

  private unverifiedErase(deviceId: string): SyncBlock {
    return this.historyIssue(
      'removed_history_unverifiable',
      'A removed device’s history contains an erased record whose original hash cannot be checked. Contact DawaTill.',
      deviceId,
    );
  }

  private listedAuthor(deviceId: string): boolean {
    return this.r.licence.devices.some(
      (d) => d.deviceId === deviceId && !this.isRemovedKey(deviceId, d.pubKey),
    );
  }

  private historyAuthors(): string {
    return canonicalJson(
      this.r.licence.devices
        .filter((d) => !this.isRemovedKey(d.deviceId, d.pubKey))
        .map((d) => [d.deviceId, d.pubKey]),
    );
  }

  private eraseKey(
    id: string,
    patientId: string,
    digest: string,
    hash: string,
    prevHash: string,
  ): Promise<string> {
    return sha256Hex(canonicalJson([id, patientId, digest, hash, prevHash]));
  }

  private async historyEraseAuthors(key: string): Promise<string[]> {
    const saved = await this.opts.state.get(`${this.historyScope()}:erase:${key}`);
    return saved ? (JSON.parse(saved) as string[]) : [];
  }

  private async *historyEraseKeys(op: ChainedSyncOp): AsyncGenerator<string> {
    const parsed = PatientErasedPayloadSchema.safeParse(op.payload);
    if (!parsed.success) return;
    const { patientId, scrubbedOps, scrubbedOpLinks } = parsed.data;
    for (const [id, link] of Object.entries(scrubbedOpLinks ?? {})) {
      const digest = scrubbedOps[id];
      if (digest === undefined) continue;
      yield this.eraseKey(id, patientId, digest, link.hash, link.prevHash);
    }
  }

  private async rememberHistoryErase(op: ChainedSyncOp): Promise<void> {
    for await (const key of this.historyEraseKeys(op)) {
      const authors = await this.historyEraseAuthors(key);
      if (!authors.includes(op.deviceId)) {
        await this.opts.state.set(
          `${this.historyScope()}:erase:${key}`,
          JSON.stringify([...authors, op.deviceId]),
        );
      }
    }
  }

  /** An erase must be connected by recomputed hashes to a current author's signed endpoint. */
  private async rememberHistoryErases(batches: readonly OpenedPulled[]): Promise<void> {
    for (const batch of batches) {
      if (!this.listedAuthor(batch.device) || !batch.ops.some((op) => op.type === 'patient.erased'))
        continue;
      const first = batch.ops[0];
      if (!first) continue;
      for (const attestation of batch.atts) {
        let hash = attestation.h;
        for (let seq = attestation.to; seq >= attestation.f; seq--) {
          const op = batch.ops[seq - first.seq];
          if (
            !op ||
            op.hash !== hash ||
            batch.scrubbed.has(op.id) ||
            (op.type === 'patient.upserted' && isScrubPlaceholder(op.payload)) ||
            (await computeOpHash(op)) !== hash
          )
            break;
          if (op.type === 'patient.erased') await this.rememberHistoryErase(op);
          hash = op.prevHash;
        }
      }
    }
  }

  private async eraseTarget(op: ChainedSyncOp): Promise<HistoryEraseTarget> {
    const { patientId } = op.payload as { patientId: string };
    const digest = await sha256Hex(canonicalJson(op.payload));
    const witnessKey = await this.eraseKey(op.id, patientId, digest, op.hash, op.prevHash);
    return { deviceId: op.deviceId, opId: op.id, seq: op.seq, witnessKey };
  }

  private async hasHistoryErase(target: HistoryEraseTarget): Promise<boolean> {
    const { opId, witnessKey } = target;
    if ((await this.historyEraseAuthors(witnessKey)).some((author) => this.listedAuthor(author)))
      return true;
    const local = (await this.r.readHistoryErases?.(opId)) ?? [];
    for (const { deviceId, payload } of local) {
      if (!this.listedAuthor(deviceId)) continue;
      const parsed = PatientErasedPayloadSchema.safeParse(payload);
      if (!parsed.success) continue;
      const { patientId, scrubbedOps, scrubbedOpLinks } = parsed.data;
      const link = scrubbedOpLinks?.[opId];
      const digest = scrubbedOps[opId];
      if (!link || digest === undefined) continue;
      if ((await this.eraseKey(opId, patientId, digest, link.hash, link.prevHash)) === witnessKey)
        return true;
    }
    return false;
  }

  private useHistoryPage(budget: HistoryBudget): boolean {
    if (budget.pages >= HISTORY_PAGES_PER_PULL || budget.signal?.aborted) return false;
    budget.pages++;
    budget.signal ??= AbortSignal.timeout(20_000);
    return true;
  }

  /** Look ahead for a signed erase without handing any of these pages to the engine. */
  private async findHistoryErase(
    target: HistoryEraseTarget,
    held: HeldDelivery,
    persist: () => Promise<void>,
    budget: HistoryBudget,
  ): Promise<'found' | 'missing' | 'checking'> {
    while (this.useHistoryPage(budget)) {
      const previous = parseCursor(held.scan.after);
      let page: PullWire;
      try {
        page = await this.fetchWire(held.scan.after, { includeOwnAfterSeq: 0 }, budget.signal);
      } catch (err) {
        if (budget.signal?.aborted) return 'checking';
        throw err;
      }
      const next = parseCursor(page.next);
      if (
        !previous ||
        !next ||
        previous.epoch !== next.epoch ||
        next.n < previous.n ||
        (page.more && next.n === previous.n)
      ) {
        throw new SyncBatchError(
          new SyncCryptoError('bad_batch', 'Invalid cursor while looking for a recorded erase'),
          page.next,
          held.after,
        );
      }
      await this.applyPullNotices(page);
      const batches = await this.openPullBatches(
        page.batches.filter((b) => this.listedAuthor(b.device)),
        held.scan.after,
        this.r.keys,
      );
      await this.rememberHistoryErases(batches);
      held.scan = { after: page.next, head: page.head };
      await persist();
      if (await this.hasHistoryErase(target)) return 'found';
      if (!page.more) return 'missing';
    }
    return 'checking';
  }

  private async checkDeliveryErase(
    held: HeldDelivery,
    persist: () => Promise<void>,
    budget: HistoryBudget,
  ): Promise<SyncBlock | null> {
    const pending = held.deliveryErase;
    if (!pending) return null;
    if (!(await this.hasHistoryErase(pending.target))) {
      if (pending.retryAt !== undefined && this.now() < pending.retryAt) {
        return this.unverifiedErase(pending.target.deviceId);
      }
      const erase = await this.findHistoryErase(pending.target, held, persist, budget);
      if (erase === 'checking') return this.checkingHistory(pending.target.deviceId);
      if (erase === 'missing') {
        pending.attempts = (pending.attempts ?? 0) + 1;
        pending.retryAt = this.now() + historyRetry(pending.attempts);
        await persist();
        return this.unverifiedErase(pending.target.deviceId);
      }
    }
    delete held.deliveryErase;
    await persist();
    return null;
  }

  private async checkHistoryContents(batch: OpenedPulled): Promise<HistoryEraseTarget[]> {
    const placeholders: HistoryEraseTarget[] = [];
    for (const op of batch.ops) {
      if (op.type === 'patient.upserted' && isScrubPlaceholder(op.payload)) {
        placeholders.push(await this.eraseTarget(op));
      } else if (batch.scrubbed.has(op.id) || (await computeOpHash(op)) !== op.hash) {
        throw new SyncCryptoError(
          'bad_batch',
          'Removed device history has an invalid content hash',
          op.deviceId,
        );
      }
    }
    return placeholders;
  }

  private async historyState(bound: LicenceRemovedDevice, authors: string): Promise<HistoryState> {
    const key = await sha256Hex(
      canonicalJson([bound.deviceId, bound.pubKey, bound.lastSeq, bound.lastHash, authors, 2]),
    );
    return new HistoryState(this.opts.state, `${this.historyScope()}:proof:${key}`);
  }

  /** Walk only this device's indexed chain and persist bounded rows of hashes as it verifies. */
  private async proveHistory(
    bound: LicenceRemovedDevice,
    held: HeldDelivery,
    persist: () => Promise<void>,
    budget: HistoryBudget,
  ): Promise<HistoryState | SyncBlock> {
    const { deviceId, lastSeq, lastHash } = bound;
    const limit = () =>
      this.historyIssue(
        'removed_history_limit',
        'A removed device’s history exceeded its verification limit. Contact DawaTill.',
        deviceId,
      );
    if (lastSeq > HISTORY_OP_LIMIT) return limit();
    const authors = this.historyAuthors();
    const state = await this.historyState(bound, authors);
    let position = await state.position();
    if (
      position.through > lastSeq ||
      (position.through === lastSeq && position.hash !== lastHash)
    ) {
      await state.save({ through: 0, hash: GENESIS_HASH });
      throw new SyncCryptoError(
        'bad_batch',
        'Removed device history checkpoint differs at its signed bound',
        deviceId,
      );
    }
    const brokenLink = () =>
      new SyncCryptoError('bad_batch', 'Removed device history breaks the hash chain', deviceId);
    if (position.retry && this.now() < position.retry.at) {
      if (position.retry.missing === 'fork') throw brokenLink();
      if (position.retry.missing === 'erase') return this.unverifiedErase(deviceId);
      return this.incompleteHistory(deviceId);
    }
    const wait = async (missing: 'batch' | 'erase' | 'fork') => {
      const attempts = (position.retry?.attempts ?? 0) + 1;
      await state.save({
        ...position,
        retry: { missing, attempts, at: this.now() + historyRetry(attempts) },
      });
    };
    while (position.through < lastSeq) {
      if (!this.useHistoryPage(budget)) return this.checkingHistory(deviceId);
      const seq = position.through + 1;
      let wire: Uint8Array;
      try {
        const response = await this.once(
          'GET',
          `${SYNC_PATHS.held}?seq=${String(seq)}&device=${encodeURIComponent(deviceId)}`,
          undefined,
          budget.signal,
        );
        wire = await readCapped(response, HISTORY_BATCH_BYTES + 1024);
      } catch (err) {
        if (err instanceof ResponseTooLargeError) return limit();
        if (budget.signal?.aborted) return this.checkingHistory(deviceId);
        throw err;
      }
      const { batch, head } = JSON.parse(new TextDecoder().decode(wire)) as {
        batch: PulledBatch | null;
        head?: string;
      };
      const expectedEpoch = parseCursor(held.scan.head)?.epoch;
      const currentEpoch = head === undefined ? undefined : parseCursor(head)?.epoch;
      if (currentEpoch && currentEpoch !== expectedEpoch) {
        throw new SyncHttpError(
          409,
          'cursor_ahead',
          'The relay changed while checking removed history',
        );
      }
      if (!batch || batch.device !== deviceId) {
        await wait('batch');
        return this.incompleteHistory(deviceId);
      }
      if (batch.data.length > HISTORY_BATCH_BYTES) return limit();
      if (!expectedEpoch || parseCursor(batch.cursor)?.epoch !== expectedEpoch) {
        throw new SyncHttpError(
          409,
          'cursor_ahead',
          'The relay changed while checking removed history',
        );
      }
      const containing = await this.openPullBatch(batch, this.r.keys);
      const offset = seq - (containing.ops[0]?.seq ?? seq + 1);
      const first = containing.ops[offset];
      if (!first || first.seq !== seq || first.prevHash !== position.hash) {
        // A rebuilt relay can replace an incomplete prefix. Keep a prefix that still links.
        if (position.through > 0 && position.epoch !== expectedEpoch) {
          position = { through: 0, hash: GENESIS_HASH };
          await state.save(position);
          continue;
        }
        await wait('fork');
        throw brokenLink();
      }
      // A compacted relay may return a larger range containing our next seq.
      const opened = { ...containing, ops: containing.ops.slice(offset) };
      const pending = await this.checkHistoryContents(opened);
      if (opened.ops.some((op) => op.schemaVersion > OP_SCHEMA_VERSION)) {
        return this.historyIssue(
          'update_app',
          'Another device has a newer version of the app. Update this device to keep in sync.',
          deviceId,
        );
      }
      const last = opened.ops.at(-1);
      if (!last || (last.seq === lastSeq && last.hash !== lastHash)) {
        throw new SyncCryptoError(
          'beyond_removal',
          'Removed device history differs at its signed bound',
          deviceId,
        );
      }
      for (const op of opened.ops) {
        if (op.type !== 'patient.erased') continue;
        for await (const key of this.historyEraseKeys(op)) {
          await state.rememberErase(key, op, position.through);
        }
      }
      await state.append(
        position,
        opened.ops.map((op) => op.hash),
        expectedEpoch,
        pending,
      );
      position = await state.position();
    }
    // A self-erase can vouch only once its own chain reaches the signed bound.
    for (let i = position.checkedPages ?? 0; i < (position.pendingPages ?? 0); i++) {
      if (!this.useHistoryPage(budget)) return this.checkingHistory(deviceId);
      for (const target of await state.pendingPage(i)) {
        if (await state.hasErase(target, lastSeq)) continue;
        if (await this.hasHistoryErase(target)) continue;
        const erase = await this.findHistoryErase(target, held, persist, budget);
        if (erase === 'checking') return this.checkingHistory(deviceId);
        if (erase === 'missing') {
          await wait('erase');
          return this.unverifiedErase(deviceId);
        }
        if (this.historyAuthors() !== authors) return this.checkingHistory(deviceId);
      }
      delete position.retry;
      position = { ...position, checkedPages: i + 1 };
      await state.save(position);
    }
    return state;
  }

  private async verifiedBatches(
    cursor: string | null,
    options: PullOptions,
    keepGoing = false,
  ): Promise<OpenedPage> {
    const bounds = this.r.historyBounds;
    if (options.onlyOwn || bounds.size === 0) {
      return this.openWire(await this.fetchWire(cursor, options), cursor);
    }
    try {
      return await singleFlight(`${this.historyScope()}:lock`, () =>
        this.deliverHistoryPage(cursor, options, keepGoing),
      );
    } catch (err) {
      if (err instanceof CompactionRunningError && keepGoing) {
        const after = cursor ?? '0';
        return {
          batches: [],
          next: after,
          head: after,
          more: false,
          historyIssue: this.checkingHistory(this.r.deviceId),
          checkpoint: after,
        };
      }
      throw err;
    }
  }

  private async deliverHistoryPage(
    cursor: string | null,
    options: PullOptions,
    keepGoing: boolean,
  ): Promise<OpenedPage> {
    const after = cursor ?? '0';
    const budget: HistoryBudget = { pages: 0 };
    const slot = `${this.historyScope()}:delivery:v2`;
    const saved = keepGoing ? await this.opts.state.get(slot) : null;
    let held: HeldDelivery | null = saved ? (JSON.parse(saved) as HeldDelivery) : null;
    const persist = () =>
      keepGoing && held ? this.opts.state.set(slot, JSON.stringify(held)) : Promise.resolve();
    const stop = (issue: SyncBlock, head: string): OpenedPage => ({
      batches: [],
      next: after,
      more: false,
      head,
      historyIssue: issue,
      checkpoint: after,
    });
    let before = after;
    let failedCursor = after;
    try {
      if (held?.after === after) {
        const bound = this.r.historyBounds.get(historyKey(this.r.keys.tenant, held.device));
        if (
          bound &&
          !(await this.r.hasHistoryBound?.(held.device, bound.lastSeq, bound.lastHash))
        ) {
          failedCursor = held.batchCursor;
          const proof = await this.proveHistory(bound, held, persist, budget);
          if ('reason' in proof) return stop(proof, held.scan.head);
          const waiting = await this.checkDeliveryErase(held, persist, budget);
          if (waiting) return stop(waiting, held.scan.head);
        }
      } else {
        held = null;
      }
      const page = await this.openWire(await this.fetchWire(cursor, options), cursor);
      if (held && parseCursor(held.scan.head)?.epoch !== parseCursor(page.head)?.epoch) held = null;
      await this.rememberHistoryErases(page.batches);
      const authors = this.historyAuthors();
      let atomic = false;
      for (const batch of page.batches) {
        const key = historyKey(this.r.keys.tenant, batch.device);
        const bound = this.r.historyBounds.get(key);
        const boundHeld =
          bound !== undefined &&
          (await this.r.hasHistoryBound?.(batch.device, bound.lastSeq, bound.lastHash)) === true;
        if (boundHeld) this.historyHeld.add(key);
        if (bound && !boundHeld) {
          failedCursor = batch.cursor;
          const scan = held?.scan ?? { after: page.next, head: page.head };
          held = { after, device: batch.device, batchCursor: batch.cursor, scan };
          await persist();
          const proof = await this.proveHistory(bound, held, persist, budget);
          if ('reason' in proof) {
            if (keepGoing) return stop(proof, page.head);
            throw new SyncCryptoError(
              proof.reason === 'removed_history_unverifiable'
                ? proof.reason
                : 'removed_history_incomplete',
              proof.message,
              batch.device,
            );
          }
          for (const target of await this.checkHistoryContents(batch)) {
            if (await proof.hasErase(target, bound.lastSeq)) continue;
            if (await this.hasHistoryErase(target)) continue;
            held.deliveryErase = { target };
            await persist();
            const issue = await this.checkDeliveryErase(held, persist, budget);
            if (issue) {
              if (keepGoing) return stop(issue, page.head);
              throw new SyncCryptoError(
                issue.reason === 'removed_history_unverifiable'
                  ? issue.reason
                  : 'removed_history_incomplete',
                issue.message,
                batch.device,
              );
            }
          }
          if (this.historyAuthors() !== authors) {
            const sourceChanged = this.checkingHistory(batch.device);
            if (keepGoing) return stop(sourceChanged, page.head);
            throw new SyncCryptoError(
              'removed_history_incomplete',
              sourceChanged.message,
              batch.device,
            );
          }
          if (!(await proof.matches(batch.ops))) {
            throw new SyncCryptoError(
              'bad_batch',
              'Removed device history differs from the verified chain',
              batch.device,
            );
          }
          atomic = true;
        }
        before = batch.cursor;
      }
      if (keepGoing && (saved || held)) await this.opts.state.set(slot, '');
      // Only a batch withheld above can block delivery. A signed bound alone does not
      // mean this relay holds any of that history.
      return { ...page, ...(atomic ? { atomic: true as const } : {}) };
    } catch (err) {
      if (err instanceof SyncHttpError && err.code === 'cursor_ahead' && keepGoing) {
        await this.opts.state.set(slot, '');
      }
      if (err instanceof SyncCryptoError) throw new SyncBatchError(err, failedCursor, before);
      throw err;
    }
  }

  private async openPullBatch(batch: WireBatch, keys: SyncKeys): Promise<OpenedPulled> {
    const bytes = batch.bytes ?? fromB64u(typeof batch.data === 'string' ? batch.data : '');
    const opened = await openBatch(keys, bytes, this.r.deviceKey);
    if (opened.header.d !== batch.device) {
      throw new SyncCryptoError('bad_batch', 'The server mislabelled a batch');
    }
    this.checkRemovalBounds(opened.ops);
    const scrubbed = new Set(
      scrubbedOffsetsOf(opened.header)
        .map((i) => opened.ops[i]?.id)
        .filter((x) => x !== undefined),
    );
    return {
      cursor: batch.cursor,
      device: batch.device,
      ops: opened.ops,
      atts: opened.atts,
      scrubbed,
      opsBytes: opened.opsBytes,
    };
  }

  private async openPullBatches(
    wire: readonly WireBatch[],
    after: string,
    keys: SyncKeys,
  ): Promise<OpenedPulled[]> {
    const batches: OpenedPulled[] = [];
    let before = after;
    for (const batch of wire) {
      try {
        batches.push(await this.openPullBatch(batch, keys));
      } catch (err) {
        if (err instanceof SyncCryptoError) throw new SyncBatchError(err, batch.cursor, before);
        throw err;
      }
      before = batch.cursor;
    }
    return batches;
  }

  /** Read one bounded wire page. A scan for erase evidence leaves delivery untouched. */
  private async fetchWire(
    cursor: string | null,
    options: PullOptions,
    signal?: AbortSignal,
  ): Promise<PullWire> {
    const after = cursor ?? '0';
    if (!CURSOR_RE.test(after)) throw new Error('Not a sync cursor');
    let q = `${SYNC_PATHS.pull}?after=${after}`;
    if (options.limit !== undefined) {
      q += `&limit=${String(Math.max(1, Math.min(SYNC_LIMITS.maxPullOps, Math.floor(options.limit))))}`;
    }
    if (options.includeOwnAfterSeq !== undefined) {
      q += `&own=${String(Math.max(0, Math.floor(options.includeOwnAfterSeq)))}`;
    }
    if (options.onlyOwn) q += '&only=own';
    // A binary page where the relay has one (R2-P4); JSON otherwise.
    const response = signal
      ? await this.once('GET', q, undefined, signal, PULL_BINARY_TYPE)
      : await this.send('GET', q, undefined, this.maxAttempts, PULL_BINARY_TYPE);
    let res: PullWire;
    try {
      const pageBytes = Math.ceil(SYNC_LIMITS.pullPageBytes / 3) * 4 + 1024 * 1024;
      const raw = await readCapped(response, pageBytes);
      if ((response.headers.get('content-type') ?? '').startsWith(PULL_BINARY_TYPE)) {
        const page = decodePullBody(raw);
        if (!page) throw new Error('The sync server sent an unreadable page');
        res = { ...(page.page as Omit<PullWire, 'batches'>), batches: page.batches };
      } else {
        res = JSON.parse(new TextDecoder().decode(raw)) as typeof res;
      }
      if (res.batches.length > SYNC_LIMITS.pullPageBatches) throw new ResponseTooLargeError();
    } catch (err) {
      if (err instanceof ResponseTooLargeError) {
        throw new SyncBatchError(
          new SyncCryptoError(
            'pull_page_limit',
            'A sync page exceeded its size limit. Contact DawaTill.',
          ),
          after,
          after,
        );
      }
      throw err;
    }
    return res;
  }

  private async applyPullNotices(res: PullWire): Promise<void> {
    // Before the batches: a notice bounds the removed key's ops in this very page.
    // With `replaceNotices`, a page without a set leaves the notices as they are (no change).
    if (Array.isArray(res.removals)) {
      if (this.opts.replaceNotices) await this.replaceRemovalNotices(res.removals);
      else await this.applyRemovalNotices(res.removals);
    }
  }

  private async openWire(res: PullWire, cursor: string | null): Promise<OpenedPage> {
    const after = cursor ?? '0';
    if (typeof res.licence === 'string' && res.licence.length <= 64 * 1024) {
      this.servedLicenceJson = res.licence;
    }
    await this.applyPullNotices(res);
    this.removalAsk = res.removing ?? null;
    this.pendingRequests = Array.isArray(res.removalRequests) ? res.removalRequests : [];
    this.waitingWipe = pendingWipeOf(res.wipe);
    const batches = await this.openPullBatches(res.batches, after, this.r.keys);
    return {
      batches,
      next: res.next,
      more: res.more && res.next !== after,
      head: res.head,
    };
  }

  // ---------------------------------------------------------------- compaction, rekey, wipe

  /**
   * Compacts the relay (ADR-026): pulls every batch up to the current head, passes each op
   * through `scrub` (give back the ledger's stored copy: an erased patient's ops come back
   * scrubbed), re-seals them as base segments that keep the original device signatures, and
   * swaps them in as a new epoch. The old ciphertext, and every blob, is then deleted by the
   * relay. Every till starts over from the new epoch (ingest skips what it has). Retries if new
   * batches made the base stale. With `newSyncKey` it is a rekey: the base is sealed under the new
   * key and the relay accepts only that key from then on (re-pair the remaining tills with it).
   */
  async compact(
    opts: {
      scrub?: (op: ChainedSyncOp) => ChainedSyncOp | Promise<ChainedSyncOp>;
      newSyncKey?: Uint8Array;
    } = {},
  ): Promise<{ epoch: string; cursor: string }> {
    if (opts.newSyncKey && this.r.keys.tenant === TEST_LICENCE_ID) {
      // Test-licence pharmacies are told apart by their key id (ADR-026): a new key would be a
      // new, empty relay, and the rekeyed base would be left where nobody can reach it.
      throw new Error('A test licence cannot change its sync key. Pair again with a new key.');
    }
    // A key change is dated by the relay's clock: refused at once, before anything is begun or
    // counted, when that clock is too far from this till's (#128 review M2).
    if (opts.newSyncKey) this.relayNow();
    const target = opts.newSyncKey
      ? await deriveSyncKeys(opts.newSyncKey, this.r.keys.tenant)
      : this.r.keys;
    // One compaction at a time per device: two would share and delete each other's parts.
    return singleFlight(COMPACTION_LOCK, () => this.compactRuns(target, opts));
  }

  private async compactRuns(
    target: SyncKeys,
    opts: {
      scrub?: (op: ChainedSyncOp) => ChainedSyncOp | Promise<ChainedSyncOp>;
      newSyncKey?: Uint8Array;
    },
  ): Promise<{ epoch: string; cursor: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        const done = await this.compactOnce(target, opts.scrub, opts.newSyncKey);
        if (opts.newSyncKey) {
          await this.switchKey(target, this.committedNotices);
          await this.r.onRekey?.(opts.newSyncKey);
        }
        return done;
      } catch (e) {
        if (e instanceof CompactionTooSlowError) throw e;
        // A removal that reached the relay after this run's last pull: the next run pulls it
        // and leaves that device out (#128 review S6). Once.
        const raced =
          opts.newSyncKey !== undefined &&
          e instanceof SyncHttpError &&
          e.code === 'handoff_coverage' &&
          attempt === 0;
        if (raced) continue;
        if (!(e instanceof SyncHttpError) || e.code !== 'compaction_stale' || attempt >= 2) throw e;
      }
    }
  }

  /** Rekey: `compact` under a new sync key (after removing a device). */
  rekey(
    newSyncKey: Uint8Array,
    scrub?: (op: ChainedSyncOp) => ChainedSyncOp | Promise<ChainedSyncOp>,
  ): Promise<{ epoch: string; cursor: string }> {
    return this.compact({ newSyncKey, ...(scrub ? { scrub } : {}) });
  }

  /** The signed handoff of `newKey` to every remaining till (ADR-026, key handoff). */
  private async buildHandoff(newKey: Uint8Array): Promise<RekeyMessage> {
    return buildRekey({
      licenceId: this.r.licence.licenceId,
      devices: this.r.licence.devices,
      by: this.r.deviceId,
      oldKid: this.r.keys.kid,
      newKey,
      nowMs: this.relayNow(),
      notices: [...this.r.notices.values()],
      removed: (d, k) => this.isRemovedKey(d, k),
      signer: this.r.signer,
    });
  }

  /**
   * A key this till holds a removal for: a licence bound, or a verified owner notice (every
   * notice is entered as a bound, `applyRemovalNotices`).
   */
  private isRemovedKey(deviceId: string, pubKey: string): boolean {
    const k = `${deviceId}|${pubKey}`;
    return this.r.bounds.has(k) || this.r.signedRemovals.has(k);
  }

  /** From now on this transport seals and opens under `target` (a fresh relay id and state). */
  private async switchKey(
    target: SyncKeys,
    notices: RekeyMessage['notices'] | null,
  ): Promise<void> {
    // The removals the new key's (verified) handoff carried, kept before the switch: that handoff
    // was built after each of them and leaves each device out, so a removal it carried needs no
    // further key change (#131 review M1). Only those this till itself holds as removed (its
    // verified notices and bounds, the carried ones applied just before): a carried notice it
    // skipped (settled, or one it cannot verify) says nothing of who the handoff left out (S5).
    // Only the current key's are kept (N1).
    const removed = (notices ?? [])
      .map((n) => n as { deviceId?: unknown; pubKey?: unknown })
      .filter((n) => this.isRemovedKey(String(n.deviceId), String(n.pubKey)))
      .map((n) => `${String(n.deviceId)}|${String(n.pubKey)}`);
    await this.opts.state.set(KEY_REMOVALS_STATE, JSON.stringify({ kid: target.kid, removed }));
    this.r.retiredKids.add(this.r.keys.kid);
    this.ready = {
      ...this.r,
      keys: target,
      relayId: await relayIdOf(this.opts.baseUrl, target.tenant, target.kid),
    };
    this.acked = null;
    this.ackedLoaded = false;
    this.ackedVerified = false;
    // Unsent ops live in the ledger: the engine pushes them again under the new key.
    this.outbox = [];
  }

  /**
   * The removals (`deviceId|pubKey`) carried by the verified handoff that introduced the current
   * sync key (this till's own rekey, or one it followed): each was made before that handoff, which
   * leaves its device out. Null when the key did not come by a handoff this till saw (a key from
   * pairing by QR, or one taken before this was kept).
   */
  async keyRemovals(): Promise<string[] | null> {
    const raw = await this.opts.state.get(KEY_REMOVALS_STATE);
    if (raw === null) return null;
    try {
      const v = JSON.parse(raw) as { kid?: unknown; removed?: unknown };
      if (v.kid !== this.r.keys.kid || !Array.isArray(v.removed)) return null;
      // Only removals this till itself holds (its verified notices and bounds), whoever wrote the
      // row: the switch, or the device that paired it by QR (#131 review S4, S5).
      return v.removed.filter((x): x is string => {
        if (typeof x !== 'string') return false;
        const [d, k] = x.split('|');
        return d !== undefined && k !== undefined && this.isRemovedKey(d, k);
      });
    } catch {
      return null;
    }
  }

  /**
   * A device paired by QR inherits what the pairing device knew of the current key: the removals
   * its handoff carried (#131 review S4). Kept only when this till knows nothing of the key yet;
   * read back only as far as this till itself holds them as removed (`keyRemovals`).
   */
  async inheritKeyRemovals(removed: readonly string[]): Promise<void> {
    const raw = await this.opts.state.get(KEY_REMOVALS_STATE);
    if (raw !== null) {
      try {
        if ((JSON.parse(raw) as { kid?: unknown }).kid === this.r.keys.kid) return;
      } catch {
        // a damaged row: replaced below
      }
    }
    await this.opts.state.set(
      KEY_REMOVALS_STATE,
      JSON.stringify({ kid: this.r.keys.kid, removed: removed.slice(0, MAX_INHERITED_REMOVALS) }),
    );
  }

  /**
   * The relay's time now, as far as this till can tell: its own clock corrected by the relay's
   * last `Date` header (one-second precision; the local clock when none has been seen). Removal
   * notices, asks and key handoffs are dated by it.
   */
  relayNow(): number {
    // Only within an hour of this till's own clock (#128 review M2): a lying relay could otherwise
    // date the owner's removal days back (so it is superseded and the stolen device keeps the
    // key) or a handoff hours back. An hour can never reach the day of the supersede margin.
    if (Math.abs(this.clockOffset) > MAX_RELAY_CLOCK_OFFSET_MS) throw new ClockSkewError();
    return this.now() + this.clockOffset;
  }

  /** The key id this till seals under now. */
  get kid(): string {
    return this.r.keys.kid;
  }

  /** Key ids this till moved away from (the app keeps them with the key). */
  get retiredKids(): string[] {
    return [...this.r.retiredKids];
  }

  /**
   * Follows the relay's key handoffs from this till's key id (ADR-026, part c): the chain to its
   * tip is checked as a whole by `verifyRekeyChain` against this till's licence and the removals
   * it knows, every key is opened with its own device key, and only then does it switch through
   * them in order. Returns how many keys it moved through. Throws `RekeyRefusedError`:
   * `no_message` (none from this key id), `chain_incomplete` (the chain ends handing the key to a
   * device known to be removed: wait for the next link), or a refusal.
   */
  async followRekey(): Promise<number> {
    const ctx = {
      licence: this.r.licence,
      deviceId: this.r.deviceId,
      currentKid: this.r.keys.kid,
      retiredKids: this.r.retiredKids,
      nowMs: this.now(),
      removed: (d: string, k: string) => this.isRemovedKey(d, k),
    };
    // The whole chain to its tip first (#128 review M3): a relay that answers in parts is asked
    // again from where it stopped, and nothing is switched until the chain as a whole checks out.
    const collected: unknown[] = [];
    let from = this.r.keys.kid;
    for (let round = 0; round < MAX_REKEY_CHAIN; round += 1) {
      const res = await this.send('GET', `${SYNC_PATHS.rekey}?from=${from}`);
      const chain = ((await res.json()) as { messages?: unknown }).messages;
      const list = Array.isArray(chain) ? chain : [];
      if (list.length === 0) break;
      collected.push(...list);
      const v = await verifyRekeyChain(collected, ctx);
      // Ask on from the newest key reached (the relay may answer in parts), until it has nothing.
      const tip = v.ok
        ? v.messages.at(-1)?.newKid
        : v.reason === 'chain_incomplete'
          ? v.tipKid
          : undefined;
      if (!tip || tip === from) break;
      from = tip;
    }
    const v = await verifyRekeyChain(collected, ctx);
    if (!v.ok) throw new RekeyRefusedError(v.reason);
    const self = this.r.licence.devices.find((d) => d.deviceId === this.r.deviceId);
    if (!this.r.keyAgreement || !self) throw new RekeyRefusedError('no_key_agreement');
    // Every key of the chain opens before any is taken.
    const keys: Uint8Array[] = [];
    try {
      for (const m of v.messages) keys.push(await openRekey(m, self, this.r.keyAgreement));
    } catch {
      for (const k of keys) k.fill(0);
      throw new RekeyRefusedError('cannot_open');
    }
    for (let i = 0; i < v.messages.length; i += 1) {
      const key = keys[i] as Uint8Array;
      // The notices that left devices out bound them here too, kept before the switch. One signed
      // by a device whose removal a LATER link carries was signed before it: taken, whatever this
      // till learned meanwhile (removal-notice hardening, the chain's order)...
      const link = v.messages[i] as RekeyMessage;
      const later = new Set(
        v.messages.slice(i + 1).flatMap((m) => m.notices.map((n) => `${n.deviceId}|${n.pubKey}`)),
      );
      const signerKey = (n: RemovalNotice) => {
        const d = this.r.licence.devices.find((x) => x.deviceId === n.by);
        return d ? `${d.deviceId}|${d.pubKey}` : '';
      };
      // ...when the link's maker is not a device known to be removed (so not the notice's own
      // signer either, #135 review M1): only then does the order say when it was signed.
      const maker = this.r.licence.devices.find((x) => x.deviceId === link.by);
      const honestMaker = maker !== undefined && !this.isRemovedKey(maker.deviceId, maker.pubKey);
      await this.applyRemovalNotices(link.notices, true, {
        held: new Set(
          link.notices.filter((n) => honestMaker && later.has(signerKey(n))).map(noticeId),
        ),
      });
      await this.switchKey(
        await deriveSyncKeys(key, this.r.licence.licenceId),
        (v.messages[i] as RekeyMessage).notices,
      );
      await this.r.onRekey?.(key);
      key.fill(0);
    }
    return v.messages.length;
  }

  private async compactOnce(
    target: SyncKeys,
    scrub: ((op: ChainedSyncOp) => ChainedSyncOp | Promise<ChainedSyncOp>) | undefined,
    /** A rekey: the new key, handed to the other tills in the commit. */
    newKey?: Uint8Array,
  ): Promise<{ epoch: string; cursor: string }> {
    const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    interface Buf {
      ops: ChainedSyncOp[];
      atts: Attestation[];
      bytes: number;
      scrubbed: Set<string>;
    }
    const empty = (): Buf => ({ ops: [], atts: [], bytes: 0, scrubbed: new Set() });
    const buffers = new Map<string, Buf>();
    /** Ops the scrub changed: the relay records them as erased (ADR-024). */
    const erased: { d: string; s: number }[] = [];
    /** Parts sealed before the compaction began: spooled (not held), streamed up once it has an id. */
    const spool = await (this.opts.spool ?? (() => Promise.resolve(memoryPartSpool())))();
    let spooled = 0;
    let id: string | null = null;
    let beganAt: number | null = null;
    // The base is compressed when every till reads that (R2-P2), like any batch.
    const compress = await this.compressWrites();
    try {
      const flush = async (device: string) => {
        const buf = buffers.get(device);
        if (!buf || buf.ops.length === 0) return;
        const sealOf = (ops: readonly ChainedSyncOp[], atts: readonly Attestation[]) =>
          sealSegment(target, device, ops, atts, (op) => buf.scrubbed.has(op.id), { compress });
        let parts: Uint8Array[];
        try {
          parts = [await sealOf(buf.ops, buf.atts)];
        } catch (e) {
          // Sizes are estimated from each batch's own plaintext; one written in an unusual form
          // (numbers as 1e9) comes out bigger. Seal one signed range at a time instead.
          if (!(e instanceof BatchTooLargeError) || buf.atts.length < 2) throw e;
          parts = [];
          for (const a of buf.atts) {
            parts.push(
              await sealOf(
                buf.ops.filter((op) => op.seq >= a.f && op.seq <= a.to),
                [a],
              ),
            );
          }
        }
        for (const sealed of parts) {
          if (id === null) await spool.put(spooled++, sealed);
          else await this.send('POST', `${SYNC_PATHS.compact}part?id=${id}`, sealed);
        }
        buffers.set(device, empty());
      };
      const take = async (b: OpenedPulled) => {
        const ops: ChainedSyncOp[] = [];
        const scrubbedHere = new Set<string>();
        /** Bytes a scrubbed payload grew by (a scrub normally shrinks it). */
        let grown = 0;
        for (const op of b.ops) {
          const kept = scrub ? await scrub(op) : op;
          let changed = false;
          // The same op given back is unchanged: nothing to check or compare.
          if (kept !== op) {
            if (
              kept.id !== op.id ||
              kept.seq !== op.seq ||
              kept.deviceId !== op.deviceId ||
              kept.tenantId !== op.tenantId ||
              kept.prevHash !== op.prevHash ||
              kept.hash !== op.hash
            ) {
              throw new Error('scrub may change an op payload only, never its id, place or hash');
            }
            const before = JSON.stringify(op.payload);
            const after = JSON.stringify(kept.payload);
            changed = after !== before;
            if (changed)
              grown += Math.max(0, utf8.encode(after).length - utf8.encode(before).length);
          }
          if (changed) erased.push({ d: op.deviceId, s: op.seq });
          if (changed || b.scrubbed.has(op.id) || this.r.isScrubbed?.(kept)) {
            scrubbedHere.add(op.id);
          }
          ops.push(kept);
        }
        // The batch's own plaintext (less its signatures) bounds its ops; add the attestations it
        // brings, once, and anything a scrub added: no second serialisation of every op just to
        // size it (R2-P8; review #159).
        const size = b.opsBytes + JSON.stringify(b.atts).length + grown;
        const buf = buffers.get(b.device) ?? empty();
        if (
          buf.ops.length > 0 &&
          (buf.bytes + size > BATCH_PLAINTEXT_BUDGET ||
            buf.ops.length + ops.length > SYNC_LIMITS.maxOpsPerBatch)
        ) {
          buffers.set(b.device, buf);
          await flush(b.device);
        }
        const cur = buffers.get(b.device) ?? empty();
        cur.ops.push(...ops);
        cur.atts.push(...b.atts);
        cur.bytes += size;
        for (const x of scrubbedHere) cur.scrubbed.add(x);
        buffers.set(b.device, cur);
      };
      /** Pulls, scrubs and seals every batch after `from`, up to `upTo` (or the head). */
      const readThrough = async (from: string | null, upTo: number | null) => {
        let after = from;
        for (;;) {
          const page = await this.verifiedBatches(after, { includeOwnAfterSeq: 0 });
          for (const b of page.batches) {
            if (upTo !== null && (parseCursor(b.cursor)?.n ?? 0) > upTo) return after;
            await take(b);
            after = b.cursor;
          }
          if (!page.more) return after;
          after = page.next;
        }
      };
      // Most of the work comes first, before the compaction begins: the history is pulled,
      // scrubbed and sealed while nothing is held. Then the relay fixes where the base ends (its
      // head at the begin; during a rekey it holds old-key writes back from then on, at most 20
      // minutes), the few batches since are read, and the parts go up.
      // First a cheap check that it may begin at all (#131 review M2): a pharmacy past the day's
      // compactions or key changes, or another till compacting, is told before the whole history
      // is read. A relay without the check begins for real: that begin is used, and read after.
      const pre = (await (
        await this.send(
          'POST',
          `${SYNC_PATHS.compact}begin`,
          json({ upTo: '0', kid: target.kid, check: true }),
        )
      ).json()) as { check?: unknown; id?: string; upTo?: string };
      const checked = pre.check === true;
      const early = checked ? await readThrough(null, null) : null;
      const begun = checked
        ? ((await (
            await this.send(
              'POST',
              `${SYNC_PATHS.compact}begin`,
              json({ upTo: '0', kid: target.kid }),
            )
          ).json()) as { id: string; upTo: string })
        : { id: String(pre.id), upTo: String(pre.upTo) };
      id = begun.id;
      beganAt = this.now();
      const upTo = parseCursor(begun.upTo);
      const read = early === null ? null : parseCursor(early);
      if (!upTo || (read && (read.epoch !== upTo.epoch || read.n > upTo.n))) {
        // Another compaction moved the relay on meanwhile.
        throw new SyncHttpError(409, 'compaction_stale', 'The relay changed. Start again.');
      }
      // The early parts go first: per device the parts must continue the chain in order.
      for (let i = 0; i < spooled; i++) {
        await this.send('POST', `${SYNC_PATHS.compact}part?id=${id}`, await spool.get(i));
      }
      if (upTo.n > (read?.n ?? 0)) await readThrough(early, upTo.n);
      for (const device of buffers.keys()) await flush(device);
      // A rekey carries the signed key handoff for the other tills (ADR-026, part c), made after
      // every pull of this run, so it counts any removal notice that arrived meanwhile (#128 S6).
      const handoff = newKey ? await this.buildHandoff(newKey) : undefined;
      this.committedNotices = handoff?.notices ?? null;
      return (await (
        await this.send(
          'POST',
          `${SYNC_PATHS.compact}commit?id=${id}`,
          json({ erased: erasedRanges(erased), ...(handoff ? { rekey: handoff } : {}) }),
        )
      ).json()) as { epoch: string; cursor: string };
    } catch (e) {
      // Out of time (ADR-026): retrying on the same line would only use up the day's budget.
      // Any other `compaction_stale` (another till's compaction, a wipe) is retried as before.
      if (e instanceof SyncHttpError && e.code === 'compaction_expired') {
        throw new CompactionTooSlowError(beganAt === null ? null : this.now() - beganAt);
      }
      throw e;
    } finally {
      await spool.clear();
    }
  }

  /**
   * Deletes the pharmacy's whole cloud copy (all tills start over; each pushes its ledger again,
   * which rebuilds the copy). The storage is freed. Kept: the licence revision mark, the sync key
   * id (only the same key may write afterwards; `forgetKey` lets a newly paired key in) and the
   * record of erased ops (an unscrubbed copy is still refused).
   */
  /**
   * Asks the relay to wipe the pharmacy's cloud copy. It waits 24 hours (`pending`), and every till
   * can cancel it meanwhile; only the public test licence's copy is wiped at once (`epoch`).
   */
  async wipe(
    options: { forgetKey?: boolean } = {},
  ): Promise<{ epoch: string } | { pending: PendingWipeInfo }> {
    const body = new TextEncoder().encode(
      JSON.stringify({
        confirm: this.r.keys.tenant,
        ...(options.forgetKey ? { forgetKey: true } : {}),
      }),
    );
    const res = (await (await this.send('POST', SYNC_PATHS.wipe, body)).json()) as {
      epoch?: unknown;
      pending?: unknown;
    };
    const pending = pendingWipeOf(res.pending);
    if (pending) {
      this.waitingWipe = pending;
      return { pending };
    }
    if (typeof res.epoch !== 'string') {
      throw new SyncHttpError(502, 'server', 'The cloud gave an unexpected answer to a wipe');
    }
    this.acked = null;
    this.ackedLoaded = false;
    this.ackedVerified = false;
    this.outbox = [];
    return { epoch: res.epoch };
  }

  /** Commits the signed reset once, even when a retry only has the previous key. */
  async resetPharmacy(reset: PharmacyReset): Promise<{ epoch: string }> {
    const body = new TextEncoder().encode(JSON.stringify(reset));
    const result = (await (await this.send('POST', SYNC_PATHS.reset, body)).json()) as {
      epoch?: unknown;
    } | null;
    if (typeof result?.epoch !== 'string' || !/^[0-9a-f]{16}$/.test(result.epoch)) {
      throw new SyncHttpError(
        502,
        'server',
        'The relay did not confirm the pharmacy reset. Try again.',
      );
    }
    return { epoch: result.epoch };
  }

  // ---------------------------------------------------------------- head beacons

  /**
   * Publishes this till's view of every device's head (seq and hash), signed and sealed, as its
   * beacon. Other tills compare it with what they can pull (`compareBeacons`).
   */
  async publishBeacon(
    view: Readonly<Record<string, { seq: number; hash: string }>>,
  ): Promise<void> {
    const at = this.now();
    const { epoch } = await this.heads();
    const beacon: BeaconBody = { v: 1, at, devices: { ...view } };
    await this.putBlob(
      await beaconKeyFor(this.r.deviceId),
      new TextEncoder().encode(JSON.stringify(beacon)),
      at,
    );
    this.lastBeaconAt = { at, epoch };
    this.beaconLoaded = true;
    await this.opts.state.set(this.key('beaconAt'), `${String(at)}:${epoch}`);
  }

  /** When (and in which relay epoch) this till last wrote its beacon. */
  private async loadBeaconAt(): Promise<{ at: number; epoch: string } | null> {
    if (!this.beaconLoaded) {
      const raw = await this.opts.state.get(this.key('beaconAt'));
      const m = raw === null ? null : /^(\d{1,15}):([0-9a-f]{16})$/.exec(raw);
      this.lastBeaconAt = m ? { at: Number(m[1]), epoch: m[2] as string } : null;
      this.beaconLoaded = true;
    }
    return this.lastBeaconAt;
  }

  /** Every till's latest beacon, each verified (signed by the till its name belongs to). */
  async readBeacons(): Promise<Beacon[]> {
    const { blobs } = (await (
      await this.send('GET', `${SYNC_PATHS.blobs}?prefix=beacon/`)
    ).json()) as { blobs: { key: string; device: string }[] };
    const out: Beacon[] = [];
    for (const b of blobs) {
      let opened: OpenedBlob;
      try {
        opened = await this.getBlobVerified(b.key);
      } catch (e) {
        if (e instanceof SyncCryptoError || (e instanceof SyncHttpError && e.status === 404)) {
          continue;
        }
        throw e;
      }
      if (!this.r.licence.devices.some((d) => d.deviceId === opened.deviceId)) continue;
      if ((await beaconKeyFor(opened.deviceId)) !== b.key) continue;
      try {
        const body = JSON.parse(new TextDecoder().decode(opened.data)) as BeaconBody;
        if (body.v !== 1 || typeof body.at !== 'number' || typeof body.devices !== 'object')
          continue;
        out.push({ deviceId: opened.deviceId, at: body.at, devices: body.devices });
      } catch {
        continue;
      }
    }
    return out;
  }

  /**
   * Compares the other tills' beacons with this till's ledger (`local`) and the relay's heads.
   * A `fork` is a device whose op at some seq has another hash there than here. `behind` is a
   * device another till saw further than this till has, for longer than `graceMs`, although the
   * relay says it holds it that far: the relay may be withholding batches from this till. (A
   * beacon past the relay's own head is a producer that has not pushed yet: offline or over
   * quota, nothing withheld.) `rollback` is this till's own beacon served older than it last
   * wrote, and `missing` that beacon gone; both survive a restart. The engine shows the owner
   * what it finds.
   */
  async compareBeacons(
    local: {
      headOf(deviceId: string): { seq: number; hash: string } | null;
      hashAt(deviceId: string, seq: number): string | null;
    },
    options: { graceMs?: number } = {},
  ): Promise<HeadFinding[]> {
    const grace = options.graceMs ?? 10 * 60_000;
    const now = this.now();
    const findings: HeadFinding[] = [];
    const mine0 = await this.loadBeaconAt();
    const beacons = await this.readBeacons();
    const relay = await this.heads();
    // A compaction or wipe deletes every blob: a beacon from an earlier epoch is not owed.
    const mineAt = mine0 !== null && mine0.epoch === relay.epoch ? mine0.at : null;
    let sawOwn = false;
    for (const b of beacons) {
      if (b.deviceId === this.r.deviceId) {
        sawOwn = true;
        if (mineAt !== null && b.at < mineAt) {
          findings.push({ kind: 'rollback', device: b.deviceId, reportedBy: b.deviceId, seq: 0 });
        }
        continue;
      }
      for (const [device, seen] of Object.entries(b.devices)) {
        if (!Number.isSafeInteger(seen.seq) || typeof seen.hash !== 'string') continue;
        const mine = local.headOf(device);
        if (mine && mine.seq >= seen.seq) {
          const here = local.hashAt(device, seen.seq);
          if (here !== null && here !== seen.hash) {
            findings.push({ kind: 'fork', device, reportedBy: b.deviceId, seq: seen.seq });
          }
        } else if (now - b.at > grace) {
          if ((relay.devices[device] ?? 0) < seen.seq) continue;
          findings.push({
            kind: 'behind',
            device,
            reportedBy: b.deviceId,
            seq: seen.seq,
            mine: mine?.seq ?? 0,
          });
        }
      }
    }
    if (!sawOwn && mineAt !== null) {
      findings.push({
        kind: 'missing',
        device: this.r.deviceId,
        reportedBy: this.r.deviceId,
        seq: 0,
      });
    }
    return findings;
  }

  /**
   * Other devices' ops after `cursor`, page by page, oldest first. Each page is opened and
   * verified before it is yielded. The cursor is NOT saved here: call `commitCursor` once the
   * page's ops are applied, so a crash pulls them again (ingest is idempotent). A cursor this
   * relay does not recognise starts over from the beginning (ingest skips what it has).
   */
  async *pull(cursor: string | null): AsyncIterable<{ ops: ChainedSyncOp[]; cursor: string }> {
    let after: string | null = cursor;
    for (;;) {
      let page: PullPage;
      try {
        page = await this.pullPage(after);
      } catch (e) {
        if (e instanceof SyncHttpError && e.code === 'cursor_ahead' && after !== null) {
          after = null;
          continue;
        }
        throw e;
      }
      if (page.cursor !== (after ?? '0') || page.ops.length > 0) {
        yield { ops: page.ops, cursor: page.cursor };
      }
      if (!page.more) return;
      after = page.cursor;
    }
  }

  async savedCursor(): Promise<string | null> {
    return this.opts.state.get(this.key('pullCursor'));
  }

  /** Records that everything up to `cursor` is applied locally. Never moves back in one epoch. */
  async commitCursor(cursor: string): Promise<void> {
    if (!CURSOR_RE.test(cursor)) throw new Error('Not a sync cursor');
    const prev = await this.savedCursor();
    const p = prev === null ? null : parseCursor(prev);
    const c = parseCursor(cursor);
    if (p && c && p.epoch === c.epoch && p.n >= c.n) return;
    await this.opts.state.set(this.key('pullCursor'), cursor);
  }

  /** The relay's heads. Says which envelope version this device reads (`rv`, R2-P2). */
  async heads(attempts = this.maxAttempts): Promise<HeadsResponse> {
    return (await (
      await this.send(
        'GET',
        `${SYNC_PATHS.heads}?rv=${String(SYNC_READER_VERSION)}`,
        undefined,
        attempts,
      )
    ).json()) as HeadsResponse;
  }

  /**
   * Whether this device may write compressed (version 2) batches: only once every till on the
   * licence has said it reads them (R2-P2). Asked of the relay at most every
   * `COMPRESSION_CHECK_MS`; when it cannot be asked, or a relay does not keep readers, version 1.
   */
  private async compressWrites(): Promise<boolean> {
    const now = this.now();
    const valid = this.compression?.failed ? READER_CHECK_RETRY_MS : COMPRESSION_CHECK_MS;
    if (this.compression && now - this.compression.at < valid) {
      return this.compression.ok;
    }
    let readers: Record<string, number> | undefined;
    try {
      // Asked once: a push must not wait for retries of a question it can do without.
      readers = (await this.heads(1)).readers;
    } catch {
      // Not asked again for a minute (each ask is a signed request that may fail again): version 1
      // until then (review #160).
      this.compression = { at: now, ok: false, failed: true };
      return false;
    }
    const devices = this.r.licence.devices;
    const ok =
      readers !== undefined &&
      devices.length > 0 &&
      devices.every((d) => (readers[d.deviceId] ?? 0) >= ENVELOPE_COMPRESSED);
    this.compression = { at: now, ok };
    return ok;
  }

  // ---------------------------------------------------------------- pairing

  /**
   * Registers a fresh pairing token (valid 24 hours) and returns it. Put it in the pairing QR: a
   * device the vendor adds later proves it holds it when it fetches its licence
   * (`fetchLicenceForDevice`), so that endpoint is useless to anyone without the QR.
   */
  async createPairingToken(): Promise<string> {
    const raw = new Uint8Array(24);
    crypto.getRandomValues(raw);
    const token = toB64u(raw);
    const body = new TextEncoder().encode(JSON.stringify({ hash: await sha256Hex(token) }));
    await this.send('POST', SYNC_PATHS.pairing, body);
    return token;
  }

  /**
   * What became of a pairing token this till registered (#88): `waiting` (nobody claimed it yet),
   * `claimed` by a device (with its id) that has no licence yet, `used` (that device got its
   * licence), or `expired`. `refused` counts other devices that tried it after the claim: more than
   * none means someone else had the code (a photo of the screen).
   */
  async pairingStatus(token: string): Promise<PairingStatus> {
    const body = new TextEncoder().encode(JSON.stringify({ hash: await sha256Hex(token) }));
    const r = (await (await this.send('POST', SYNC_PATHS.pairingStatus, body)).json()) as {
      state?: unknown;
      device?: unknown;
      pubKey?: unknown;
      refused?: unknown;
    };
    const state =
      r.state === 'claimed' || r.state === 'used' || r.state === 'waiting' ? r.state : 'expired';
    return {
      state,
      ...(typeof r.device === 'string' ? { device: r.device } : {}),
      ...(typeof r.pubKey === 'string' && /^[0-9a-f]{64}$/.test(r.pubKey)
        ? { pubKey: r.pubKey }
        : {}),
      refused: typeof r.refused === 'number' && r.refused > 0 ? Math.floor(r.refused) : 0,
    };
  }

  // ---------------------------------------------------------------- blobs

  /**
   * Stores a blob sealed and signed by this device. `version` (default: now) must not go down for
   * one name; a snapshot is `snapshot/<this device>`.
   */
  /**
   * Stores a sealed blob. A snapshot (`snapshot/…`) states the cursor its ledger has ingested
   * through (`ingestedCursor`, default the saved pull cursor): once the relay has recorded an
   * erasure, it refuses a snapshot from a till that has not ingested through the last
   * compaction's base (its ledger may still hold the erased data).
   */
  async putBlob(
    key: string,
    data: Uint8Array,
    version: number = this.now(),
    options: { ingestedCursor?: string | null } = {},
  ): Promise<void> {
    if (!BLOB_KEY_RE.test(key)) throw new Error('Not a valid file name');
    const sealed = await sealBlob(this.r.keys, this.r.deviceId, key, data, version, this.r.signer);
    if (sealed.length > SYNC_LIMITS.maxBlobBytes) throw new Error('The file is too large to sync');
    let path = `${SYNC_PATHS.blob}${key}`;
    if (key.startsWith('snapshot/')) {
      const through =
        options.ingestedCursor !== undefined ? options.ingestedCursor : await this.savedCursor();
      if (through !== null && CURSOR_RE.test(through)) path += `?ingested=${through}`;
    }
    await this.send('PUT', path, sealed);
  }

  /** The blob's bytes, its writer verified (`getBlobVerified` also says who and which version). */
  async getBlob(key: string): Promise<Uint8Array> {
    return (await this.getBlobVerified(key)).data;
  }

  async getBlobVerified(key: string): Promise<OpenedBlob> {
    if (!BLOB_KEY_RE.test(key)) throw new Error('Not a valid file name');
    const res = await this.send('GET', `${SYNC_PATHS.blob}${key}`);
    return openBlob(this.r.keys, key, new Uint8Array(await res.arrayBuffer()), this.r.deviceKey);
  }

  // ---------------------------------------------------------------- notifications

  /**
   * Calls `onNew(cursor)` when the relay holds something past the caller's position (`after`,
   * e.g. the engine's cursor) and past what was already announced. Uses a WebSocket (a short
   * single-use ticket from an authenticated request, since a browser cannot sign a WebSocket); with
   * no WebSocket, or after repeated failures, it asks `wait` (which answers at once) every
   * `POLL_IDLE_MS` while nothing is new. The message carries a cursor only.
   */
  subscribe(
    onNew: (cursor: string) => void,
    options: {
      /** Where the caller has pulled to (the engine's own cursor); news is anything past it. */
      after?: () => string | null;
    } = {},
  ): () => void {
    let stopped = false;
    let socket: WebSocketLike | null = null;
    let failures = 0;
    let last: string | null = null;
    /** The later of what was already announced and what the caller has pulled. */
    const floor = (): string | null => {
      const a = options.after?.() ?? null;
      if (a !== null && CURSOR_RE.test(a) && (last === null || cursorAfter(a, last))) return a;
      return last;
    };
    const notify = (cursor: unknown): boolean => {
      if (typeof cursor !== 'string' || !CURSOR_RE.test(cursor)) return false;
      if (!cursorAfter(cursor, floor())) return false;
      last = cursor;
      onNew(cursor);
      return true;
    };
    const poll = async () => {
      let attempt = 0;
      let askedAt: number | null = null;
      while (!stopped && !this.closed) {
        // Unattended for a while: ask less often (a minute's sleep, then look again).
        const quiet = (this.opts.quietMs?.() ?? 0) >= POLL_QUIET_AFTER_MS;
        if (quiet && askedAt !== null && this.now() - askedAt < POLL_QUIET_MS) {
          await this.sleep(POLL_IDLE_MS);
          continue;
        }
        try {
          askedAt = this.now();
          const res = (await (
            await this.once('GET', `${SYNC_PATHS.wait}?after=${floor() ?? '0'}`)
          ).json()) as { head: string };
          attempt = 0;
          notify(res.head);
          await this.sleep(POLL_IDLE_MS);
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
        void poll();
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
            // The owner asked this device to send everything, then retire: sync now.
            else if (msg.op === 'removing') onNew(floor() ?? '0');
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
        if (e instanceof SyncHttpError && !e.retryable && e.code !== 'not_enabled') {
          // No ticket service (e.g. 503 without a ticket key): poll instead.
          failures = 3;
        } else if (e instanceof SyncHttpError && !e.retryable) {
          return;
        } else {
          failures++;
          await this.sleep(this.backoffMs(Math.min(failures, 6)));
        }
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

/** `sha256(origin | licenceId | kid)`, first 16 bytes in hex. */
export async function relayIdOf(baseUrl: string, licenceId: string, kid: string): Promise<string> {
  return (await sha256Hex(`${new URL(baseUrl).origin}|${licenceId}|${kid}`)).slice(0, 32);
}

/**
 * The newest licence revision for a device that cannot authenticate the normal way (#88): a
 * device the vendor has just added (a phone joining) proves it holds the pairing token from the QR
 * (`pairingToken`; only a proof made with it is sent), or a till whose copy is older sends that copy
 * (`currentLicence`). Either way the request is signed with the device key. Returns the licence
 * JSON text, or null when the server has none listing this device yet (or the token is unknown or
 * expired). Throws `SyncHttpError` `pairing_used` when another device already used the code.
 * Install it only after verifying it as usual.
 */
export async function fetchLicenceForDevice(
  input: {
    baseUrl: string;
    licenceId: string;
    deviceId: string;
    /** The sync key's id (`deriveSyncKeys(syncKey, licenceId).kid`): routes test-licence tenants. */
    kid: string;
    signer: DeviceProofSigner;
    fetch?: (request: Request) => Promise<Response>;
  } & (
    | {
        pairingToken: string;
        /**
         * This device's public key (hex). The relay checks the request's signature against it
         * BEFORE the code is claimed, and binds the claim to it: only a licence listing this
         * device with this key is handed out (#88).
         */
        pubKey: string;
      }
    | { currentLicence: string }
  ),
): Promise<string | null> {
  if (!KID_RE.test(input.kid)) throw new Error('Not a key id');
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const how =
    'pairingToken' in input
      ? {
          mac: await pairingMac(
            await sha256Hex(input.pairingToken),
            input.licenceId,
            input.deviceId,
            nonce,
          ),
          pubKey: input.pubKey,
        }
      : { current: input.currentLicence };
  const body = new TextEncoder().encode(
    JSON.stringify({
      licenceId: input.licenceId,
      deviceId: input.deviceId,
      kid: input.kid,
      nonce,
      ...how,
    }),
  );
  const proof = await input.signer(SYNC_LICENCE_PURPOSE, await sha256Hex(body));
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  let res: Response;
  try {
    res = await doFetch(
      new Request(new URL(SYNC_PATHS.licence, input.baseUrl).toString(), {
        method: 'POST',
        headers: { [SYNC_DEVICE_HEADER]: proof, 'content-type': 'application/json' },
        body,
      }),
    );
  } catch {
    throw new SyncHttpError(0, 'network', 'The sync server cannot be reached');
  }
  if (res.status === 404) return null;
  if (res.status === 409) {
    throw new SyncHttpError(409, 'pairing_used', 'This code was already used by another device');
  }
  if (!res.ok) {
    throw new SyncHttpError(
      res.status,
      res.status === 503 ? 'not_enabled' : res.status >= 500 ? 'server' : 'invalid_request',
      'The licence could not be fetched',
    );
  }
  return ((await res.json()) as { licence: string }).licence;
}

/**
 * For the vendor's signing tool (#88): did this device, with this public key, claim a pairing code
 * of this pharmacy that its activation request's `joinProof` (`pairingJoinProof`) was made with?
 * No licence is needed: the answer says nothing a stranger could use. `kid` routes test licences.
 */
export async function checkPairingClaim(input: {
  baseUrl: string;
  licenceId: string;
  deviceId: string;
  pubKey: string;
  joinProof: string;
  kid?: string;
  fetch?: (request: Request) => Promise<Response>;
}): Promise<{ claimed: boolean; used: boolean; refused: number }> {
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  const body = JSON.stringify({
    licenceId: input.licenceId,
    deviceId: input.deviceId,
    pubKey: input.pubKey,
    join: input.joinProof,
    ...(input.kid ? { kid: input.kid } : {}),
  });
  let res: Response;
  try {
    res = await doFetch(
      new Request(new URL(SYNC_PATHS.pairingCheck, input.baseUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    );
  } catch {
    throw new SyncHttpError(0, 'network', 'The sync server cannot be reached');
  }
  if (res.status === 404) return { claimed: false, used: false, refused: 0 };
  if (!res.ok) {
    throw new SyncHttpError(
      res.status,
      res.status >= 500 ? 'server' : 'invalid_request',
      'The pairing check failed',
    );
  }
  const r = (await res.json()) as { claimed?: unknown; used?: unknown; refused?: unknown };
  return {
    claimed: r.claimed === true,
    used: r.used === true,
    // Other devices tried the code: do not sign without the owner (#88).
    refused: typeof r.refused === 'number' && r.refused > 0 ? Math.floor(r.refused) : 0,
  };
}

export function createCloudTransport(opts: CloudTransportOptions): CloudSyncTransport {
  return new CloudSyncTransport(opts);
}

/**
 * The interface the sync engine (ADR-025) drives. The engine keeps the cursor and the pushed seq in
 * its own ledger table, keyed by `relayId`, in the same transaction as the ingest, so this adapter
 * keeps no state of its own beyond the last cursor its `pull` returned (for `subscribe`).
 */
export interface CloudOpRelay {
  readonly kind: 'cloud';
  /** Key the engine's sync state by this (see `CloudSyncTransport.relayId`). */
  readonly relayId: string;
  /**
   * See `OpRelay.catchUpPageSize`. Undefined until this ledger holds every removed device's
   * history, so an atomic page is never a catch-up page (review #160).
   */
  readonly catchUpPageSize: number | undefined;
  /** See `RelayPushResult`: branch on `conflict`. */
  push(deviceId: string, ops: readonly ChainedSyncOp[]): Promise<RelayPushResult>;
  /**
   * One page after `cursor`. `reset: true` means the relay did not recognise the cursor (it was
   * re-created, or this is another server) and the page starts from the beginning: keep
   * ingesting (it is idempotent) and store the new cursor.
   */
  pull(
    cursor: string | null,
    limit: number,
    options?: { includeOwnAfterSeq?: number; deferredHistory?: Set<string> },
  ): Promise<RelayPullResult>;
  /** Calls `onNew(cursor)` when the relay holds something past the cursor `pull` last returned. */
  subscribe(onNew: (cursor: string) => void): () => void;
}

/** Wraps an initialised cloud transport for the engine: one shot, no queue, nothing persisted. */
export function asOpRelay(transport: CloudSyncTransport): CloudOpRelay {
  let pulledTo: string | null = null;
  return {
    kind: 'cloud',
    get relayId() {
      return transport.relayId;
    },
    get catchUpPageSize() {
      return transport.removedHistoryHeld() ? CATCH_UP_PAGE_OPS : undefined;
    },
    subscribe: (onNew) => transport.subscribe(onNew, { after: () => pulledTo }),
    push: (deviceId, ops) => {
      if (deviceId !== transport.deviceId) {
        return Promise.reject(new Error('The relay pushes only its own device'));
      }
      return transport.pushOnce(ops);
    },
    pull: async (cursor, limit, options = {}) => {
      const opts = {
        limit,
        deferredHistory: options.deferredHistory ?? new Set<string>(),
        ...(options.includeOwnAfterSeq !== undefined
          ? { includeOwnAfterSeq: options.includeOwnAfterSeq }
          : {}),
      };
      let reset = false;
      let page: PullPage;
      try {
        page = await transport.pullPage(cursor, opts);
      } catch (e) {
        if (!(e instanceof SyncHttpError) || e.code !== 'cursor_ahead') throw e;
        reset = cursor !== null;
        page = await transport.pullPage(null, opts);
      }
      if (pulledTo === null || reset || cursorAfter(page.cursor, pulledTo)) pulledTo = page.cursor;
      return {
        ops: page.ops,
        cursor: page.cursor,
        more: page.more,
        parts: page.parts,
        ...(reset ? { reset: true as const } : {}),
        ...(page.atomic ? { atomic: true as const } : {}),
        ...(page.historyIssue ? { historyIssue: page.historyIssue } : {}),
        ...(page.checkpoint !== undefined ? { checkpoint: page.checkpoint } : {}),
      };
    },
  };
}

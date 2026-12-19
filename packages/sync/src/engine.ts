/**
 * The sync engine (ADR-025): moves ops between this device's ledger and a relay (the cloud Durable
 * Object, later a LAN hub), and applies other devices' ops through the command bus's verified
 * ingest. Transport-agnostic: encryption and authentication belong to the relay implementation.
 *
 * One round (`syncOnce`) is: PULL every page the relay has after our cursor, then PUSH our own
 * chain after the position the relay acknowledged. Pull comes first so that a device whose ledger
 * is behind its own chain on the relay (restored from an older backup) gets its own later ops back
 * before it could write a conflicting op with the same seq.
 *
 * What is refused, and why, is reported as a `SyncBlock`; the cursor never moves past an op that was
 * not applied, so nothing is skipped silently. The next round tries again from the same place.
 */
import {
  OP_PAYLOAD_SCHEMAS,
  OP_SCHEMA_VERSION,
  unfinishedRestoreIds,
  type CommandBus,
  type Op,
  finishPendingErasures,
} from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import type { ChainedSyncOp, OpRelay, RelayPullResult } from './index.js';

/** What a pulled page of other devices' ops changed, for screens that refresh only that. */
export interface RemoteOpsSummary {
  /** The op types in the page, each once. */
  opTypes: string[];
  /** Every product id the ops' payloads name (`productId`, at any depth). */
  productIds: string[];
  /** Every batch id the ops' payloads name (`batchId`, at any depth). */
  batchIds: string[];
}

/**
 * The op types, products and batches a list of ops touches. Read from the payloads generically (any
 * `productId` / `batchId` key at any depth: a sale's lines, a received batch, a stock move), so a new
 * op type is covered without a table here. A screen decides what each op type means for it.
 */
export function summariseRemoteOps(
  ops: readonly { type: string; payload: unknown }[],
): RemoteOpsSummary {
  const opTypes = new Set<string>();
  const productIds = new Set<string>();
  const batchIds = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'productId' && typeof x === 'string') productIds.add(x);
      else if (k === 'batchId' && typeof x === 'string') batchIds.add(x);
      else walk(x);
    }
  };
  for (const op of ops) {
    opTypes.add(op.type);
    walk(op.payload);
  }
  return { opTypes: [...opTypes], productIds: [...productIds], batchIds: [...batchIds] };
}

/** The relay recorded an op as erased and this device sent the original (ADR-026 `erased_op`). */
function isErasedOpRefusal(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'erased_op';
}

/** Internal marker: the push was refused as `erased_op`; pull and push again. */
const ERASED_OP_REFUSED: SyncBlock = { reason: 'invalid', message: 'erased_op' };

export type SyncBlockReason =
  /** An op from a newer app version (unknown type or envelope version): update this device. */
  | 'update_app'
  | 'removed_history_incomplete'
  | 'removed_history_checking'
  | 'pull_page_limit'
  | 'removed_history_limit'
  | 'removed_history_unverifiable'
  /** An op of another pharmacy reached this ledger: never applied. */
  | 'wrong_pharmacy'
  /** A device chain does not verify (edited or forged op). */
  | 'chain'
  /** A device chain on the relay disagrees with the one here at the same position. */
  | 'fork'
  /** An op arrived before an earlier op of the same device (the relay lost or skipped one). */
  | 'gap'
  /** An op's content does not match its type (should be impossible for a verified chain). */
  | 'invalid'
  /** A restore is half finished on this device: sync waits until it is (ADR-011 §5). */
  | 'restore_unfinished'
  /** An op dated more than a day ahead of this device's clock (a wrong clock on either side). */
  | 'clock'
  /** This device's own ops came from a backup with credentials removed: they cannot be shared. */
  | 'restored_ledger';

export interface SyncBlock {
  reason: SyncBlockReason;
  message: string;
  opId?: string;
  deviceId?: string;
}

export interface SyncReport {
  /** Own ops the relay accepted in this round. */
  pushed: number;
  /** Ops received from the relay in this round (including ones already here). */
  pulled: number;
  /** Ops newly added to this ledger. */
  inserted: number;
  /** Pages whose late ops made the ingest replay the projections (only with `replay: 'now'`). */
  replays: number;
  /** Stored ops wait for a replay (`CommandBus.replayIfDue`), to run when the till is idle. */
  replayDue: boolean;
  blocked: SyncBlock | null;
}

/** An op dated further ahead than this is refused, with a `clock` block naming the device. */
export const MAX_AHEAD_MS = 24 * 3600_000;

export interface SyncEngineOptions {
  /** Ops per pull page asked from the relay. */
  pageSize?: number;
  /** Own ops per push request. */
  pushBatch?: number;
  now?: () => number;
  /** After each pull page: what the round received and added so far (a joining device's progress). */
  onProgress?: (p: { pulled: number; inserted: number }) => void;
  /**
   * After a pull commits changes to the projections, before any further relay requests. `change`
   * says what the page held (op types, and the products and batches its ops name), so a screen can
   * refresh just those instead of everything (R3-M4). `null` when the page made a replay rebuild
   * every projection (anything may have changed). A callback that takes no argument still works.
   */
  onProjectionsCommitted?: (change: RemoteOpsSummary | null) => void;
  /**
   * `defer` (default): a needed projection replay is left due for an idle moment
   * (`CommandBus.replayIfDue`), never run in the middle of a sale. `now`: replay during the pull.
   */
  replay?: 'now' | 'defer';
  /**
   * Whether a `reset` (the relay's log started again) discards the projection checkpoint. Yes for
   * the cloud (a compaction). No for a LAN hub (ADR-027 §3): a new hub epoch re-serves ops this
   * ledger holds, and an op that sorts before the checkpoint drops it anyway (ADR-025 §7).
   */
  discardCheckpointOnReset?: boolean;
  /**
   * A round that has run this long makes no further relay call: the next pull or push throws
   * `SyncRoundTimeoutError` before it starts (never halfway through a page; what was applied
   * stays applied). The LAN uses 60 s (ADR-027 §3), so a hub that answers every request just
   * inside the request timeout cannot hold the engine for ever. Measured with `clock`.
   */
  roundTimeoutMs?: number;
  /** The wall clock for `roundTimeoutMs` (default `Date.now`; `now` may be a test's fixed clock). */
  clock?: () => number;
}

/** A round passed its `roundTimeoutMs` (the next round starts where this one stopped). */
export class SyncRoundTimeoutError extends Error {
  constructor() {
    super('The sync round took too long and stopped. It starts again on the next round.');
    this.name = 'SyncRoundTimeoutError';
  }
}

/**
 * A push-only round through the hub's cloud proxy (ADR-027 §5): what it sent, and whether
 * everything went. Nothing in it is a block: an answer through the proxy can be made up (P2), so a
 * refusal means only "not delivered" and is retried directly.
 */
export interface ProxiedPushReport {
  /** Own ops the proxied relay acknowledged in this round (provisionally). */
  sent: number;
  /** Everything this device holds was acknowledged (provisionally). */
  done: boolean;
}

export interface SyncPosition {
  pullCursor: string | null;
  pushedSeq: number;
  syncedAt: string | null;
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(Object.keys(OP_PAYLOAD_SCHEMAS));

/** Ops applied in one transaction while a big page is applied in steps (R2-P3). */
export const INGEST_STEP_OPS = 500;

/** `sync_local` key (`<key>:<relayId>`) of this device's latest download of a relay's history. */
export const HISTORY_DOWNLOAD_KEY = 'history_download';

/**
 * The ops this device took in while it downloaded a relay's history from the start: a join (a
 * pull from no position) or a start-over (a page with `reset`, the relay moved to a newer epoch).
 * `from` and `to` are `ops` rowids: rows after `from`, up to `to` (null: still downloading). The
 * erasure compaction treats another till's erasure among them as covered (review #183).
 */
export interface HistoryDownload {
  from: number;
  to: number | null;
}

function parseHistoryDownload(value: string | undefined): HistoryDownload | null {
  if (value === undefined) return null;
  try {
    const v = JSON.parse(value) as { from?: unknown; to?: unknown };
    if (typeof v.from !== 'number' || !Number.isFinite(v.from)) return null;
    return { from: v.from, to: typeof v.to === 'number' && Number.isFinite(v.to) ? v.to : null };
  } catch {
    return null;
  }
}

/**
 * A page cut into steps of at most `INGEST_STEP_OPS` ops (whole batches; one bigger batch is a
 * step of its own), each with the cursor of its last batch; the last step takes the page's own
 * cursor, which may lie past its last batch (batches the relay left out). A page without `parts`,
 * or whose parts do not add up, is one step.
 */
export function ingestSteps(
  page: Pick<RelayPullResult, 'ops' | 'parts'>,
  pageCursor: string,
): Array<{ ops: ChainedSyncOp[]; cursor: string }> {
  const parts = page.parts;
  if (
    !parts ||
    page.ops.length <= INGEST_STEP_OPS ||
    parts.reduce((n, p) => n + p.ops, 0) !== page.ops.length
  ) {
    return [{ ops: page.ops, cursor: pageCursor }];
  }
  const steps: Array<{ ops: ChainedSyncOp[]; cursor: string }> = [];
  let start = 0;
  let count = 0;
  let cursor = pageCursor;
  for (const part of parts) {
    if (count > 0 && count + part.ops > INGEST_STEP_OPS) {
      steps.push({ ops: page.ops.slice(start, start + count), cursor });
      start += count;
      count = 0;
    }
    count += part.ops;
    cursor = part.cursor;
  }
  steps.push({ ops: page.ops.slice(start), cursor: pageCursor });
  return steps;
}

/** Ops cut into steps of at most `INGEST_STEP_OPS`, none of which moves the cursor. */
function stepsWithoutCursor(
  ops: readonly ChainedSyncOp[],
): Array<{ ops: ChainedSyncOp[]; cursor: null }> {
  const steps: Array<{ ops: ChainedSyncOp[]; cursor: null }> = [];
  for (let i = 0; i < ops.length; i += INGEST_STEP_OPS) {
    steps.push({ ops: ops.slice(i, i + INGEST_STEP_OPS), cursor: null });
  }
  return steps;
}

export class SyncEngine {
  private readonly pageSize: number;
  private readonly pushBatch: number;
  private readonly now: () => number;
  private readonly onProgress: SyncEngineOptions['onProgress'];
  private readonly onProjectionsCommitted: SyncEngineOptions['onProjectionsCommitted'];
  private readonly replay: 'now' | 'defer';
  private readonly discardOnReset: boolean;
  private readonly roundTimeoutMs: number | undefined;
  private readonly clock: () => number;
  private deadline: number | null = null;
  private running: Promise<SyncReport> | null = null;
  private proxying: Promise<ProxiedPushReport> | null = null;
  /** Rounds and proxied pushes run one at a time (they share the position). */
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * How far a proxied relay acknowledged this device's chain (ADR-027 P2): in memory only, never
   * the confirmed `pushed_seq`. A direct round pushes from the confirmed position again and clears it.
   */
  private provisionalSeq: number | null = null;
  /** The route `provisionalSeq` came through. */
  private provisionalVia: Pick<OpRelay, 'push'> | null = null;
  /** `historyDownload()` as kept on disk (undefined: not read yet). */
  private download: HistoryDownload | null | undefined;

  constructor(
    private readonly db: Kysely<LedgerDatabase>,
    private readonly bus: CommandBus,
    private readonly deviceId: string,
    private readonly relay: OpRelay,
    options: SyncEngineOptions = {},
  ) {
    this.pageSize = options.pageSize ?? 500;
    this.pushBatch = options.pushBatch ?? 500;
    this.now = options.now ?? Date.now;
    this.onProgress = options.onProgress;
    this.onProjectionsCommitted = options.onProjectionsCommitted;
    this.replay = options.replay ?? 'defer';
    this.discardOnReset = options.discardCheckpointOnReset ?? true;
    this.roundTimeoutMs = options.roundTimeoutMs;
    this.clock = options.clock ?? Date.now;
  }

  /** The relay, refusing to start a call once the round's deadline has passed. */
  private get live(): OpRelay {
    if (this.deadline !== null && this.clock() > this.deadline) throw new SyncRoundTimeoutError();
    return this.relay;
  }

  /** Where this device stands with the relay (zero / null before the first round). */
  async position(): Promise<SyncPosition> {
    const row = await this.db
      .selectFrom('sync_state')
      .selectAll()
      .where('device_id', '=', this.deviceId)
      .where('relay_id', '=', this.relay.relayId)
      .executeTakeFirst();
    return {
      pullCursor: row?.pull_cursor ?? null,
      pushedSeq: row?.pushed_seq ?? 0,
      syncedAt: row?.synced_at ?? null,
    };
  }

  /**
   * This device's latest download of this relay's history from the start (a join or a start-over),
   * with the `ops` rows it took in; null if none. Kept on disk, so a download that a restart cut
   * short is still one when it goes on (review #183).
   */
  async historyDownload(): Promise<HistoryDownload | null> {
    if (this.download === undefined) {
      const row = await this.db
        .selectFrom('sync_local')
        .select('value')
        .where('key', '=', `${HISTORY_DOWNLOAD_KEY}:${this.relay.relayId}`)
        .executeTakeFirst();
      this.download = parseHistoryDownload(row?.value);
    }
    return this.download;
  }

  /** A download from the start begins (`start`) or has caught up (`end`): noted with the ops row. */
  private async noteHistoryDownload(phase: 'start' | 'end'): Promise<void> {
    const current = await this.historyDownload();
    const open = current !== null && current.to === null;
    if (phase === 'start' ? open : !open) return;
    const { rows } = await sql<{ n: number | null }>`SELECT MAX(rowid) AS n FROM ops`.execute(
      this.db,
    );
    const at = Number(rows[0]?.n ?? 0);
    const next: HistoryDownload =
      phase === 'start' ? { from: at, to: null } : { from: current?.from ?? at, to: at };
    const value = JSON.stringify(next);
    await this.db
      .insertInto('sync_local')
      .values({ key: `${HISTORY_DOWNLOAD_KEY}:${this.relay.relayId}`, value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
      .execute();
    this.download = next;
  }

  /** Own ops the relay has not accepted yet ("12 changes waiting"). */
  async pendingCount(): Promise<number> {
    const { pushedSeq } = await this.position();
    const r = await this.db
      .selectFrom('ops')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('device_id', '=', this.deviceId)
      .where('seq', '>', pushedSeq)
      .executeTakeFirst();
    return Number(r?.n ?? 0);
  }

  /**
   * One pull-then-push round. Concurrent calls share the round in progress (a timer and a
   * "new ops" notification may both ask at once). Network errors from the relay are thrown to the
   * caller (offline is not a block); a block is returned in the report.
   */
  syncOnce(): Promise<SyncReport> {
    if (!this.running) {
      const run = this.tail.then(() => {
        this.deadline =
          this.roundTimeoutMs === undefined ? null : this.clock() + this.roundTimeoutMs;
        return this.round();
      });
      this.running = run.finally(() => {
        this.running = null;
        this.deadline = null;
      });
      this.tail = this.running.catch(() => undefined);
    }
    return this.running;
  }

  /** Own ops sent through the hub's proxy that the cloud has not confirmed yet (P2). */
  async provisionalCount(): Promise<number> {
    const { pushedSeq } = await this.position();
    return Math.max(0, (this.provisionalSeq ?? 0) - pushedSeq);
  }

  /**
   * Pushes this device's own ops through `via`, the same cloud reached through the hub PC's proxy
   * (ADR-027 §5), with no pull (P1). Its acknowledgements are provisional (P2): kept in memory so
   * the next proxied push carries on from them, never saved as the confirmed position, so
   * `pendingCount` ("waiting") still counts these ops until a direct round confirms them. Any
   * refusal or failure through the proxy (a fork, a gap, `device_removed`, a timeout) means only
   * "not delivered": nothing is thrown or shown, and the next direct round decides. Runs after any
   * round in progress, never at the same time.
   */
  pushThrough(via: Pick<OpRelay, 'relayId' | 'push'>): Promise<ProxiedPushReport> {
    if (via.relayId !== this.relay.relayId) {
      return Promise.reject(new Error('The proxied relay is not this engine’s relay'));
    }
    if (!this.proxying) {
      const run = this.tail.then(() => this.proxiedPush(via));
      this.proxying = run.finally(() => {
        this.proxying = null;
      });
      this.tail = this.proxying.catch(() => undefined);
    }
    return this.proxying;
  }

  private async proxiedPush(via: Pick<OpRelay, 'push'>): Promise<ProxiedPushReport> {
    // A provisional mark is the word of the route that gave it (review N2): another route (another
    // hub, or the same hub on a new connection) starts again from the confirmed position, so a
    // made-up "accepted" from one route never stops this device sending through an honest one.
    if (via !== this.provisionalVia) {
      this.provisionalSeq = null;
      this.provisionalVia = via;
    }
    const report: ProxiedPushReport = { sent: 0, done: false };
    if ((await unfinishedRestoreIds(this.db)).length > 0) return report;
    const deadline = this.roundTimeoutMs === undefined ? null : this.clock() + this.roundTimeoutMs;
    try {
      // A follow-up erase is owed before this device's original may leave it (as in a round).
      await this.finishOwedErasures();
      for (;;) {
        const { pushedSeq } = await this.position();
        const from = Math.max(pushedSeq, this.provisionalSeq ?? 0);
        const rows = await this.db
          .selectFrom('ops')
          .selectAll()
          .where('device_id', '=', this.deviceId)
          .where('seq', '>', from)
          .orderBy('seq', 'asc')
          .limit(this.pushBatch)
          .execute();
        if (rows.length === 0) {
          report.done = true;
          return report;
        }
        // A restored ledger's placeholders are never sent (the direct round says why).
        const redacted = await this.db
          .selectFrom('redacted_ops')
          .select('op_id')
          .where(
            'op_id',
            'in',
            rows.map((r) => r.id),
          )
          .executeTakeFirst();
        if (redacted) return report;
        if (deadline !== null && this.clock() > deadline) return report;
        const { acceptedSeq, conflict } = await via.push(this.deviceId, rows.map(rowToChained));
        // Only an answer that moves forward within this device's own chain counts (a mark past
        // this batch: the cloud held more already, sent through the proxy before a restart);
        // anything else (a conflict, a mark behind, or past what this ledger holds) is "not
        // delivered" (P2).
        if (conflict !== undefined || !Number.isSafeInteger(acceptedSeq) || acceptedSeq <= from) {
          return report;
        }
        if (acceptedSeq > (rows[rows.length - 1]?.seq ?? from)) {
          const mine = await this.db
            .selectFrom('ops')
            .select((eb) => eb.fn.max<number>('seq').as('seq'))
            .where('device_id', '=', this.deviceId)
            .executeTakeFirst();
          if (acceptedSeq > Number(mine?.seq ?? 0)) return report;
        }
        report.sent += acceptedSeq - from;
        this.provisionalSeq = acceptedSeq;
      }
    } catch {
      // Not delivered: every error through the proxy is the hub's word, never acted on (P2, M6).
      return report;
    }
  }

  private async round(): Promise<SyncReport> {
    const report: SyncReport = {
      pushed: 0,
      pulled: 0,
      inserted: 0,
      replays: 0,
      replayDue: false,
      blocked: null,
    };
    if ((await unfinishedRestoreIds(this.db)).length > 0) {
      report.blocked = {
        reason: 'restore_unfinished',
        message: 'A restore is not finished on this device. Finish it, then sync starts again.',
      };
      return report;
    }
    // At most twice: a push the relay refuses as `erased_op` (it recorded an erasure this device
    // has not pulled yet) pulls again, which brings the erase and scrubs the op here, then pushes
    // the placeholder in its place (ADR-024 section 6, ADR-026).
    for (let attempt = 0; ; attempt++) {
      report.blocked = await this.pullThenPush(report);
      if (report.blocked !== ERASED_OP_REFUSED) break;
      if (attempt >= 1) {
        report.blocked = {
          reason: 'invalid',
          message:
            'The cloud refused a patient record this device holds as erased elsewhere. Sync will try again.',
          deviceId: this.deviceId,
        };
        return report;
      }
    }
    if (!report.blocked) await this.savePosition({ syncedAt: new Date(this.now()).toISOString() });
    return report;
  }

  private async pullThenPush(report: SyncReport): Promise<SyncBlock | null> {
    const pulled = await this.pull(report);
    if (
      pulled &&
      pulled.reason !== 'removed_history_incomplete' &&
      pulled.reason !== 'removed_history_unverifiable' &&
      pulled.reason !== 'removed_history_checking' &&
      pulled.reason !== 'removed_history_limit'
    )
      return pulled;
    // Everything the relay holds is here: a scrubbed patient op that no erase vouches for by now
    // was emptied by someone without an erase (ADR-024 section 6, ADR-025 §2).
    const unvouched = (await this.bus.pendingScrubs())[0];
    if (unvouched && !pulled) {
      return {
        reason: 'chain',
        message:
          'A patient record from another device was emptied without an erase that allows it. Contact support.',
        opId: unvouched.opId,
        deviceId: unvouched.deviceId,
      };
    }
    // An edit of a patient another device erased meanwhile is owed a follow-up erase: write it
    // before pushing, so this device's original never leaves it (ADR-024 section 6, ADR-025 §2).
    await this.finishOwedErasures();
    try {
      const blocked = await this.push(report);
      // Direct contact: the cloud's real head decided what was sent; the proxy's word is spent.
      this.provisionalSeq = null;
      return blocked ?? pulled;
    } catch (err) {
      if (isErasedOpRefusal(err)) return ERASED_OP_REFUSED;
      throw err;
    }
  }

  private async finishOwedErasures(): Promise<void> {
    const owed = await this.db
      .selectFrom('pending_erasures')
      .select('patient_id')
      .executeTakeFirst();
    if (!owed) return;
    // Each follow-up erase is written under the pharmacy and branch of the patient's own ops: its
    // erase if this device holds one, else its earliest record. One pass over those patients' ops.
    const owedIds = (
      await this.db.selectFrom('pending_erasures').select('patient_id').execute()
    ).map((r) => r.patient_id);
    const rows = await this.db
      .selectFrom('ops')
      .select(['tenant_id', 'branch_id', 'type', 'hlc', 'payload'])
      .where('type', 'in', ['patient.erased', 'patient.upserted'])
      .where(sql<boolean>`json_extract(payload, '$.patientId') IN (${sql.join(owedIds)})`)
      .orderBy('hlc', 'asc')
      .execute();
    const scopes = new Map<string, { tenantId: string; branchId: string; erase: boolean }>();
    for (const r of rows) {
      const pid = (JSON.parse(r.payload) as { patientId?: string }).patientId;
      if (!pid) continue;
      const erase = r.type === 'patient.erased';
      const have = scopes.get(pid);
      if (!have || (erase && !have.erase)) {
        scopes.set(pid, { tenantId: r.tenant_id, branchId: r.branch_id, erase });
      }
    }
    const scopeOf = (patientId: string) => Promise.resolve(scopes.get(patientId) ?? null);
    const fallback = await this.db
      .selectFrom('ops')
      .select(['tenant_id', 'branch_id'])
      .limit(1)
      .executeTakeFirst();
    if (!fallback) return;
    await finishPendingErasures(this.db, this.bus, {
      tenantId: fallback.tenant_id,
      branchId: fallback.branch_id,
      deviceId: this.deviceId,
      nowMs: this.now(),
      scopeOf,
    });
  }

  private async pull(report: SyncReport): Promise<SyncBlock | null> {
    let { pullCursor } = await this.position();
    let checkpoint: string | undefined;
    let historyIssue: SyncBlock | null = null;
    const deferredHistory = new Set<string>();
    // A join, or a page that said there is more: ask for a big page (R2-P3).
    let catchingUp = pullCursor === null;
    for (;;) {
      // Own ops come back only past what this ledger holds (normally none).
      const ownRow = await this.db
        .selectFrom('ops')
        .select((eb) => eb.fn.max<number>('seq').as('seq'))
        .where('device_id', '=', this.deviceId)
        .executeTakeFirst();
      const catchUp = this.relay.catchUpPageSize;
      const size =
        catchingUp && catchUp !== undefined ? Math.max(this.pageSize, catchUp) : this.pageSize;
      const page = await this.live.pull(pullCursor, size, {
        includeOwnAfterSeq: Number(ownRow?.seq ?? 0),
        deferredHistory,
      });
      catchingUp = page.more;
      // A join (no position yet) or a start-over (`reset`): what comes in until this device has
      // caught up is the relay's history as whoever compacted it left it (review #183).
      if ((page.reset || pullCursor === null) && (page.ops.length > 0 || page.more)) {
        await this.noteHistoryDownload('start');
      }
      if (page.reset) checkpoint = undefined;
      checkpoint ??= page.checkpoint;
      if (page.historyIssue) {
        historyIssue ??= page.historyIssue;
        if (page.historyIssue.deviceId) deferredHistory.add(page.historyIssue.deviceId);
      }
      const commitCursor = checkpoint ?? page.cursor;
      report.pulled += page.ops.length;
      if (page.reset) {
        // A rebuilt or compacted relay: start future replays from scratch too (ADR-025 §7).
        if (this.discardOnReset) await this.bus.discardCheckpoint();
        // Another log (the relay was compacted or rebuilt): what it holds of this device's chain
        // may be less than this device last sent. An empty push asks; send again from there.
        const { acceptedSeq } = await this.live.push(this.deviceId, []);
        const { pushedSeq } = await this.position();
        if (Number.isSafeInteger(acceptedSeq) && acceptedSeq >= 0 && acceptedSeq < pushedSeq) {
          await this.savePosition({ pushedSeq: acceptedSeq });
        }
      }
      if (page.ops.length === 0) {
        // A page of only this device's own ops (left out by the relay) still moves the cursor.
        if (commitCursor !== pullCursor && (checkpoint !== '0' || page.reset)) {
          await this.savePosition({ pullCursor: commitCursor });
        }
        if (!page.more) {
          await this.noteHistoryDownload('end');
          return historyIssue;
        }
        pullCursor = page.cursor;
        continue;
      }
      const { accept, block } = await this.admit(page.ops);
      if (block && page.atomic) return block;
      if (accept.length > 0) {
        // The cursor moves in the SAME transaction as the ops, and only past whole batches: a
        // whole page, or (a plain page, all of it admitted) a step of about a batch at a time
        // (R2-P3), so the till waits for one step, not a 5,000-op page. Not past a block: the
        // admitted part of a page with a refused op is kept in steps of at most INGEST_STEP_OPS,
        // and the cursor stays, so the page comes again (review #160). An atomic page is applied
        // whole; the relay keeps such pages small (`catchUpPageSize`).
        const steps = block
          ? stepsWithoutCursor(accept)
          : !page.atomic && checkpoint === undefined && accept.length === page.ops.length
            ? ingestSteps(page, commitCursor)
            : [{ ops: accept, cursor: commitCursor }];
        for (const step of steps) {
          const failed = await this.ingestStep(step.ops, step.cursor, report);
          if (failed) return failed;
        }
      } else if (!block) {
        await this.savePosition({ pullCursor: commitCursor === '0' ? null : commitCursor });
      }
      this.onProgress?.({ pulled: report.pulled, inserted: report.inserted });
      if (block) return block;
      if (!page.more) {
        await this.noteHistoryDownload('end');
        return historyIssue;
      }
      pullCursor = page.cursor;
    }
  }

  /**
   * Ingests `ops` in one transaction; with a `cursor`, the position moves to it in that same
   * transaction (null: it stays, the ops are kept but the page comes again). A refusal comes back
   * as the block it causes.
   */
  private async ingestStep(
    ops: readonly ChainedSyncOp[],
    cursor: string | null,
    report: SyncReport,
  ): Promise<SyncBlock | null> {
    const position = cursor === null ? null : cursor === '0' ? null : cursor;
    // Own ops coming back from the relay are already there: no need to send them again.
    const ownSeen = ops.reduce(
      (m, o) => (o.deviceId === this.deviceId ? Math.max(m, o.seq) : m),
      0,
    );
    try {
      const res = await this.bus.ingestRemoteOps(ops.map(toOp), this.now(), {
        replay: this.replay,
        maxAheadMs: MAX_AHEAD_MS,
        pendingScrubs: true,
        ...(cursor === null
          ? {}
          : {
              afterApply: async (trx) => {
                await upsertPosition(trx, this.deviceId, this.relay, { pullCursor: position });
              },
            }),
      });
      if (res.inserted > 0 && !res.replayDue) {
        // A replay rebuilt every projection: what changed is not only this page's ops.
        this.onProjectionsCommitted?.(res.replayed ? null : summariseRemoteOps(ops));
      }
      report.inserted += res.inserted;
      if (res.replayDue) report.replayDue = true;
      if (ownSeen > 0) await this.raisePushed(ownSeen);
      if (res.replayed) report.replays += 1;
      // Nothing new to insert means the ingest returned before `afterApply`.
      if (res.inserted === 0 && cursor !== null) await this.savePosition({ pullCursor: position });
      return null;
    } catch (err) {
      const blocked = classifyIngestError(err);
      // This device's own chain on the relay does not continue the one here: a second history.
      if (blocked.reason === 'chain' && ops.some((o) => o.deviceId === this.deviceId)) {
        return {
          reason: 'fork',
          message: 'Two different histories exist for this device. Contact support.',
          deviceId: this.deviceId,
        };
      }
      return blocked;
    }
  }

  /**
   * The longest prefix of a page (in relay order) that may be ingested, and why the rest may not.
   * Checks what the ingest itself cannot know: the pharmacy, the app version, and that each device's
   * ops continue its chain without a gap.
   */
  private async admit(ops: readonly ChainedSyncOp[]): Promise<{
    accept: ChainedSyncOp[];
    block: SyncBlock | null;
  }> {
    const tenant = await this.db.selectFrom('ops').select('tenant_id').limit(1).executeTakeFirst();
    let tenantId = tenant?.tenant_id ?? null;
    const heads = new Map<string, number>();
    const accept: ChainedSyncOp[] = [];
    for (const op of ops) {
      const stop = (reason: SyncBlockReason, message: string) => ({
        accept,
        block: { reason, message, opId: op.id, deviceId: op.deviceId },
      });
      if (!KNOWN_TYPES.has(op.type) || op.schemaVersion > OP_SCHEMA_VERSION) {
        return stop(
          'update_app',
          'Another device has a newer version of the app. Update this device to keep in sync.',
        );
      }
      tenantId ??= op.tenantId;
      if (op.tenantId !== tenantId) {
        return stop('wrong_pharmacy', 'Data of another pharmacy was refused.');
      }
      let head = heads.get(op.deviceId);
      if (head === undefined) {
        const row = await this.db
          .selectFrom('ops')
          .select((eb) => eb.fn.max<number>('seq').as('seq'))
          .where('device_id', '=', op.deviceId)
          .executeTakeFirst();
        head = Number(row?.seq ?? 0);
      }
      if (op.seq > head + 1) {
        return stop('gap', 'Some changes from another device are missing. Sync will try again.');
      }
      heads.set(op.deviceId, Math.max(head, op.seq));
      accept.push(op);
    }
    return { accept, block: null };
  }

  private async push(report: SyncReport): Promise<SyncBlock | null> {
    let gapRetries = 0;
    for (;;) {
      const { pushedSeq } = await this.position();
      const rows = await this.db
        .selectFrom('ops')
        .selectAll()
        .where('device_id', '=', this.deviceId)
        .where('seq', '>', pushedSeq)
        .orderBy('seq', 'asc')
        .limit(this.pushBatch)
        .execute();
      if (rows.length === 0) return null;
      // A credential op restored from a backup carries a placeholder payload whose hash cannot be
      // checked by anyone else (ADR-011 §4): sharing it would break every other device's sync.
      const redacted = await this.db
        .selectFrom('redacted_ops')
        .select('op_id')
        .where(
          'op_id',
          'in',
          rows.map((r) => r.id),
        )
        .executeTakeFirst();
      if (redacted) {
        // The relay may already hold this device's chain past these ops (they were sent before the
        // backup was taken). An empty push asks how far; anything it holds needs no sending.
        // The relay's answer is trusted here without comparing hashes: a relay holding a different
        // chain for this device is caught later by the head beacons (`fork`, ADR-026).
        const { acceptedSeq } = await this.live.push(this.deviceId, []);
        const lastRow = rows[rows.length - 1];
        if (lastRow && acceptedSeq > pushedSeq) {
          await this.savePosition({ pushedSeq: Math.min(acceptedSeq, lastRow.seq) });
          continue;
        }
        return {
          reason: 'restored_ledger',
          message:
            'This device was restored from a backup and cannot send its older changes. Set it up again from the cloud.',
          opId: redacted.op_id,
          deviceId: this.deviceId,
        };
      }
      const ops = rows.map(rowToChained);
      const { acceptedSeq, conflict } = await this.live.push(this.deviceId, ops);
      const last = rows[rows.length - 1]?.seq ?? pushedSeq;
      if (!Number.isSafeInteger(acceptedSeq) || acceptedSeq < 0) {
        throw new Error(`The relay acknowledged an invalid position (${String(acceptedSeq)})`);
      }
      if (conflict === 'fork') {
        return {
          reason: 'fork',
          message:
            'The cloud has different changes from this device than this device has. Contact support before selling on it.',
          deviceId: this.deviceId,
        };
      }
      if (conflict === 'gap') {
        // The relay holds less of this chain than it acknowledged before (it lost data, or was
        // rebuilt): send again from what it holds. Only ever downwards, so this ends.
        if (acceptedSeq >= pushedSeq || gapRetries >= 3) {
          return {
            reason: 'invalid',
            message: "The cloud did not take this device's changes. Sync will try again.",
            deviceId: this.deviceId,
          };
        }
        gapRetries += 1;
        await this.savePosition({ pushedSeq: acceptedSeq });
        continue;
      }
      if (acceptedSeq > last) {
        // The relay already held more of this chain (sent before a restore, or by this device's
        // earlier install). Fine if this ledger has those ops too: the pull just brought them.
        const mine = await this.db
          .selectFrom('ops')
          .select((eb) => eb.fn.max<number>('seq').as('seq'))
          .where('device_id', '=', this.deviceId)
          .executeTakeFirst();
        if (acceptedSeq > Number(mine?.seq ?? 0)) {
          return {
            reason: 'fork',
            message:
              'The cloud has newer changes from this device than this device has. Contact support before selling on it.',
            deviceId: this.deviceId,
          };
        }
      }
      if (acceptedSeq > pushedSeq) {
        report.pushed += acceptedSeq - pushedSeq;
        await this.savePosition({ pushedSeq: acceptedSeq });
        continue; // the rest, if the relay took only part (a size cap)
      }
      if (acceptedSeq < last) {
        // Nothing taken and no conflict named: try again next round rather than loop.
        return {
          reason: 'invalid',
          message: "The cloud did not take this device's changes. Sync will try again.",
          deviceId: this.deviceId,
        };
      }
    }
  }

  private async raisePushed(seq: number): Promise<void> {
    const { pushedSeq } = await this.position();
    if (seq > pushedSeq) await this.savePosition({ pushedSeq: seq });
  }

  private async savePosition(p: Partial<SyncPosition>): Promise<void> {
    await upsertPosition(this.db, this.deviceId, this.relay, p);
  }
}

async function upsertPosition(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
  relay: Pick<OpRelay, 'relayId' | 'kind'>,
  p: Partial<SyncPosition>,
): Promise<void> {
  await db
    .insertInto('sync_state')
    .values({
      device_id: deviceId,
      relay_id: relay.relayId,
      transport: relay.kind,
      pull_cursor: p.pullCursor ?? null,
      pushed_seq: p.pushedSeq ?? 0,
      synced_at: p.syncedAt ?? null,
    })
    .onConflict((oc) =>
      oc.columns(['device_id', 'relay_id']).doUpdateSet({
        ...(p.pullCursor !== undefined ? { pull_cursor: p.pullCursor } : {}),
        ...(p.pushedSeq !== undefined ? { pushed_seq: p.pushedSeq } : {}),
        ...(p.syncedAt !== undefined ? { synced_at: p.syncedAt } : {}),
      }),
    )
    .execute();
}

function classifyIngestError(err: unknown): SyncBlock {
  const message = err instanceof Error ? err.message : String(err);
  const named = err as { name?: string; deviceId?: string; opId?: string };
  if (named?.name === 'OpFromNewerAppError') {
    return {
      reason: 'update_app',
      message: 'Another device has a newer version of the app. Update this device to keep in sync.',
      ...(named.opId ? { opId: named.opId } : {}),
      ...(named.deviceId ? { deviceId: named.deviceId } : {}),
    };
  }
  if (named?.name === 'OpFromFutureError') {
    return {
      reason: 'clock',
      message: `Changes from device ${named.deviceId ?? '?'} are dated more than a day ahead of this device's clock. Check the date and time on both devices.`,
      ...(named.opId ? { opId: named.opId } : {}),
      ...(named.deviceId ? { deviceId: named.deviceId } : {}),
    };
  }
  if (named?.name === 'UnvouchedScrubError') {
    // This device's own patient record came back emptied with no erase: never accepted.
    return {
      reason: 'chain',
      message:
        'A patient record came back from the cloud emptied without an erase that allows it. Contact support.',
      ...(named.opId ? { opId: named.opId } : {}),
      ...(named.deviceId ? { deviceId: named.deviceId } : {}),
    };
  }
  if (/hash-chain verification failed/i.test(message)) {
    return {
      reason: 'chain',
      message: 'Changes from another device failed their tamper check and were not applied.',
    };
  }
  if (/Conflicting remote op/i.test(message)) {
    return {
      reason: 'fork',
      message: 'Two different histories exist for one device. Contact support.',
    };
  }
  return { reason: 'invalid', message: `Changes from another device were refused: ${message}` };
}

/**
 * The stored op exactly as hashed: the payload is the stored JSON parsed, never re-validated (a
 * schema that strips or defaults a field would change the bytes and break the chain elsewhere).
 */
function rowToChained(r: LedgerDatabase['ops']): ChainedSyncOp {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    branchId: r.branch_id,
    deviceId: r.device_id,
    seq: r.seq,
    hlc: r.hlc,
    actorUserId: r.actor_user_id,
    approverUserId: r.approver_user_id,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    schemaVersion: r.schema_version,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

function toOp(op: ChainedSyncOp): Op {
  return { ...op, approverUserId: op.approverUserId ?? null } as Op;
}

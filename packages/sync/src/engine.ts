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
import type { ChainedSyncOp, OpRelay } from './index.js';

/** The relay recorded an op as erased and this device sent the original (ADR-026 `erased_op`). */
function isErasedOpRefusal(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'erased_op';
}

/** Internal marker: the push was refused as `erased_op`; pull and push again. */
const ERASED_OP_REFUSED: SyncBlock = { reason: 'invalid', message: 'erased_op' };

export type SyncBlockReason =
  /** An op from a newer app version (unknown type or envelope version): update this device. */
  | 'update_app'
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
   * `defer` (default): a needed projection replay is left due for an idle moment
   * (`CommandBus.replayIfDue`), never run in the middle of a sale. `now`: replay during the pull.
   */
  replay?: 'now' | 'defer';
  /**
   * Runs each round inside this (one shared by the engines of every relay a device syncs with,
   * ADR-027: the cloud round, then the LAN round, never both at once). Default: no lock.
   */
  roundLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** A lock for `roundLock`: one round at a time, in the order asked. */
export function createRoundLock(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * Where this device cut its own chain into batches (ADR-027 §5), kept in `sync_local` per device:
 * every relay gets the same ranges, so a bridge can copy a batch from one relay to the other.
 */
const CUTS_KEY = (deviceId: string) => `push_cuts:${deviceId}`;
/** At most this many cuts are kept (beyond it the oldest go: only bridging can suffer). */
const MAX_CUTS = 4096;
/** A batch's ops as the transport measures them, kept under its one-envelope budget. */
const CUT_BYTES = 896 * 1024;

export interface SyncPosition {
  pullCursor: string | null;
  pushedSeq: number;
  syncedAt: string | null;
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(Object.keys(OP_PAYLOAD_SCHEMAS));

export class SyncEngine {
  private readonly pageSize: number;
  private readonly pushBatch: number;
  private readonly now: () => number;
  private readonly onProgress: SyncEngineOptions['onProgress'];
  private readonly replay: 'now' | 'defer';
  private readonly roundLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private running: Promise<SyncReport> | null = null;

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
    this.replay = options.replay ?? 'defer';
    this.roundLock = options.roundLock ?? ((fn) => fn());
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
      this.running = this.roundLock(() => this.round()).finally(() => {
        this.running = null;
      });
    }
    return this.running;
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
    if (pulled) return pulled;
    // Everything the relay holds is here: a scrubbed patient op that no erase vouches for by now
    // was emptied by someone without an erase (ADR-024 section 6, ADR-025 §2).
    const unvouched = (await this.bus.pendingScrubs())[0];
    if (unvouched) {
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
      return await this.push(report);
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
    for (;;) {
      const { pullCursor } = await this.position();
      // Own ops come back only past what this ledger holds (normally none).
      const ownRow = await this.db
        .selectFrom('ops')
        .select((eb) => eb.fn.max<number>('seq').as('seq'))
        .where('device_id', '=', this.deviceId)
        .executeTakeFirst();
      const page = await this.relay.pull(pullCursor, this.pageSize, {
        includeOwnAfterSeq: Number(ownRow?.seq ?? 0),
      });
      report.pulled += page.ops.length;
      if (page.reset) {
        // A rebuilt or compacted relay: start future replays from scratch too (ADR-025 §7).
        await this.bus.discardCheckpoint();
        // Another log (the relay was compacted or rebuilt): what it holds of this device's chain
        // may be less than this device last sent. An empty push asks; send again from there.
        const { acceptedSeq } = await this.relay.push(this.deviceId, []);
        const { pushedSeq } = await this.position();
        if (Number.isSafeInteger(acceptedSeq) && acceptedSeq >= 0 && acceptedSeq < pushedSeq) {
          await this.savePosition({ pushedSeq: acceptedSeq });
        }
      }
      if (page.ops.length === 0) {
        // A page of only this device's own ops (left out by the relay) still moves the cursor.
        if (page.cursor !== pullCursor) await this.savePosition({ pullCursor: page.cursor });
        if (!page.more) return null;
        continue;
      }
      const { accept, block } = await this.admit(page.ops);
      // Own ops coming back from the relay are already there: no need to send them again.
      const ownSeen = accept.reduce(
        (m, o) => (o.deviceId === this.deviceId ? Math.max(m, o.seq) : m),
        0,
      );
      if (accept.length > 0) {
        try {
          // The cursor moves in the SAME transaction as the ops, and only past a whole page.
          const res = await this.bus.ingestRemoteOps(accept.map(toOp), this.now(), {
            replay: this.replay,
            maxAheadMs: MAX_AHEAD_MS,
            pendingScrubs: true,
            ...(block
              ? {}
              : {
                  afterApply: async (trx) => {
                    await upsertPosition(trx, this.deviceId, this.relay, {
                      pullCursor: page.cursor,
                    });
                  },
                }),
          });
          report.inserted += res.inserted;
          if (res.replayDue) report.replayDue = true;
          if (ownSeen > 0) await this.raisePushed(ownSeen);
          if (res.replayed) report.replays += 1;
          // Nothing new to insert means the ingest returned before `afterApply`.
          if (res.inserted === 0 && !block) await this.savePosition({ pullCursor: page.cursor });
        } catch (err) {
          const blocked = classifyIngestError(err);
          // This device's own chain on the relay does not continue the one here: a second history.
          if (blocked.reason === 'chain' && accept.some((o) => o.deviceId === this.deviceId)) {
            return {
              reason: 'fork',
              message: 'Two different histories exist for this device. Contact support.',
              deviceId: this.deviceId,
            };
          }
          return blocked;
        }
      } else if (!block) {
        await this.savePosition({ pullCursor: page.cursor });
      }
      this.onProgress?.({ pulled: report.pulled, inserted: report.inserted });
      if (block) return block;
      if (!page.more) return null;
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
        const { acceptedSeq } = await this.relay.push(this.deviceId, []);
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
      const ops = await this.alignToCuts(pushedSeq, rows.map(rowToChained));
      const { acceptedSeq, conflict } = await this.relay.push(this.deviceId, ops);
      const last = ops[ops.length - 1]?.seq ?? pushedSeq;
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

  /**
   * The ops of the next batch: up to the next cut this device already made (for another relay),
   * or a new cut at the end of what fits in one envelope. A relay never takes a batch that starts
   * inside one it holds, so ranges that match on every relay are what lets a bridge copy batches
   * between them (ADR-027 §5). Correctness never depends on it.
   */
  private async alignToCuts(
    pushedSeq: number,
    ops: readonly ChainedSyncOp[],
  ): Promise<ChainedSyncOp[]> {
    const cuts = await this.loadCuts();
    const next = cuts.find((c) => c > pushedSeq);
    const lastSeq = ops[ops.length - 1]?.seq ?? pushedSeq;
    if (next !== undefined && next <= lastSeq) return ops.filter((o) => o.seq <= next);
    if (next !== undefined) return [...ops]; // a cut past what was read: send it unaligned
    const take: ChainedSyncOp[] = [];
    let bytes = 0;
    const enc = new TextEncoder();
    for (const op of ops) {
      const size = enc.encode(JSON.stringify(op)).length + 1;
      if (take.length > 0 && bytes + size > CUT_BYTES) break;
      take.push(op);
      bytes += size;
    }
    const cut = take[take.length - 1]?.seq;
    if (cut !== undefined) await this.saveCuts([...cuts, cut]);
    return take;
  }

  private async loadCuts(): Promise<number[]> {
    const row = await this.db
      .selectFrom('sync_local')
      .select('value')
      .where('key', '=', CUTS_KEY(this.deviceId))
      .executeTakeFirst();
    if (!row) return [];
    try {
      const v = JSON.parse(row.value) as unknown;
      return Array.isArray(v) ? v.filter((n): n is number => Number.isSafeInteger(n)) : [];
    } catch {
      return [];
    }
  }

  /**
   * Keeps the newest `MAX_CUTS` cuts. Not pruned by the relays' positions: a relay this device has
   * never reached (the cloud while the internet is down) has no position yet and needs them all.
   */
  private async saveCuts(cuts: number[]): Promise<void> {
    const kept = [...new Set(cuts)].sort((a, b) => a - b).slice(-MAX_CUTS);
    await this.db
      .insertInto('sync_local')
      .values({ key: CUTS_KEY(this.deviceId), value: JSON.stringify(kept) })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: JSON.stringify(kept) }))
      .execute();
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

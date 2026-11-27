import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { checkBatchSellable, SafetyBlockError, type BatchStatus } from './fefo.js';
import { computeOpHash, GENESIS_HASH, verifyHashChain } from './hash-chain.js';
import { HlcClock } from './hlc.js';
import { validateOpPayload, type LedgerOpPayloadMap, type LedgerOpType, type Op } from './ops.js';
import { applyOpToProjections } from './projections.js';
import { generateUlid } from './ulid.js';
import { baseQty } from './units.js';

export interface CommandContext {
  tenantId: string;
  branchId: string;
  deviceId: string;
  actorUserId: string;
  approverUserId?: string | null;
  /** ISO date YYYY-MM-DD in Africa/Kampala timezone for expiry safety checks. */
  asOfDateIso?: string;
  /** Optional wall-clock override for deterministic tests. */
  nowMs?: number;
}

export interface LedgerCommand<T extends LedgerOpType = LedgerOpType> {
  type: T;
  payload: LedgerOpPayloadMap[T];
}

/**
 * Single write gateway for all ledger mutations (PLAN §16 rule 2):
 * - Validates typed command payloads with Zod
 * - Enforces built-in patient-safety stock blocks (expired/recalled/quarantined/damaged)
 * - Emits a ULID + HLC + per-device SHA-256 hash-chained Op
 * - Persists the Op and updates projections inside one SQLite transaction
 */
export class CommandBus {
  private readonly clock: HlcClock;

  constructor(
    private readonly db: Kysely<LedgerDatabase>,
    private readonly deviceId: string,
  ) {
    this.clock = new HlcClock(deviceId);
  }

  async dispatch<T extends LedgerOpType>(
    cmd: LedgerCommand<T>,
    ctx: CommandContext,
  ): Promise<Op<T>> {
    if (ctx.deviceId !== this.deviceId) {
      throw new Error(
        `CommandContext deviceId (${ctx.deviceId}) does not match CommandBus deviceId (${this.deviceId})`,
      );
    }

    const validatedPayload = validateOpPayload(cmd.type, cmd.payload);

    return this.db.transaction().execute(async (trx) => {
      // Built-in patient-safety stock check before emitting sale.completed (HANDOFF §4 rule 4)
      if (cmd.type === 'sale.completed') {
        const salePayload = validatedPayload as LedgerOpPayloadMap['sale.completed'];
        const asOfDate = ctx.asOfDateIso ?? salePayload.createdAt.slice(0, 10);

        for (const line of salePayload.lines) {
          if (!line.batchId) continue;
          const batch = await trx
            .selectFrom('batches')
            .select(['id', 'batch_no', 'expiry_date', 'status'])
            .where('id', '=', line.batchId)
            .executeTakeFirst();
          if (!batch) {
            throw new Error(`Cannot sell from unknown batch: ${line.batchId}`);
          }
          const level = await trx
            .selectFrom('stock_levels')
            .select('qty_base')
            .where('batch_id', '=', line.batchId)
            .executeTakeFirst();
          const check = checkBatchSellable(
            {
              status: batch.status as BatchStatus,
              expiryDate: batch.expiry_date,
              qtyBase: baseQty(level?.qty_base ?? 0),
            },
            asOfDate,
          );
          if (!check.sellable && check.reason !== 'empty') {
            throw new SafetyBlockError(
              check.reason,
              batch.id,
              `Blocked sale of batch ${batch.batch_no}: batch is ${check.reason}`,
            );
          }
        }
      }

      const lastOp = await trx
        .selectFrom('ops')
        .select('hash')
        .where('device_id', '=', this.deviceId)
        .orderBy('hlc', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();

      const prevHash = lastOp?.hash ?? GENESIS_HASH;
      const nowMs = ctx.nowMs ?? Date.now();
      const id = generateUlid(nowMs);
      const hlc = this.clock.tick(nowMs);
      const schemaVersion = 1;

      const hash = await computeOpHash({
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deviceId: this.deviceId,
        hlc,
        actorUserId: ctx.actorUserId,
        approverUserId: ctx.approverUserId ?? null,
        type: cmd.type,
        payload: validatedPayload,
        schemaVersion,
        prevHash,
      });

      const op: Op<T> = {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deviceId: this.deviceId,
        hlc,
        actorUserId: ctx.actorUserId,
        approverUserId: ctx.approverUserId ?? null,
        type: cmd.type,
        payload: validatedPayload,
        schemaVersion,
        prevHash,
        hash,
      };

      await trx
        .insertInto('ops')
        .values({
          id: op.id,
          tenant_id: op.tenantId,
          branch_id: op.branchId,
          device_id: op.deviceId,
          hlc: op.hlc,
          actor_user_id: op.actorUserId,
          approver_user_id: op.approverUserId ?? null,
          type: op.type,
          payload: JSON.stringify(op.payload),
          schema_version: op.schemaVersion,
          prev_hash: op.prevHash,
          hash: op.hash,
        })
        .execute();

      await applyOpToProjections(trx, op);
      return op;
    });
  }

  /**
   * Ingests remote ops (e.g. from another device) in any arrival order.
   * Verifies their hash chain, advances the local HLC, inserts unseen ops idempotently,
   * and applies projections so all devices converge to identical state (PLAN §3.4).
   */
  async ingestRemoteOps(
    remoteOps: readonly Op[],
    nowMs: number = Date.now(),
  ): Promise<{ inserted: number }> {
    const check = await verifyHashChain(remoteOps);
    if (!check.valid) {
      throw new Error(`Remote op hash-chain verification failed (${check.errors.length} error(s))`);
    }

    return this.db.transaction().execute(async (trx) => {
      let inserted = 0;
      for (const op of remoteOps) {
        const validatedPayload = validateOpPayload(op.type, op.payload);
        const existing = await trx
          .selectFrom('ops')
          .select('id')
          .where('id', '=', op.id)
          .executeTakeFirst();
        if (existing) continue;

        this.clock.receive(op.hlc, nowMs);

        await trx
          .insertInto('ops')
          .values({
            id: op.id,
            tenant_id: op.tenantId,
            branch_id: op.branchId,
            device_id: op.deviceId,
            hlc: op.hlc,
            actor_user_id: op.actorUserId,
            approver_user_id: op.approverUserId ?? null,
            type: op.type,
            payload: JSON.stringify(validatedPayload),
            schema_version: op.schemaVersion,
            prev_hash: op.prevHash,
            hash: op.hash,
          })
          .execute();

        await applyOpToProjections(trx, { ...op, payload: validatedPayload } as Op);
        inserted += 1;
      }
      return { inserted };
    });
  }
}

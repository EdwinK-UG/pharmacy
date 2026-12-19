import { guardGuidedSaleRecorded } from './guided-sale/guard.js';
import { readStoredVoiceRecord } from './voice-sale/record.js';
import { guardVoiceSaleRecorded } from './voice-sale/guard.js';
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  checkBatchSellable,
  SafetyBlockError,
  toKampalaIsoDate,
  type BatchStatus,
} from './fefo.js';
import {
  computeOpHash,
  GENESIS_HASH,
  sha256Hex,
  verifyHashChain,
  type DeviceChainHead,
  type VerifyChainOptions,
} from './hash-chain.js';
import { guardNotificationOp } from './alert-guards.js';
import { guardPatientOp } from './patient-guards.js';
import { guardExpiryAck, resolveRemoveAll } from './expiry-banner.js';
import {
  authorizeOp,
  canonicalSaleOverrides,
  guardDutyOp,
  guardPharmacistOnDuty,
  guardBarcodeMove,
  guardProductClassChange,
  guardUserOp,
  PermissionDeniedError,
  type AuthorizationResult,
} from './authorization.js';
import {
  enforceLicence,
  guardLicenceInstall,
  readLicence,
  type LicenceEnforcement,
  type LicenceReadout,
} from './licence-gate.js';
import { loadSettings } from './settings.js';
import { roleCan } from './permissions.js';
import {
  planStockAdjustment,
  STOCK_ADJUSTMENT_APPROVAL_ROLES,
  STOCK_ADJUSTMENT_APPROVAL_UGX,
  type StockAdjustment,
  type StockAdjustmentOp,
  type StockAdjustmentType,
} from './stock-adjustment.js';
import { readStockSeen, recordsStockActivity } from './stock-review.js';
import { isStockReviewResolution } from './stock-review-metadata.js';
import { START_OVER_SETUP_OPS, type StartOverSnapshot } from './start-over.js';
import {
  guardOpeningSectionFinished,
  guardOpeningStockCounted,
  guardOpeningStockVoided,
} from './opening-count.js';
import { guardGrnBatchMerges } from './batch-merge.js';
import { guardGrnAutoBatches } from './receiving-guards.js';
import { guardExpiryForKind } from './product-kind.js';
import {
  guardProductKindChange,
  guardProductLifecycle,
  guardProductNotRemoved,
  guardProductsActive,
} from './product-lifecycle.js';
import { HlcClock, parseHlc } from './hlc.js';
import {
  OP_PAYLOAD_SCHEMAS,
  validateOpPayload,
  type LedgerOpPayloadMap,
  type LedgerOpType,
  type Op,
} from './ops.js';
import {
  applyOpToProjections,
  checkpointPosition,
  discardStaleCheckpointJournal,
  dropCheckpoint,
  parsePendingScrub,
  replayProjections,
  type ReplayRunner,
  scrubPatientOps,
  takeSaleNumberClash,
} from './projections.js';
import { canonicalJson } from './canonical.js';
import { isScrubPlaceholder } from './patients.js';
import {
  compareOpOrder,
  footprintsCommute,
  OP_SCHEMA_VERSION,
  opFootprint,
  OpFromFutureError,
  OpFromNewerAppError,
  SCRUB_PENDING_PREFIX,
  UnvouchedScrubError,
  type Footprint,
} from './sync-order.js';
import { generateUlid } from './ulid.js';
import { baseQty } from './units.js';
import { AUTO_DOCUMENT_NUMBER, nextDocumentNumber } from './pos-rules.js';
import { opSigningMessage, SIGNED_OPS, type SignedOpParts } from './op-signing.js';
import { opSignatureState } from './op-signature-check.js';
import {
  guardRetailSale,
  guardReversalLines,
  guardShiftClosed,
  guardShiftOpened,
  guardSaleReversal,
  guardVoidLinks,
  guardWholesaleCash,
} from './sale-guards.js';
import {
  guardWholesaleInvoice,
  guardWholesalePayment,
  guardWholesaleReturn,
} from './wholesale-guards.js';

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
  /**
   * Signs an op with the writer's own signing key, unlocked by their password (ADR-035). Needed
   * for the op types in `SIGNED_OPS` once the writer has a key.
   */
  signOp?: (message: Uint8Array) => string | Promise<string>;
}

/** The writer has a signing key and this change was not signed with it (ADR-035). */
export class SignatureNeededError extends Error {
  constructor() {
    super('Type your password to make this change.');
    this.name = 'SignatureNeededError';
  }
}

export interface LedgerCommand<T extends LedgerOpType = LedgerOpType> {
  type: T;
  payload: LedgerOpPayloadMap[T];
}

/**
 * Single write gateway for all ledger mutations (PLAN §16 rule 2):
 * - Validates typed command payloads with Zod
 * - Enforces built-in patient-safety stock blocks (expired/recalled/quarantined/damaged)
 * - Emits a ULID + HLC + per-device monotonic seq + SHA-256 hash-chained Op
 * - Persists the Op and updates projections inside one SQLite transaction
 */
export class CommandBus {
  private readonly clock: HlcClock;
  private seeded = false;
  /** Highest PHYSICAL clock reading this device wrote an op at (not raised by other devices). */
  private physicalHighMs = 0;
  /** See `CommandBus.open`: null replays statement by statement from here. */
  private replayRunner: ReplayRunner | null = null;
  /** The `clock_high` value last written to `sync_local` (or read from it when the bus opened). */
  private persistedHighMs = 0;
  private accessVersion = 0;
  private readonly accessListeners = new Set<() => void>();

  constructor(
    private readonly db: Kysely<LedgerDatabase>,
    private readonly deviceId: string,
    /**
     * Licensing enforcement (PLAN §16 rule 10). Required, so leaving it out is a compile error;
     * only unit tests and offline tools pass `'unenforced'` (a test scans the app source for it).
     */
    private readonly licence: LicenceEnforcement,
  ) {
    this.clock = new HlcClock(deviceId);
  }

  /**
   * The licence as the core sees it right now (verified again from the stored file), or null on
   * an unenforced bus. The UI reads this to explain a block; the bus enforces it regardless.
   */
  async readLicence(nowMs: number = Date.now()): Promise<LicenceReadout | null> {
    if (this.licence === 'unenforced') return null;
    return readLicence(this.db, this.licence, this.deviceId, nowMs);
  }

  /** Observes committed changes that may affect a signed-in user's access to local data. */
  subscribeAccessChanges = (listener: () => void): (() => void) => {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  };

  getAccessVersion = (): number => this.accessVersion;

  private notifyAccessChanged(): void {
    this.accessVersion += 1;
    for (const listener of this.accessListeners) {
      try {
        listener();
      } catch {
        // A view callback cannot turn a committed write into a reported failure.
      }
    }
  }

  /**
   * How far this device's clock is behind the latest time it has itself written an op at (0 if not
   * behind): a clock wound back. Other devices' ops do not count, so a phone with a fast clock does
   * not make the PC look wrong (review #84).
   */
  clockBehindMs(nowMs: number = Date.now()): number {
    return Math.max(0, this.physicalHighMs - nowMs);
  }

  /**
   * Opens a CommandBus and seeds its HlcClock from the highest stored HLC in `ops`,
   * ensuring restarts on a PC whose wall clock moved backwards remain monotonic.
   */
  static async open(
    db: Kysely<LedgerDatabase>,
    deviceId: string,
    licence: LicenceEnforcement,
    options: {
      /** Replays where the database lives (the PWA's SQLite worker), R1-P2 (d). */
      replayRunner?: ReplayRunner | null;
    } = {},
  ): Promise<CommandBus> {
    const bus = new CommandBus(db, deviceId, licence);
    bus.replayRunner = options.replayRunner ?? null;
    await bus.seedClockFromDb(db);
    // A projection checkpoint journal built for another schema is not kept (ADR-025 §7).
    await db.transaction().execute((trx) => discardStaleCheckpointJournal(trx));
    return bus;
  }

  private async seedClockFromDb(
    executor: Kysely<LedgerDatabase> | Transaction<LedgerDatabase>,
  ): Promise<void> {
    const maxRow = await executor
      .selectFrom('ops')
      .select('hlc')
      .orderBy('hlc', 'desc')
      .limit(1)
      .executeTakeFirst();
    const physical = await executor
      .selectFrom('sync_local')
      .select('value')
      .where('key', '=', `clock_high:${this.deviceId}`)
      .executeTakeFirst();
    if (physical) {
      this.persistedHighMs = Number(physical.value) || 0;
      this.physicalHighMs = Math.max(this.physicalHighMs, this.persistedHighMs);
    } else {
      // A ledger from before this was recorded: this device's own newest op.
      const own = await executor
        .selectFrom('ops')
        .select('hlc')
        .where('device_id', '=', this.deviceId)
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (own?.hlc) this.physicalHighMs = Math.max(this.physicalHighMs, parseHlc(own.hlc).wallMs);
    }
    if (maxRow?.hlc) {
      this.clock.seed(maxRow.hlc);
    }
    this.seeded = true;
  }

  /**
   * Checks whether a barcode string is already registered in `product_barcodes`.
   */
  async findBarcodeProductId(code: string): Promise<string | null> {
    const existing = await this.db
      .selectFrom('product_barcodes')
      .select('product_id')
      .where('code', '=', code.trim())
      .executeTakeFirst();
    return existing?.product_id ?? null;
  }

  async dispatch<T extends LedgerOpType>(
    cmd: LedgerCommand<T>,
    ctx: CommandContext,
    /**
     * Runs inside the dispatch transaction, after the permission check and before the guards, so a
     * side write (a prescription photo) commits with the op or not at all.
     */
    within?: (trx: Transaction<LedgerDatabase>) => Promise<void>,
  ): Promise<Op<T>> {
    if (cmd.type === 'ledger.started_over') throw new Error('Use the start-over recovery flow.');
    if (
      ('stockCount' in cmd.payload && cmd.payload.stockCount !== undefined) ||
      ('stockSeen' in cmd.payload && cmd.payload.stockSeen !== undefined) ||
      (cmd.type === 'alert.resolved' && isStockReviewResolution(cmd.payload))
    ) {
      throw new Error('Use Adjust stock to record a counted quantity.');
    }
    const write = this.dispatchCommand(cmd, ctx, within);
    if (!mayChangeAccess(cmd.type)) return write;
    const op = await write;
    if (changesAccess(op)) this.notifyAccessChanged();
    return op;
  }

  /**
   * Dispatches a batch of commands inside a single SQLite transaction, enforcing every normal
   * validation, permission check, and guard. If any command fails, the whole batch rolls back.
   */
  async dispatchBatch(commands: readonly LedgerCommand[], ctx: CommandContext): Promise<Op[]> {
    if (commands.length === 0) return [];
    for (const cmd of commands) {
      if (cmd.type === 'ledger.started_over') throw new Error('Use the start-over recovery flow.');
      if (
        ('stockCount' in cmd.payload && cmd.payload.stockCount !== undefined) ||
        ('stockSeen' in cmd.payload && cmd.payload.stockSeen !== undefined) ||
        (cmd.type === 'alert.resolved' && isStockReviewResolution(cmd.payload))
      ) {
        throw new Error('Use Adjust stock to record a counted quantity.');
      }
    }
    const baseNow = ctx.nowMs ?? Date.now();
    const ops = await this.db.transaction().execute(async (trx) => {
      const out: Op[] = [];
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (!cmd) continue;
        const opCtx = ctx.nowMs !== undefined ? { ...ctx, nowMs: baseNow + i } : ctx;
        out.push(await this.dispatchCommand(cmd, opCtx, undefined, trx));
      }
      return out;
    });
    if (ops.some((op) => mayChangeAccess(op.type) && changesAccess(op))) {
      this.notifyAccessChanged();
    }
    return ops;
  }

  /** Re-seeds an empty ledger once. An interruption before commit leaves it empty. */
  async seedStartOver(
    snapshot: StartOverSnapshot,
    audit: LedgerOpPayloadMap['ledger.started_over'],
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const head = await trx
        .selectFrom('ops')
        .select(['type', 'payload'])
        .orderBy('seq', 'desc')
        .executeTakeFirst();
      if (head) {
        if (
          head.type === 'ledger.started_over' &&
          (JSON.parse(head.payload) as { resetId?: string }).resetId === audit.resetId
        )
          return;
        throw new Error('Start over can only restore setup to an empty ledger.');
      }
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: this.deviceId,
        actorUserId: snapshot.ownerId,
        nowMs: Date.parse(audit.at),
      };
      await this.dispatchCommand(
        { type: 'licence.installed', payload: snapshot.licence },
        ctx,
        undefined,
        trx,
      );
      for (const cmd of snapshot.setup) {
        if (!START_OVER_SETUP_OPS.has(cmd.type) || cmd.type === 'licence.installed')
          throw new Error('The start-over snapshot contains data that cannot be kept.');
        await this.dispatchCommand(cmd, ctx, undefined, trx);
      }
      await this.dispatchCommand(
        { type: 'ledger.started_over', payload: audit },
        ctx,
        undefined,
        trx,
      );
    });
  }

  /** Rehearse the exact seed with this till's identity and licence policy on a scratch database. */
  async checkStartOverSeed(
    scratch: Kysely<LedgerDatabase>,
    snapshot: StartOverSnapshot,
    audit: LedgerOpPayloadMap['ledger.started_over'],
  ): Promise<void> {
    const bus = await CommandBus.open(scratch, this.deviceId, this.licence);
    await bus.seedStartOver(snapshot, audit);
  }

  /** Applies the complete count, or leaves every batch untouched. */
  async adjustStock(input: StockAdjustment, ctx: CommandContext): Promise<StockAdjustmentOp[]> {
    return this.db.transaction().execute(async (trx) => {
      if (await isReplayDue(trx)) {
        throw new Error('Wait for the latest synced stock to be applied, then reopen the count.');
      }
      const { commands, valueUgx, emptiesBatch } = await planStockAdjustment(trx, input, ctx);
      const first = commands[0];
      if (!first) return [];
      const auth = await authorizeOp(trx, first.type, first.payload, {
        actorUserId: ctx.actorUserId,
        approverUserId: ctx.approverUserId ?? null,
        deviceId: this.deviceId,
      });
      const approvalRequired = emptiesBatch || valueUgx > STOCK_ADJUSTMENT_APPROVAL_UGX;
      if (approvalRequired) requireStockAdjustmentApproval(auth);
      const ops: StockAdjustmentOp[] = [];
      for (const command of commands) {
        const count = command.payload.stockCount;
        if (
          count &&
          approvalRequired &&
          !ctx.approverUserId &&
          auth.actor &&
          STOCK_ADJUSTMENT_APPROVAL_ROLES.includes(auth.actor.role)
        ) {
          count.approvedByActor = true;
        }
        ops.push(await this.dispatchCommand<StockAdjustmentType>(command, ctx, undefined, trx));
      }
      return ops;
    });
  }

  private async dispatchCommand<T extends LedgerOpType>(
    cmd: LedgerCommand<T>,
    ctx: CommandContext,
    within?: (trx: Transaction<LedgerDatabase>) => Promise<void>,
    transaction?: Transaction<LedgerDatabase>,
  ): Promise<Op<T>> {
    if (ctx.deviceId !== this.deviceId) {
      throw new Error(
        `CommandContext deviceId (${ctx.deviceId}) does not match CommandBus deviceId (${this.deviceId})`,
      );
    }
    let validatedPayload = validateOpPayload(cmd.type, cmd.payload);

    const write = async (trx: Transaction<LedgerDatabase>) => {
      if (!this.seeded) {
        await this.seedClockFromDb(trx);
      }

      const confirmsStockReview =
        cmd.type === 'alert.resolved' && isStockReviewResolution(validatedPayload);
      // Licence first: a blocked licence refuses the op before anything else is looked at.
      if (this.licence !== 'unenforced') {
        const licenceOp = confirmsStockReview ? 'stock.moved' : cmd.type;
        await enforceLicence(trx, this.licence, this.deviceId, licenceOp, ctx.nowMs ?? Date.now());
        if (cmd.type === 'licence.installed') {
          await guardLicenceInstall(
            trx,
            this.licence,
            validatedPayload as LedgerOpPayloadMap['licence.installed'],
          );
        }
      }

      // Who may do this? Roles are enforced here, not only in the UI (PLAN §13).
      const auth = await authorizeOp(trx, cmd.type, validatedPayload, {
        actorUserId: ctx.actorUserId,
        approverUserId: ctx.approverUserId ?? null,
        deviceId: this.deviceId,
      });
      if (within) await within(trx);
      if (cmd.type === 'stock.moved') {
        // "Take the whole batch": the quantity is read here, in this transaction (EX1).
        validatedPayload = (await resolveRemoveAll(
          trx,
          validatedPayload as LedgerOpPayloadMap['stock.moved'],
        )) as typeof validatedPayload;
        await guardManualStockMove(
          trx,
          validatedPayload as LedgerOpPayloadMap['stock.moved'],
          auth,
        );
      }
      if (
        cmd.type === 'user.created' ||
        cmd.type === 'user.updated' ||
        cmd.type === 'user.credential_set' ||
        cmd.type === 'sync.device_removed'
      ) {
        await guardUserOp(trx, cmd.type, validatedPayload, auth, ctx.actorUserId);
      } else if (cmd.type === 'product.upserted') {
        await guardProductClassChange(
          trx,
          validatedPayload as LedgerOpPayloadMap['product.upserted'],
          auth,
        );
      } else if (cmd.type === 'product_barcode.upserted') {
        await guardBarcodeMove(
          trx,
          validatedPayload as LedgerOpPayloadMap['product_barcode.upserted'],
          auth,
        );
      } else if (cmd.type === 'duty.started' || cmd.type === 'duty.ended') {
        await guardDutyOp(trx, cmd.type, validatedPayload, auth, await loadSettings(trx));
      } else if (cmd.type === 'guided_sale.recorded') {
        await guardGuidedSaleRecorded(
          trx,
          validatedPayload as LedgerOpPayloadMap['guided_sale.recorded'],
          ctx.actorUserId,
        );
      } else if (cmd.type === 'voice_sale.recorded') {
        await guardVoiceSaleRecorded(
          trx,
          validatedPayload as LedgerOpPayloadMap['voice_sale.recorded'],
          ctx.actorUserId,
        );
      } else if (cmd.type === 'shift.closed') {
        await guardShiftClosed(
          trx,
          validatedPayload as LedgerOpPayloadMap['shift.closed'],
          this.deviceId,
        );
      } else if (cmd.type === 'shift.opened') {
        await guardShiftOpened(
          trx,
          validatedPayload as LedgerOpPayloadMap['shift.opened'],
          this.deviceId,
        );
      }

      // Built-in patient-safety stock check & ledger invariant validation (HANDOFF §4 rule 4)
      if (cmd.type === 'sale.completed') {
        // The receipt number is taken here, in the same transaction as the write, so two quick
        // sales never share one (as credit notes do).
        let salePayload = validatedPayload as LedgerOpPayloadMap['sale.completed'];
        if (salePayload.number === AUTO_DOCUMENT_NUMBER) {
          salePayload = {
            ...salePayload,
            number: await nextDocumentNumber(trx, 'RCP', this.deviceId),
          };
          validatedPayload = salePayload as typeof validatedPayload;
        }
        const expectedTotal =
          salePayload.subtotalUgx -
          salePayload.discountUgx +
          salePayload.taxUgx +
          salePayload.roundingUgx;
        if (salePayload.totalUgx !== expectedTotal) {
          throw new Error(
            `Sale total mismatch: expected ${String(expectedTotal)}, got ${String(salePayload.totalUgx)}`,
          );
        }
        const totalPaid = salePayload.payments.reduce((acc, p) => acc + p.amountUgx, 0);
        if (totalPaid < salePayload.totalUgx) {
          throw new Error(
            `Sale payment shortfall: paid ${String(totalPaid)}, total ${String(salePayload.totalUgx)}`,
          );
        }

        const asOfDate = ctx.asOfDateIso ?? toKampalaIsoDate(salePayload.createdAt);

        const lineFacts = await guardRetailSale(
          trx,
          salePayload,
          this.deviceId,
          auth.bootstrap || auth.holds('stock.negative_override'),
        );

        const saleSettings = await loadSettings(trx);
        await guardPharmacistOnDuty(
          trx,
          salePayload.lines.map((l) => l.productId),
          auth,
          this.deviceId,
          saleSettings,
          ctx.nowMs ?? Date.now(),
        );
        validatedPayload = canonicalSaleOverrides(
          salePayload,
          saleSettings,
        ) as typeof validatedPayload;

        // The batch rows and stock levels guardRetailSale read, in the same transaction (R1-P5).
        for (const [i, line] of salePayload.lines.entries()) {
          if (!line.batchId) continue;
          const batch = lineFacts[i]?.batch;
          if (!batch) {
            throw new Error(`Cannot sell from unknown batch: ${line.batchId}`);
          }
          const check = checkBatchSellable(
            {
              status: batch.status as BatchStatus,
              expiryDate: batch.expiryDate,
              qtyBase: baseQty(batch.qtyBase),
            },
            asOfDate,
          );
          if (!check.sellable && check.reason !== 'empty') {
            throw new SafetyBlockError(
              check.reason,
              line.batchId,
              `Blocked sale of batch ${batch.batchNo}: batch is ${check.reason}`,
            );
          }
        }
      } else if (cmd.type === 'sale.voided') {
        const voidPayload = validatedPayload as LedgerOpPayloadMap['sale.voided'];
        const target = await trx
          .selectFrom('sales')
          .select(['id', 'status', 'channel'])
          .where('id', '=', voidPayload.originalSaleId)
          .executeTakeFirst();
        if (!target) {
          throw new Error(`Cannot void unknown sale: ${voidPayload.originalSaleId}`);
        }
        if (target.channel === 'wholesale') {
          throw new Error(
            'Wholesale invoices cannot be voided from the retail till; post a customer return (credit note) instead',
          );
        }
        if (target.status !== 'completed') {
          throw new Error(
            `Cannot void sale ${voidPayload.originalSaleId}: current status is ${target.status}`,
          );
        }
        await guardSaleReversal(trx, voidPayload, this.deviceId);
        await guardVoidLinks(trx, voidPayload);
        await guardReversalLines(trx, 'void', voidPayload);
      } else if (cmd.type === 'sale.refunded') {
        const refundPayload = validatedPayload as LedgerOpPayloadMap['sale.refunded'];
        const target = await trx
          .selectFrom('sales')
          .select(['id', 'status', 'channel'])
          .where('id', '=', refundPayload.originalSaleId)
          .executeTakeFirst();
        if (!target) {
          throw new Error(`Cannot refund unknown sale: ${refundPayload.originalSaleId}`);
        }
        if (target.channel === 'wholesale') {
          throw new Error(
            'Wholesale invoices cannot be refunded from the retail till; post a customer return (credit note) instead',
          );
        }
        if (target.status !== 'completed') {
          throw new Error(
            `Cannot refund sale ${refundPayload.originalSaleId}: current status is ${target.status}`,
          );
        }
        await guardSaleReversal(trx, refundPayload, this.deviceId);
        await guardReversalLines(trx, 'refund', refundPayload);
      } else if (cmd.type === 'grn.posted') {
        const grnPayload = validatedPayload as LedgerOpPayloadMap['grn.posted'];
        const asOfDate = ctx.asOfDateIso ?? toKampalaIsoDate(ctx.nowMs ?? Date.now());
        const normalizedInv = grnPayload.invoiceNo.trim().toLowerCase();
        const existingGrns = await trx
          .selectFrom('grns')
          .select(['id', 'grn_no', 'invoice_no', 'status'])
          .where('supplier_id', '=', grnPayload.supplierId)
          .where('status', '=', 'posted')
          .execute();
        const dup = existingGrns.find((g) => g.invoice_no.trim().toLowerCase() === normalizedInv);
        if (dup) {
          throw new Error(
            `Duplicate supplier invoice "${grnPayload.invoiceNo}" already posted on GRN ${dup.grn_no}`,
          );
        }
        await guardGrnAutoBatches(trx, grnPayload, await loadSettings(trx));
        await guardGrnBatchMerges(trx, grnPayload);
        for (const line of grnPayload.lines) {
          if (line.qtyBaseReceived > 0 && line.expiryDate < asOfDate) {
            throw new SafetyBlockError(
              'expired',
              line.batchId,
              `Blocked receiving expired batch ${line.batchNo} (expiry ${line.expiryDate} < ${asOfDate})`,
            );
          }
        }
      }

      if (
        cmd.type === 'product.removed' ||
        cmd.type === 'product.discontinued' ||
        cmd.type === 'product.reactivated'
      ) {
        await guardProductLifecycle(trx, cmd.type, validatedPayload as { productId: string });
      } else if (cmd.type === 'product.upserted') {
        await guardProductKindChange(
          trx,
          validatedPayload as LedgerOpPayloadMap['product.upserted'],
        );
      } else if (
        cmd.type === 'product_barcode.upserted' ||
        cmd.type === 'product_unit.upserted' ||
        cmd.type === 'supplier.alias_learned'
      ) {
        await guardProductNotRemoved(
          trx,
          (validatedPayload as { productId: string }).productId,
          cmd.type === 'product_barcode.upserted'
            ? 'Barcode'
            : cmd.type === 'product_unit.upserted'
              ? 'Unit'
              : 'Supplier alias',
        );
      } else if (cmd.type === 'sale.completed') {
        await guardProductsActive(
          trx,
          (validatedPayload as LedgerOpPayloadMap['sale.completed']).lines.map((l) => l.productId),
          'Sale',
        );
      } else if (cmd.type === 'grn.posted') {
        await guardProductsActive(
          trx,
          (validatedPayload as LedgerOpPayloadMap['grn.posted']).lines.map((l) => l.productId),
          'Receiving',
        );
      } else if (cmd.type === 'wholesale.invoice_issued') {
        await guardProductsActive(
          trx,
          (validatedPayload as LedgerOpPayloadMap['wholesale.invoice_issued']).lines.map(
            (l) => l.productId,
          ),
          'Wholesale invoice',
        );
      }

      if (cmd.type === 'batch.received') {
        const received = validatedPayload as LedgerOpPayloadMap['batch.received'];
        await guardExpiryForKind(trx, received.productId, received.expiryDate, 'Receiving');
      }

      if (cmd.type === 'opening_stock.counted') {
        await guardOpeningStockCounted(
          trx,
          validatedPayload as LedgerOpPayloadMap['opening_stock.counted'],
          await loadSettings(trx),
          ctx.nowMs ?? Date.now(),
        );
      } else if (cmd.type === 'opening_stock.voided') {
        await guardOpeningStockVoided(
          trx,
          validatedPayload as LedgerOpPayloadMap['opening_stock.voided'],
        );
      } else if (cmd.type === 'opening_section.finished') {
        await guardOpeningSectionFinished(
          trx,
          validatedPayload as LedgerOpPayloadMap['opening_section.finished'],
        );
      }

      if (cmd.type === 'wholesale.invoice_issued') {
        let invoicePayload = validatedPayload as LedgerOpPayloadMap['wholesale.invoice_issued'];
        // The invoice and delivery note numbers are taken here, in the same transaction as the
        // write, as for receipts and credit notes.
        if (invoicePayload.number === AUTO_DOCUMENT_NUMBER) {
          invoicePayload = {
            ...invoicePayload,
            number: await nextDocumentNumber(trx, 'INV', this.deviceId),
          };
        }
        if (invoicePayload.deliveryNoteNo === AUTO_DOCUMENT_NUMBER) {
          invoicePayload = {
            ...invoicePayload,
            deliveryNoteNo: await nextDocumentNumber(trx, 'DN', this.deviceId),
          };
        }
        await guardPharmacistOnDuty(
          trx,
          invoicePayload.lines.map((l) => l.productId),
          auth,
          this.deviceId,
          await loadSettings(trx),
          ctx.nowMs ?? Date.now(),
        );
        validatedPayload = (await guardWholesaleInvoice(trx, invoicePayload, {
          creditOverrideApproved: auth.holds('wholesale.credit_override'),
          ...(ctx.asOfDateIso ? { asOfDateIso: ctx.asOfDateIso } : {}),
          deviceId: this.deviceId,
        })) as typeof validatedPayload;
      } else if (cmd.type === 'wholesale.payment_received') {
        await guardWholesalePayment(
          trx,
          validatedPayload as LedgerOpPayloadMap['wholesale.payment_received'],
        );
        await guardWholesaleCash(
          trx,
          validatedPayload as LedgerOpPayloadMap['wholesale.payment_received'],
          this.deviceId,
        );
      } else if (cmd.type === 'wholesale.return_posted') {
        let returnPayload = validatedPayload as LedgerOpPayloadMap['wholesale.return_posted'];
        // The credit note number is allocated here, in the same transaction as the write, so two
        // quick submits can never take the same number (final review A, item 9).
        if (returnPayload.number === AUTO_DOCUMENT_NUMBER) {
          returnPayload = {
            ...returnPayload,
            number: await nextDocumentNumber(trx, 'CN', this.deviceId),
          };
        }
        validatedPayload = (await guardWholesaleReturn(
          trx,
          returnPayload,
          this.deviceId,
          await loadSettings(trx),
        )) as typeof validatedPayload;
      }

      // A shelf confirmation with no delta has no notification to close.
      if (!confirmsStockReview) {
        await guardNotificationOp(trx, cmd.type, validatedPayload, this.deviceId);
      }

      if (cmd.type.startsWith('patient.') || cmd.type.startsWith('prescription.')) {
        validatedPayload = (await guardPatientOp(
          trx,
          cmd.type,
          validatedPayload,
          ctx.actorUserId,
          async () => {
            if (this.licence === 'unenforced') return [this.deviceId];
            const { licence } = await readLicence(
              trx,
              this.licence,
              this.deviceId,
              ctx.nowMs ?? Date.now(),
            );
            return licence?.devices.map((device) => device.deviceId) ?? [];
          },
        )) as typeof validatedPayload;
      }

      if (cmd.type === 'expiry.acknowledged') {
        await guardExpiryAck(
          trx,
          validatedPayload as LedgerOpPayloadMap['expiry.acknowledged'],
          ctx.asOfDateIso ?? toKampalaIsoDate(ctx.nowMs ?? Date.now()),
        );
      }

      // This device's chain head and the newest op of any device, in one round trip (R1-P5).
      const { rows: headRows } = await sql<{
        seq: number | null;
        hash: string | null;
        frontier: string | null;
      }>`
        SELECT
          (SELECT seq FROM ops WHERE device_id = ${this.deviceId} ORDER BY seq DESC LIMIT 1) AS seq,
          (SELECT hash FROM ops WHERE device_id = ${this.deviceId} ORDER BY seq DESC LIMIT 1) AS hash,
          (SELECT hlc FROM ops ORDER BY hlc DESC LIMIT 1) AS frontier
      `.execute(trx);
      const head = headRows[0];

      const seq = (head?.seq ?? 0) + 1;
      const prevHash = head?.hash ?? GENESIS_HASH;
      const nowMs = ctx.nowMs ?? Date.now();
      const id = generateUlid(nowMs);
      let hlc = this.clock.tick(nowMs);
      // A local op must sort after everything stored (it is never "late"): a second bus on the same
      // file, or a restore under this one, could otherwise slip one in without the commutation
      // check (review #84). Re-seed and tick again if not.
      if (head?.frontier && head.frontier >= hlc) {
        this.clock.seed(head.frontier);
        hlc = this.clock.tick(nowMs);
      }
      if (nowMs > this.physicalHighMs) {
        this.physicalHighMs = nowMs;
        // Kept in memory for every op; written down at most once a minute (R1-P5). It is read
        // only after a restart, to warn when the clock is more than a day behind.
        if (nowMs - this.persistedHighMs >= CLOCK_HIGH_PERSIST_MS) {
          await trx
            .insertInto('sync_local')
            .values({ key: `clock_high:${this.deviceId}`, value: String(nowMs) })
            .onConflict((oc) => oc.column('key').doUpdateSet({ value: String(nowMs) }))
            .execute();
          this.persistedHighMs = nowMs;
        }
      }
      // Older version 1 readers keep the signed payload but ignore these review-only fields.
      if (recordsStockActivity(cmd.type, validatedPayload)) {
        const stockSeen = await readStockSeen(trx, this.deviceId);
        if (Object.keys(stockSeen).length > 0 && !(await isReplayDue(trx))) {
          validatedPayload = { ...validatedPayload, stockSeen };
        }
      }
      // A person with a signing key signs these changes, and the op is checked as every other
      // device will check it, before it is written (ADR-035).
      if (SIGNED_OPS.has(cmd.type)) {
        const parts = {
          id,
          hlc,
          deviceId: this.deviceId,
          type: cmd.type,
          actorUserId: ctx.actorUserId,
          approverUserId: ctx.approverUserId ?? null,
        };
        if (ctx.signOp) {
          const { signature: _old, ...unsigned } = validatedPayload as Record<string, unknown>;
          void _old;
          const signature = await ctx.signOp(
            opSigningMessage({ ...parts, payload: unsigned } as unknown as SignedOpParts),
          );
          validatedPayload = { ...unsigned, signature } as typeof validatedPayload;
        }
        const state = await opSignatureState(trx, {
          ...parts,
          seq,
          payload: validatedPayload,
        } as unknown as Op);
        if (state === 'not_signed') throw new SignatureNeededError();
      }
      const schemaVersion = OP_SCHEMA_VERSION;

      const hash = await computeOpHash({
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deviceId: this.deviceId,
        seq,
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
        seq,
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
          seq: op.seq,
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

      takeSaleNumberClash(trx); // only this op's own sale counts below
      await applyOpToProjections(trx, op);
      // A receipt or invoice number names one sale: one written here may not take another's.
      const taken = takeSaleNumberClash(trx);
      if (taken !== null) {
        throw new Error(`Number ${taken} is already used by another sale. Try again.`);
      }
      return op;
    };
    return transaction ? write(transaction) : this.db.transaction().execute(write);
  }

  /**
   * Scrubbed patient ops stored without an erase vouching for them yet. Sync stops with a `chain`
   * block when any is left once it has pulled everything the relay holds.
   */
  async pendingScrubs(): Promise<Array<{ opId: string; deviceId: string }>> {
    const rows = await this.db
      .selectFrom('sync_local')
      .select(['key', 'value'])
      .where('key', 'like', `${SCRUB_PENDING_PREFIX}%`)
      .execute();
    return rows.map((r) => ({
      opId: r.key.slice(SCRUB_PENDING_PREFIX.length),
      deviceId: parsePendingScrub(r.value)?.deviceId ?? '?',
    }));
  }

  /** Discards the projection checkpoint (the relay's log was reset, ADR-025 §7). */
  async discardCheckpoint(): Promise<void> {
    await this.db.transaction().execute((trx) => dropCheckpoint(trx));
  }

  /**
   * Throws `PermissionDeniedError` when `ctx` may not write `cmd` now, exactly as `dispatch` would,
   * without writing anything. For an action that must be allowed before it starts and recorded with
   * its outcome after (showing the add-device code: the key and token are only made once allowed).
   */
  async assertMayDispatch<T extends LedgerOpType>(
    cmd: LedgerCommand<T>,
    ctx: CommandContext,
  ): Promise<void> {
    const payload = validateOpPayload(cmd.type, cmd.payload);
    await this.db.transaction().execute(async (trx) => {
      const auth = await authorizeOp(trx, cmd.type, payload, {
        actorUserId: ctx.actorUserId,
        approverUserId: ctx.approverUserId ?? null,
        deviceId: this.deviceId,
      });
      // The owner-only rule is checked before the cloud is asked to block a device.
      if (cmd.type === 'sync.device_removed') {
        await guardUserOp(trx, cmd.type, payload, auth, ctx.actorUserId);
      }
    });
  }

  /** True when stored ops wait for a projection replay (`ingestRemoteOps` with `replay: 'defer'`). */
  async replayDue(): Promise<boolean> {
    const row = await this.db
      .selectFrom('sync_local')
      .select('key')
      .where('key', '=', REPLAY_DUE_KEY)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Replays the projections from the checkpoint (or from op 1) inside `trx`: with the replay runner
   * where the database lives, else here (R1-P2 (d)). The runner works on the same connection, in
   * the transaction `trx` holds open, so a failure rolls the whole replay back as before.
   */
  private async replay(
    trx: Transaction<LedgerDatabase>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<number> {
    const options = { fromCheckpoint: true, ...(onProgress ? { onProgress } : {}) };
    return this.replayRunner ? this.replayRunner(options) : replayProjections(trx, options);
  }

  /**
   * Runs the deferred replay, if one is due: one transaction, so the till waits for it. Callers
   * run it at an idle moment (no open cart). Returns true when it replayed.
   */
  async replayIfDue(onProgress?: (done: number, total: number) => void): Promise<boolean> {
    const replayed = await this.db.transaction().execute(async (trx) => {
      if (!(await isReplayDue(trx))) return false;
      const pendingRestore = await readPendingRestoreRows(trx);
      await this.replay(trx, onProgress);
      if (pendingRestore) await writePendingRestoreRows(trx, pendingRestore);
      return true;
    });
    if (replayed) this.notifyAccessChanged();
    return replayed;
  }

  /**
   * Ingests remote ops (full or incremental batches) in any arrival order.
   * Verifies each device's batch against its stored chain head and `seq` continuity,
   * skips already-stored identical ops idempotently, advances the local HLC,
   * and applies projections so all devices converge to identical state (PLAN §3.4).
   *
   * Projections are defined by the (hlc, id) order (ADR-025). New ops are applied in that order.
   * When one sorts before an op already applied here ("late": written concurrently elsewhere) and
   * does not commute with every op applied after it (`opFootprint`), the projections are replayed
   * from all ops instead, in the same transaction, so the result always equals `rebuildProjections`. The rows of a restore that
   * is still being finished (not derived from any op yet) are kept across that replay.
   */
  async ingestRemoteOps(
    remoteOps: readonly Op[],
    nowMs: number = Date.now(),
    options: VerifyChainOptions & IngestOptions = {},
  ): Promise<IngestResult> {
    const none: IngestResult = { inserted: 0, replayed: false, late: 0, replayDue: false };
    if (remoteOps.length === 0) return none;

    // An op from a newer app is never applied with this build's rules (review #84, SHOULD 4):
    // checked here, the one door every remote op goes through (sync and backup segments alike).
    for (const op of remoteOps) {
      if (!(op.type in OP_PAYLOAD_SCHEMAS) || op.schemaVersion > OP_SCHEMA_VERSION) {
        throw new OpFromNewerAppError(op.id, op.deviceId, op.type);
      }
      if (options.maxAheadMs !== undefined) {
        const ahead = parseHlc(op.hlc).wallMs - nowMs;
        if (ahead > options.maxAheadMs) throw new OpFromFutureError(op.id, op.deviceId, ahead);
      }
    }

    let accessChanged = false;
    const result = await this.db.transaction().execute(async (trx) => {
      if (!this.seeded) {
        await this.seedClockFromDb(trx);
      }

      const deviceIds = [...new Set(remoteOps.map((op) => op.deviceId))];
      const storedHeads = new Map<string, DeviceChainHead>();

      for (const deviceId of deviceIds) {
        const head = await trx
          .selectFrom('ops')
          .select(['seq', 'hash'])
          .where('device_id', '=', deviceId)
          .orderBy('seq', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (head) {
          storedHeads.set(deviceId, { seq: head.seq, hash: head.hash });
        }
      }

      const newOps: Op[] = [];
      // The same op twice in one delivery (a relay page overlap) is skipped, not taken for
      // tampering; two DIFFERENT ops at one position are a fork (review #84, SHOULD 3).
      const seen = new Map<string, Op>();
      for (const op of remoteOps) {
        const key = `${op.deviceId}\u0000${String(op.seq)}`;
        const twin = seen.get(key);
        if (twin) {
          if (twin.id !== op.id || twin.hash !== op.hash) {
            throw new Error(
              `Conflicting remote op at device=${op.deviceId} seq=${String(op.seq)}: ${twin.id}/${twin.hash} and ${op.id}/${op.hash} in one delivery`,
            );
          }
          continue;
        }
        seen.set(key, op);
        const head = storedHeads.get(op.deviceId);
        if (head && op.seq <= head.seq) {
          const existing = await trx
            .selectFrom('ops')
            .select(['id', 'hash'])
            .where('device_id', '=', op.deviceId)
            .where('seq', '=', op.seq)
            .executeTakeFirst();
          if (!existing || existing.id !== op.id || existing.hash !== op.hash) {
            throw new Error(
              `Conflicting remote op at device=${op.deviceId} seq=${String(op.seq)}: expected ${existing?.id ?? 'none'}/${existing?.hash ?? 'none'}, got ${op.id}/${op.hash}`,
            );
          }
          continue;
        }
        newOps.push(op);
      }

      if (newOps.length === 0) return none;

      // Erasure on request (ADR-024 section 6) rewrites `patient.upserted` payloads after the
      // fact; such an op verifies only by the digest a chained `patient.erased` op recorded.
      const newErases = newOps
        .filter((o) => o.type === 'patient.erased')
        .map((o) => o.payload as ErasePayload);
      const erases = [...(await storedErases(trx)), ...newErases];
      const scrubbedOps = scrubVouchers(erases, newOps, options.scrubbedOps);
      const pendingScrubs = await unvouchedPlaceholders(newOps, scrubbedOps);
      if (pendingScrubs.length > 0) {
        const first = pendingScrubs[0] as Op;
        // Never this device's own op (it would have the original), and only when allowed (sync).
        const own = pendingScrubs.find((o) => o.deviceId === this.deviceId);
        if (!options.pendingScrubs || own) {
          throw new UnvouchedScrubError((own ?? first).id, (own ?? first).deviceId);
        }
        // Its erase may come later (another device's chain, a later page, a compacted relay):
        // checked by link now, and recorded until an erase vouches for it (`pendingScrubs()`).
        for (const op of pendingScrubs) {
          scrubbedOps.set(op.id, await sha256Hex(canonicalJson(op.payload)));
        }
      }
      const check = await verifyHashChain(newOps, storedHeads, { ...options, scrubbedOps });
      if (!check.valid) {
        throw new Error(
          `Remote op hash-chain verification failed (${check.errors.length} error(s): ${check.errors[0]?.reason ?? 'unknown'})`,
        );
      }

      // The newest op already applied here: anything sorting before it arrived "late".
      const frontier = await trx
        .selectFrom('ops')
        .select(['hlc', 'id'])
        .orderBy('hlc', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      newOps.sort(compareOpOrder);
      // The projection checkpoint holds what was applied when it was taken: an op sorting before
      // its position is missing from it, so it can no longer be a starting point (ADR-025 §7).
      const ckpt = await checkpointPosition(trx);
      if (ckpt && newOps.some((o) => compareOpOrder(o, ckpt) < 0)) await dropCheckpoint(trx);
      const lateOps = frontier ? newOps.filter((op) => compareOpOrder(op, frontier) < 0) : [];
      const footprintOf = options.footprint ?? opFootprint;
      // Projections already wait for a replay: these ops join it rather than being applied to a
      // state that is about to be thrown away.
      const alreadyDue = await isReplayDue(trx);
      const needsReplay =
        alreadyDue || (lateOps.length > 0 && !(await lateOpsCommute(trx, lateOps, footprintOf)));
      const deferReplay = needsReplay && options.replay === 'defer';
      const replay = needsReplay && !deferReplay;
      const pendingRestore = replay ? await readPendingRestoreRows(trx) : null;

      let inserted = 0;
      for (const op of newOps) {
        const validatedPayload =
          op.type === 'voice_sale.recorded'
            ? readStoredVoiceRecord(op.payload)
            : validateOpPayload(op.type, op.payload);
        this.clock.receive(op.hlc, nowMs);

        await trx
          .insertInto('ops')
          .values({
            id: op.id,
            tenant_id: op.tenantId,
            branch_id: op.branchId,
            device_id: op.deviceId,
            seq: op.seq,
            hlc: op.hlc,
            actor_user_id: op.actorUserId,
            approver_user_id: op.approverUserId ?? null,
            type: op.type,
            // The bytes the hash chain was verified over, not Zod's re-serialised copy: a newer
            // device's extra field must not turn into a false hash_mismatch on the next check.
            payload: JSON.stringify(op.payload),
            schema_version: op.schemaVersion,
            prev_hash: op.prevHash,
            hash: op.hash,
          })
          .execute();

        if (!needsReplay) {
          await applyOpToProjections(trx, { ...op, payload: validatedPayload } as Op);
        }
        inserted += 1;
      }
      for (const op of pendingScrubs) {
        await trx
          .insertInto('sync_local')
          .values({
            key: `${SCRUB_PENDING_PREFIX}${op.id}`,
            value: JSON.stringify({ deviceId: op.deviceId, hash: op.hash }),
          })
          .onConflict((oc) => oc.column('key').doNothing())
          .execute();
      }
      if (newErases.length > 0) await clearVouchedScrubs(trx, newErases);
      // An edit made on another device while (or before) this patient was erased elsewhere is not
      // listed by that erase, so nothing scrubs it: record the patient as owed, and upkeep writes a
      // follow-up erase that lists it (ADR-024 section 6, ADR-025 §2).
      const touchedPatients = new Set<string>();
      for (const op of newOps) {
        if (op.type === 'patient.upserted' || op.type === 'patient.erased') {
          const pid = (op.payload as { patientId?: unknown }).patientId;
          if (typeof pid === 'string') touchedPatients.add(pid);
        }
      }
      if (touchedPatients.size > 0) await recordOwedErasures(trx, touchedPatients);
      // An original that reaches this device after its erase (two relays, a late device): the
      // personal data is scrubbed on arrival, before any projection or replay reads it.
      const newIds = new Set(newOps.map((o) => o.id));
      for (const erase of erases) {
        if (Object.keys(erase.scrubbedOps).some((id) => newIds.has(id))) {
          await scrubPatientOps(trx, erase);
        }
      }
      if (replay) {
        await this.replay(trx);
        if (pendingRestore) await writePendingRestoreRows(trx, pendingRestore);
      } else if (deferReplay && !alreadyDue) {
        // Durable, in the same transaction as the ops: a power cut cannot leave ops that no
        // projection will ever show. `replayIfDue` (or any rebuild) clears it.
        await trx
          .insertInto('sync_local')
          .values({ key: REPLAY_DUE_KEY, value: new Date(nowMs).toISOString() })
          .onConflict((oc) => oc.column('key').doNothing())
          .execute();
      }
      if (options.afterApply) await options.afterApply(trx);
      accessChanged = replay || (!deferReplay && newOps.some(changesAccess));
      return { inserted, replayed: replay, late: lateOps.length, replayDue: deferReplay };
    });
    if (accessChanged) this.notifyAccessChanged();
    return result;
  }
}

function mayChangeAccess(type: LedgerOpType): boolean {
  return type === 'user.created' || type === 'user.updated' || type === 'role.permissions_set';
}

function changesAccess(op: Op): boolean {
  if (op.type !== 'user.updated') return mayChangeAccess(op.type);
  const { fields } = op.payload as LedgerOpPayloadMap['user.updated'];
  return fields.role !== undefined || fields.active !== undefined;
}

type ErasePayload = LedgerOpPayloadMap['patient.erased'];

async function storedErases(trx: Transaction<LedgerDatabase>): Promise<ErasePayload[]> {
  const rows = await trx
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'patient.erased')
    .execute();
  return rows.map((r) => JSON.parse(r.payload) as ErasePayload);
}

/**
 * `op id -> placeholder digest` for the delivered ops an erase may vouch for: a `patient.upserted`
 * of the erased patient itself. Whatever else an erase names (a sale, another patient's op: a
 * forged or damaged erase) gets no voucher and keeps its full content-hash check.
 */
function scrubVouchers(
  erases: readonly ErasePayload[],
  newOps: readonly Op[],
  extra: ReadonlyMap<string, string> | undefined,
): Map<string, string> {
  const byId = new Map(newOps.map((o) => [o.id, o]));
  const out = new Map(extra ?? []);
  for (const erase of erases) {
    for (const [id, digest] of Object.entries(erase.scrubbedOps)) {
      const named = byId.get(id);
      if (
        named?.type === 'patient.upserted' &&
        (named.payload as { patientId?: string }).patientId === erase.patientId
      ) {
        out.set(id, digest);
      }
    }
  }
  return out;
}

/**
 * Delivered `patient.upserted` ops that are exactly the erased placeholder, do not match their own
 * hash, and have no voucher: their erase is not here yet. Anything else that fails its hash is left
 * to the chain check, which reports it as tampering.
 */
async function unvouchedPlaceholders(
  newOps: readonly Op[],
  vouchers: ReadonlyMap<string, string>,
): Promise<Op[]> {
  const out: Op[] = [];
  for (const op of newOps) {
    if (op.type !== 'patient.upserted' || vouchers.has(op.id)) continue;
    if (!isScrubPlaceholder(op.payload)) continue;
    if ((await computeOpHash(op)) === op.hash) continue; // a genuine op that happens to match
    out.push(op);
  }
  return out;
}

/**
 * Patients erased here (an erase is stored) of whom this ledger holds a `patient.upserted` that no
 * erase lists: owed a follow-up erase (`pending_erasures`, finished by `finishPendingErasures`).
 */
export async function recordOwedErasures(
  trx: Transaction<LedgerDatabase>,
  patientIds: ReadonlySet<string>,
): Promise<void> {
  for (const pid of patientIds) {
    const erases = await trx
      .selectFrom('ops')
      .select('payload')
      .where('type', '=', 'patient.erased')
      .where(sql<boolean>`json_extract(payload, '$.patientId') = ${pid}`)
      .execute();
    if (erases.length === 0) continue;
    const listed = new Set<string>();
    for (const e of erases) {
      for (const id of Object.keys((JSON.parse(e.payload) as ErasePayload).scrubbedOps)) {
        listed.add(id);
      }
    }
    const upserts = await trx
      .selectFrom('ops')
      .select('id')
      .where('type', '=', 'patient.upserted')
      .where(sql<boolean>`json_extract(payload, '$.patientId') = ${pid}`)
      .execute();
    if (upserts.some((u) => !listed.has(u.id))) {
      await trx
        .insertInto('pending_erasures')
        .values({ patient_id: pid, restore_id: OWED_BY_SYNC })
        .onConflict((oc) => oc.column('patient_id').doNothing())
        .execute();
    }
  }
}

/** `pending_erasures.restore_id` of an erasure owed because of sync, not a restore. */
export const OWED_BY_SYNC = 'sync';

/** Pending scrubs that a newly arrived erase vouches for (its own patient, the stored digest). */
async function clearVouchedScrubs(
  trx: Transaction<LedgerDatabase>,
  newErases: readonly ErasePayload[],
): Promise<void> {
  for (const erase of newErases) {
    for (const [id, digest] of Object.entries(erase.scrubbedOps)) {
      const key = `${SCRUB_PENDING_PREFIX}${id}`;
      const pending = await trx
        .selectFrom('sync_local')
        .select('key')
        .where('key', '=', key)
        .executeTakeFirst();
      if (!pending) continue;
      const row = await trx
        .selectFrom('ops')
        .select(['type', 'payload'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (row?.type !== 'patient.upserted') continue;
      const payload = JSON.parse(row.payload) as { patientId?: string };
      if (payload.patientId !== erase.patientId) continue;
      if ((await sha256Hex(canonicalJson(payload))) !== digest) continue;
      await trx.deleteFrom('sync_local').where('key', '=', key).execute();
    }
  }
}

interface PendingRestoreRows {
  restores: LedgerDatabase['ledger_restores'][];
  redacted: LedgerDatabase['redacted_ops'][];
}

/**
 * A restore writes its `ledger_restores` / `redacted_ops` rows before its `ledger.restored` op is
 * appended (ADR-011 §5). Until then no op produces them, so a replay would drop them. These are
 * exactly the rows a replay must put back.
 */
async function readPendingRestoreRows(
  trx: Transaction<LedgerDatabase>,
): Promise<PendingRestoreRows | null> {
  const restores = await trx.selectFrom('ledger_restores').selectAll().execute();
  if (restores.length === 0) return null;
  const done = new Set(
    (
      await trx.selectFrom('ops').select('payload').where('type', '=', 'ledger.restored').execute()
    ).map((o) => (JSON.parse(o.payload) as { restoreId: string }).restoreId),
  );
  const pending = restores.filter((r) => !done.has(r.restore_id));
  if (pending.length === 0) return null;
  const ids = pending.map((r) => r.restore_id);
  const redacted = await trx
    .selectFrom('redacted_ops')
    .selectAll()
    .where('restore_id', 'in', ids)
    .execute();
  return { restores: pending, redacted };
}

async function writePendingRestoreRows(
  trx: Transaction<LedgerDatabase>,
  rows: PendingRestoreRows,
): Promise<void> {
  for (const r of rows.restores) {
    await trx
      .insertInto('ledger_restores')
      .values(r)
      .onConflict((oc) => oc.column('restore_id').doNothing())
      .execute();
  }
  for (const r of rows.redacted) {
    await trx
      .insertInto('redacted_ops')
      .values(r)
      .onConflict((oc) => oc.column('op_id').doNothing())
      .execute();
  }
}

/**
 * True when every late op commutes with every op already applied after it (ADR-025), so applying
 * it in place gives the same projections as the canonical (hlc, id) order. `lateOps` is sorted.
 */
async function lateOpsCommute(
  trx: Transaction<LedgerDatabase>,
  lateOps: readonly Op[],
  footprintOf: (op: Op) => Footprint | 'global',
): Promise<boolean> {
  const first = lateOps[0];
  if (!first) return true;
  const lateFootprints = lateOps.map((op) => ({ op, fp: footprintOf(op) }));
  if (lateFootprints.some((l) => l.fp === 'global')) return false;
  const after = await trx
    .selectFrom('ops')
    .select(['hlc', 'id', 'type', 'payload'])
    .where((eb) =>
      eb.or([
        eb('hlc', '>', first.hlc),
        eb.and([eb('hlc', '=', first.hlc), eb('id', '>', first.id)]),
      ]),
    )
    .execute();
  for (const row of after) {
    const fp = footprintOf({ type: row.type, payload: JSON.parse(row.payload) as unknown } as Op);
    for (const l of lateFootprints) {
      if (compareOpOrder(l.op, row) < 0 && !footprintsCommute(l.fp, fp)) return false;
    }
  }
  return true;
}

/**
 * A large stock change (over UGX 50,000 at cost, or emptying a batch) needs an owner or a
 * pharmacist-in-charge who holds the permission for that kind of change: `stock.adjust` for an
 * adjustment or a count, `stock.writeoff` for a write-off, damage, disposal or return to the
 * supplier.
 */
function requireStockAdjustmentApproval(
  auth: AuthorizationResult,
  message = 'An owner or pharmacist-in-charge with stock adjustment access must approve a count change over UGX 50,000 at cost or one that empties a batch.',
  permission: 'stock.adjust' | 'stock.writeoff' = 'stock.adjust',
): void {
  const approver = auth.approver ?? auth.actor;
  if (
    auth.bootstrap ||
    (approver &&
      STOCK_ADJUSTMENT_APPROVAL_ROLES.includes(approver.role) &&
      roleCan(auth.table, approver.role, permission))
  ) {
    return;
  }
  throw new PermissionDeniedError(
    'approval_required',
    message,
    permission,
    permission,
    STOCK_ADJUSTMENT_APPROVAL_ROLES,
  );
}

type MovementType = LedgerOpPayloadMap['stock.moved']['movementType'];

/**
 * Movement types that only ever take stock out, each entered by hand from its own screen: a
 * return to the supplier and an expiry write-off (the expiry review), damage, a disposal after
 * inspection (wholesale returns).
 */
const OUTFLOW_MOVEMENT_TYPES: ReadonlySet<MovementType> = new Set([
  'return_supplier',
  'expire_writeoff',
  'damage',
  'dispose',
]);

/**
 * The checks on a `stock.moved` a person dispatches (R1-M3). PLAN §13 makes the command layer, not
 * the UI, the trust boundary, so:
 *  - only `adjust` and the outflow types above may be dispatched. Stock comes in with a delivery
 *    (`grn.posted`, `batch.received`, an opening count), goes out and back with a sale, a void or
 *    a refund, and there is no transfer flow: a `receive`, `sale`, `refund` or `transfer_*` typed
 *    in by hand would create or destroy stock with no delivery, sale or approval behind it;
 *  - an outflow takes stock out (a negative quantity);
 *  - every move by hand keeps the batch at zero or above, and needs an owner's or a pharmacist's
 *    approval when it is worth over UGX 50,000 at cost or empties the batch (as `adjust` always
 *    did). A counted adjustment (`stockCount`, from `adjustStock`) was approved there as a whole.
 * Dispatch only: ops already in a ledger replay, and synced ops apply, exactly as before.
 */
async function guardManualStockMove(
  trx: Transaction<LedgerDatabase>,
  movement: LedgerOpPayloadMap['stock.moved'],
  auth: AuthorizationResult,
): Promise<void> {
  const outflow = OUTFLOW_MOVEMENT_TYPES.has(movement.movementType);
  if (movement.movementType !== 'adjust' && !outflow) {
    throw new Error(
      'This kind of stock change cannot be entered by hand: stock comes in with a delivery, and goes out or back with a sale, a void or a refund.',
    );
  }
  if (movement.stockCount) return;
  if (outflow && movement.qtyBase > 0) {
    throw new Error(
      'A return to the supplier, a write-off, damage or a disposal takes stock out: it cannot add stock.',
    );
  }
  const batch = await trx
    .selectFrom('batches as b')
    .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
    .select(['b.cost_per_base_unit', 's.qty_base'])
    .where('b.id', '=', movement.batchId)
    .where('b.product_id', '=', movement.productId)
    .executeTakeFirst();
  if (!batch) {
    throw new Error(
      outflow
        ? 'Choose an existing batch of this product.'
        : 'Choose an existing batch to adjust stock.',
    );
  }
  const before = batch.qty_base ?? 0;
  const after = before + movement.qtyBase;
  if (after < 0) {
    throw new Error(
      outflow
        ? `This batch has ${String(Math.max(0, before))} in stock: you cannot take out more, it would go below zero.`
        : 'An adjustment cannot take stock below zero.',
    );
  }
  if (
    (before > 0 && after === 0) ||
    BigInt(Math.abs(movement.qtyBase)) * BigInt(batch.cost_per_base_unit) >
      STOCK_ADJUSTMENT_APPROVAL_UGX
  ) {
    if (outflow) {
      requireStockAdjustmentApproval(
        auth,
        'An owner or pharmacist-in-charge who may write off stock must approve taking out stock worth over UGX 50,000 at cost, or a whole batch.',
        'stock.writeoff',
      );
    } else {
      requireStockAdjustmentApproval(auth);
    }
  }
}

/** `sync_local` key: projections must be replayed to show ops already stored (ADR-025 §3). */
export const REPLAY_DUE_KEY = 'replay_due';

/**
 * How often, at most, the physical clock high-water mark is written to `sync_local` (R1-P5). The
 * bus keeps it exactly in memory; the stored copy only has to survive a restart for the "clock is
 * more than a day behind" warning, so a minute is far finer than needed.
 */
const CLOCK_HIGH_PERSIST_MS = 60_000;

async function isReplayDue(trx: Transaction<LedgerDatabase>): Promise<boolean> {
  const row = await trx
    .selectFrom('sync_local')
    .select('key')
    .where('key', '=', REPLAY_DUE_KEY)
    .executeTakeFirst();
  return row !== undefined;
}

export interface IngestOptions {
  /** Runs inside the ingest transaction after the ops are applied (a restore records redactions). */
  afterApply?: (trx: Transaction<LedgerDatabase>) => Promise<void>;
  /**
   * `defer`: when the projections must be replayed, store the ops and mark the replay due instead
   * of replaying now (sync does this so a replay never runs mid-sale; `replayIfDue` runs it at an
   * idle moment). Default `now`: replay in this transaction (restore, tests, tools).
   */
  replay?: 'now' | 'defer';
  /** Refuse an op dated more than this far ahead of `nowMs` (sync passes a bound; a restore none). */
  maxAheadMs?: number;
  /**
   * Sync: a scrubbed patient op whose erase is not here yet is stored and recorded as pending
   * instead of refused (`pendingScrubs()`). Without it (a restore) it is refused.
   */
  pendingScrubs?: boolean;
  /** Tests only: a different footprint table (the negative controls weaken one entry). */
  footprint?: (op: Op) => Footprint | 'global';
}

export interface IngestResult {
  inserted: number;
  /** The projections were replayed in this call. */
  replayed: boolean;
  /** New ops that sorted before an op already applied here. */
  late: number;
  /** A replay is (now) due: the new ops are stored but not shown until `replayIfDue`. */
  replayDue: boolean;
}

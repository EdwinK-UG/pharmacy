import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { verifyHashChain, type ChainedOp, type HashChainError } from './hash-chain.js';
import { validateOpPayload, type LedgerOpPayloadMap, type LedgerOpType, type Op } from './ops.js';

type DbOrTrx = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

function isNewerLww(
  candidateHlc: string,
  candidateOpId: string,
  existingHlc: string,
  existingOpId: string,
): boolean {
  if (candidateHlc !== existingHlc) {
    return candidateHlc > existingHlc;
  }
  return candidateOpId > existingOpId;
}

async function shouldApplyField(
  trx: DbOrTrx,
  entityType: string,
  entityId: string,
  field: string,
  hlc: string,
  opId: string,
): Promise<boolean> {
  const existing = await trx
    .selectFrom('entity_field_hlc')
    .select(['hlc', 'op_id'])
    .where('entity_type', '=', entityType)
    .where('entity_id', '=', entityId)
    .where('field', '=', field)
    .executeTakeFirst();

  if (existing && !isNewerLww(hlc, opId, existing.hlc, existing.op_id)) {
    return false;
  }

  await trx
    .insertInto('entity_field_hlc')
    .values({
      entity_type: entityType,
      entity_id: entityId,
      field,
      hlc,
      op_id: opId,
    })
    .onConflict((oc) =>
      oc.columns(['entity_type', 'entity_id', 'field']).doUpdateSet({
        hlc,
        op_id: opId,
      }),
    )
    .execute();

  return true;
}

/**
 * Recomputes a single batch's stock_levels row strictly from SUM(stock_movements.qty_base).
 * Stock quantities are NEVER written directly — they are always derived from movements.
 */
async function syncBatchStockLevel(
  trx: DbOrTrx,
  batchId: string,
  productId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('stock_movements')
    .select(sql<number>`COALESCE(SUM(qty_base), 0)`.as('total'))
    .where('batch_id', '=', batchId)
    .executeTakeFirst();

  const total = Number(row?.total ?? 0);
  await trx
    .insertInto('stock_levels')
    .values({
      batch_id: batchId,
      product_id: productId,
      qty_base: total,
    })
    .onConflict((oc) =>
      oc.column('batch_id').doUpdateSet({
        product_id: productId,
        qty_base: total,
      }),
    )
    .execute();
}

async function recordMovement(
  trx: DbOrTrx,
  movement: {
    id: string;
    opId: string;
    batchId: string;
    productId: string;
    qtyBase: number;
    type: string;
    refType?: string | null;
    refId?: string | null;
    reason?: string | null;
  },
): Promise<void> {
  await trx
    .insertInto('stock_movements')
    .values({
      id: movement.id,
      op_id: movement.opId,
      batch_id: movement.batchId,
      product_id: movement.productId,
      qty_base: movement.qtyBase,
      type: movement.type,
      ref_type: movement.refType ?? null,
      ref_id: movement.refId ?? null,
      reason: movement.reason ?? null,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

  await syncBatchStockLevel(trx, movement.batchId, movement.productId);
}

/**
 * Applies a single validated Op to SQLite projection tables inside an existing transaction.
 * Designed to be idempotent and order-independent (per-field LWW for attributes + commutative
 * movement sums for stock) so ops from multiple devices converge identically.
 */
export async function applyOpToProjections(trx: DbOrTrx, op: Op): Promise<void> {
  switch (op.type) {
    case 'product.upserted': {
      const payload = validateOpPayload('product.upserted', op.payload);
      // Ensure product row exists
      const existing = await trx
        .selectFrom('products')
        .select('id')
        .where('id', '=', payload.productId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('products')
          .values({
            id: payload.productId,
            generic_id: payload.fields.genericId ?? null,
            brand_name: payload.fields.brandName ?? payload.productId,
            strength_value: payload.fields.strengthValue ?? null,
            strength_unit: payload.fields.strengthUnit ?? null,
            dosage_form: payload.fields.dosageForm ?? null,
            reg_class: payload.fields.regClass ?? 'OTC',
            is_controlled: payload.fields.isControlled ? 1 : 0,
            active: payload.fields.active === false ? 0 : 1,
            vat_code: payload.fields.vatCode ?? null,
            efris_commodity_code: payload.fields.efrisCommodityCode ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      const fieldMap: Array<
        [
          keyof LedgerOpPayloadMap['product.upserted']['fields'],
          keyof LedgerDatabase['products'],
          unknown,
        ]
      > = [
        ['genericId', 'generic_id', payload.fields.genericId],
        ['brandName', 'brand_name', payload.fields.brandName],
        ['strengthValue', 'strength_value', payload.fields.strengthValue],
        ['strengthUnit', 'strength_unit', payload.fields.strengthUnit],
        ['dosageForm', 'dosage_form', payload.fields.dosageForm],
        ['regClass', 'reg_class', payload.fields.regClass],
        [
          'isControlled',
          'is_controlled',
          payload.fields.isControlled === undefined
            ? undefined
            : payload.fields.isControlled
              ? 1
              : 0,
        ],
        [
          'active',
          'active',
          payload.fields.active === undefined ? undefined : payload.fields.active ? 1 : 0,
        ],
        ['vatCode', 'vat_code', payload.fields.vatCode],
        ['efrisCommodityCode', 'efris_commodity_code', payload.fields.efrisCommodityCode],
      ];

      const updates: Record<string, unknown> = {};
      for (const [fieldKey, colName, val] of fieldMap) {
        if (val === undefined) continue;
        const win = await shouldApplyField(
          trx,
          'product',
          payload.productId,
          fieldKey,
          op.hlc,
          op.id,
        );
        if (win) {
          updates[colName] = val;
        }
      }

      if (Object.keys(updates).length > 0) {
        await trx
          .updateTable('products')
          .set(updates)
          .where('id', '=', payload.productId)
          .execute();
      }
      return;
    }

    case 'batch.received': {
      const p = validateOpPayload('batch.received', op.payload);
      const existing = await trx
        .selectFrom('batches')
        .select('id')
        .where('id', '=', p.batchId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('batches')
          .values({
            id: p.batchId,
            product_id: p.productId,
            batch_no: p.batchNo,
            expiry_date: p.expiryDate,
            gtin: p.gtin ?? null,
            supplier_id: p.supplierId ?? null,
            cost_per_base_unit: p.costPerBaseUnit,
            received_at: p.receivedAt,
            status: 'available',
            location_id: p.locationId ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
        await shouldApplyField(trx, 'batch', p.batchId, 'status', op.hlc, op.id);
      }

      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: p.batchId,
        productId: p.productId,
        qtyBase: p.qtyBase,
        type: 'receive',
        refType: p.refType ?? 'grn',
        refId: p.refId ?? null,
      });

      // Q06 reconciliation: allocate any unresolved unallocated negative-stock movements for this
      // product against the newly received batch (deterministic order by created_at, id).
      const unresolved = await trx
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('product_id', '=', p.productId)
        .where('reconciled_batch_id', 'is', null)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();

      for (const neg of unresolved) {
        await recordMovement(trx, {
          id: `reconcile-${neg.id}`,
          opId: op.id,
          batchId: p.batchId,
          productId: p.productId,
          qtyBase: neg.qty_base, // negative integer
          type: 'sale',
          refType: 'negative_reconcile',
          refId: neg.id,
          reason: 'Reconciled unallocated negative-stock sale on GRN receipt',
        });
        await trx
          .updateTable('unallocated_stock_movements')
          .set({
            reconciled_batch_id: p.batchId,
            reconciled_op_id: op.id,
          })
          .where('id', '=', neg.id)
          .execute();
      }
      return;
    }

    case 'batch.status_changed': {
      const p = validateOpPayload('batch.status_changed', op.payload);
      const win = await shouldApplyField(trx, 'batch', p.batchId, 'status', op.hlc, op.id);
      if (win) {
        await trx
          .updateTable('batches')
          .set({ status: p.status })
          .where('id', '=', p.batchId)
          .execute();
      }
      return;
    }

    case 'stock.moved': {
      const p = validateOpPayload('stock.moved', op.payload);
      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: p.batchId,
        productId: p.productId,
        qtyBase: p.qtyBase,
        type: p.movementType,
        refType: p.refType ?? null,
        refId: p.refId ?? null,
        reason: p.reason ?? null,
      });
      return;
    }

    case 'sale.completed': {
      const p = validateOpPayload('sale.completed', op.payload);
      await trx
        .insertInto('sales')
        .values({
          id: p.saleId,
          number: p.number,
          branch_id: op.branchId,
          device_id: op.deviceId,
          cashier_id: p.cashierId,
          customer_id: p.customerId ?? null,
          channel: p.channel,
          status: 'completed',
          subtotal: p.subtotalUgx,
          discount: p.discountUgx,
          tax: p.taxUgx,
          total: p.totalUgx,
          rounding: p.roundingUgx,
          created_at: p.createdAt,
          shift_id: p.shiftId ?? null,
          efris_fdn: p.efrisFdn ?? null,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();

      for (const line of p.lines) {
        await trx
          .insertInto('sale_lines')
          .values({
            id: line.lineId,
            sale_id: p.saleId,
            product_id: line.productId,
            batch_id: line.batchId,
            unit_level: line.unitLevel,
            qty: line.qty,
            qty_base: line.qtyBase,
            unit_price: line.unitPriceUgx,
            discount: line.discountUgx,
            cost_base: line.costBaseUgx,
            label_instructions: line.labelInstructions ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();

        if (line.batchId) {
          await recordMovement(trx, {
            id: line.movementId,
            opId: op.id,
            batchId: line.batchId,
            productId: line.productId,
            qtyBase: -line.qtyBase,
            type: 'sale',
            refType: 'sale',
            refId: p.saleId,
          });
        } else {
          // Unallocated negative-stock sale (Q06): tracked until reconciled on next GRN
          await trx
            .insertInto('unallocated_stock_movements')
            .values({
              id: line.movementId,
              op_id: op.id,
              product_id: line.productId,
              qty_base: -line.qtyBase,
              reconciled_batch_id: null,
              reconciled_op_id: null,
              created_at: p.createdAt,
            })
            .onConflict((oc) => oc.column('id').doNothing())
            .execute();
        }
      }

      for (const pay of p.payments) {
        await trx
          .insertInto('payments')
          .values({
            id: pay.paymentId,
            sale_id: p.saleId,
            method: pay.method,
            amount: pay.amountUgx,
            ref: pay.ref ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      return;
    }

    case 'sale.refunded': {
      const p = validateOpPayload('sale.refunded', op.payload);
      for (const line of p.lines) {
        await recordMovement(trx, {
          id: line.movementId,
          opId: op.id,
          batchId: line.batchId,
          productId: line.productId,
          qtyBase: line.qtyBase,
          type: 'refund',
          refType: 'sale_refund',
          refId: p.refundId,
          reason: p.reason,
        });
      }
      return;
    }
  }
}

function rowToOp(row: LedgerDatabase['ops']): Op {
  const type = row.type as LedgerOpType;
  const parsedPayload = JSON.parse(row.payload) as unknown;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    deviceId: row.device_id,
    seq: row.seq,
    hlc: row.hlc,
    actorUserId: row.actor_user_id,
    approverUserId: row.approver_user_id,
    type,
    payload: validateOpPayload(type, parsedPayload),
    schemaVersion: row.schema_version,
    prevHash: row.prev_hash,
    hash: row.hash,
  } as Op;
}

/**
 * Rebuilds every projection table from scratch by replaying all ops in deterministic
 * (hlc ASC, id ASC) order inside a single transaction (PLAN §3.4, HANDOFF §4 rule 2).
 */
export async function rebuildProjections(
  db: Kysely<LedgerDatabase>,
): Promise<{ replayedOps: number }> {
  return db.transaction().execute(async (trx) => {
    await trx.deleteFrom('payments').execute();
    await trx.deleteFrom('sale_lines').execute();
    await trx.deleteFrom('sales').execute();
    await trx.deleteFrom('unallocated_stock_movements').execute();
    await trx.deleteFrom('stock_levels').execute();
    await trx.deleteFrom('stock_movements').execute();
    await trx.deleteFrom('batches').execute();
    await trx.deleteFrom('products').execute();
    await trx.deleteFrom('entity_field_hlc').execute();

    const rows = await trx
      .selectFrom('ops')
      .selectAll()
      .orderBy('hlc', 'asc')
      .orderBy('id', 'asc')
      .execute();

    for (const row of rows) {
      await applyOpToProjections(trx, rowToOp(row));
    }

    return { replayedOps: rows.length };
  });
}

export interface LedgerIntegrityReport {
  valid: boolean;
  checkedOps: number;
  hashChainErrors: HashChainError[];
  stockMismatches: Array<{
    batchId: string;
    projectedQtyBase: number;
    computedQtyBase: number;
  }>;
}

/**
 * Verifies per-device SHA-256 hash chains across `ops` (in seq order) AND verifies that every
 * `stock_levels` row equals SUM(stock_movements.qty_base) (PLAN §13, HANDOFF §3 M03).
 */
export async function verifyLedgerIntegrity(
  db: Kysely<LedgerDatabase>,
): Promise<LedgerIntegrityReport> {
  const opRows = await db
    .selectFrom('ops')
    .selectAll()
    .orderBy('device_id', 'asc')
    .orderBy('seq', 'asc')
    .execute();

  const chainedOps: ChainedOp[] = opRows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    deviceId: row.device_id,
    seq: row.seq,
    hlc: row.hlc,
    actorUserId: row.actor_user_id,
    approverUserId: row.approver_user_id,
    type: row.type,
    payload: JSON.parse(row.payload) as unknown,
    schemaVersion: row.schema_version,
    prevHash: row.prev_hash,
    hash: row.hash,
  }));

  const chainResult = await verifyHashChain(chainedOps);

  const projectedLevels = await db.selectFrom('stock_levels').selectAll().execute();
  const computedRows = await db
    .selectFrom('stock_movements')
    .select(['batch_id', sql<number>`COALESCE(SUM(qty_base), 0)`.as('total')])
    .groupBy('batch_id')
    .execute();

  const projectedMap = new Map(projectedLevels.map((r) => [r.batch_id, r.qty_base]));
  const computedMap = new Map(computedRows.map((r) => [r.batch_id, Number(r.total)]));
  const allBatchIds = new Set([...projectedMap.keys(), ...computedMap.keys()]);

  const stockMismatches: LedgerIntegrityReport['stockMismatches'] = [];
  for (const batchId of allBatchIds) {
    const projectedQtyBase = projectedMap.get(batchId) ?? 0;
    const computedQtyBase = computedMap.get(batchId) ?? 0;
    if (projectedQtyBase !== computedQtyBase) {
      stockMismatches.push({ batchId, projectedQtyBase, computedQtyBase });
    }
  }

  return {
    valid: chainResult.valid && stockMismatches.length === 0,
    checkedOps: chainResult.checkedCount,
    hashChainErrors: chainResult.errors,
    stockMismatches,
  };
}

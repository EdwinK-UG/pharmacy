import type { LedgerDatabase } from '@dawa/db';
import { sql, type Transaction } from 'kysely';
import { formatUgx, ugx } from './money.js';
import type { LedgerOpPayloadMap } from './ops.js';

type Trx = Transaction<LedgerDatabase>;

/** A till rule that the payload broke (no open shift, stock over the batch, bad discount ...). */
export class SaleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SaleValidationError';
  }
}

/**
 * The shift must be open and belong to this device. A sale, a cash refund or a cash payment that
 * lands in a closed or foreign shift would change a Z-report that was already counted.
 */
export async function requireOpenShift(
  trx: Trx,
  shiftId: string | null | undefined,
  deviceId: string,
  what: string,
): Promise<void> {
  if (!shiftId) {
    throw new SaleValidationError(`${what} needs an open shift on this device: open a shift first`);
  }
  const shift = await trx
    .selectFrom('shifts')
    .select(['status', 'device_id'])
    .where('id', '=', shiftId)
    .executeTakeFirst();
  if (!shift || shift.device_id !== deviceId || shift.status !== 'open') {
    throw new SaleValidationError(`${what}: shift ${shiftId} is not an open shift on this device`);
  }
}

/**
 * A shift is closed by its own till, once (ADR-025). Closing another device's shift from here would
 * cut that till off mid-sale; and keeping every op on a shift on its own device's chain is what
 * lets sync apply shift ops in any order (a device's chain always arrives in order).
 */
export async function guardShiftClosed(
  trx: Trx,
  payload: LedgerOpPayloadMap['shift.closed'],
  deviceId: string,
): Promise<void> {
  await requireOpenShift(trx, payload.shiftId, deviceId, 'Closing a shift');
}

/**
 * One open shift per device. A second `shift.opened` while one is still open would count the
 * opening float twice and leave the first shift's Z-report behind. A shift open on another device is
 * a different till and is allowed.
 */
export async function guardShiftOpened(
  trx: Trx,
  payload: LedgerOpPayloadMap['shift.opened'],
  deviceId: string,
): Promise<void> {
  // The id is a new shift's name: reusing the id of any shift (even a closed one) would be logged
  // but change nothing, because the projection keeps the first row.
  const same = await trx
    .selectFrom('shifts')
    .select('id')
    .where('id', '=', payload.shiftId)
    .executeTakeFirst();
  if (same) {
    throw new SaleValidationError(
      `Shift ${payload.shiftId} already exists: a new shift needs a new id`,
    );
  }
  const open = await trx
    .selectFrom('shifts')
    .select('id')
    .where('device_id', '=', deviceId)
    .where('status', '=', 'open')
    .executeTakeFirst();
  if (open) {
    throw new SaleValidationError(
      'A shift is already open on this device: close it (and count the cash) before opening another',
    );
  }
}

/** What the database says about one line of a sale (one read for all lines, `loadSaleLineFacts`). */
export interface SaleLineFact {
  /** The batch named by the line, or null (a no-stock line, or a batch that does not exist). */
  batch: {
    productId: string;
    batchNo: string;
    expiryDate: string;
    status: string;
    /** On hand now (0 when the batch has no stock row yet). */
    qtyBase: number;
  } | null;
  /** Base units in one of the line's unit, or null when the product has no such unit. */
  unitBaseQty: number | null;
  /** The product's name, for messages (its id when the product is unknown). */
  productName: string;
}

/**
 * Every line's batch (with its stock level), unit and product name in ONE statement (R1-P5: the
 * per-line reads were 3 round trips a line, and the stock check and the expiry check read the same
 * stock row twice). Indexed like `payload.lines`.
 */
export async function loadSaleLineFacts(
  trx: Trx,
  lines: LedgerOpPayloadMap['sale.completed']['lines'],
): Promise<SaleLineFact[]> {
  if (lines.length === 0) return [];
  const { rows } = await sql<{
    i: number;
    batch_product_id: string | null;
    batch_no: string | null;
    expiry_date: string | null;
    status: string | null;
    qty_base: number | null;
    base_qty: number | null;
    brand_name: string | null;
  }>`
    WITH l(i, product_id, batch_id, unit_level) AS (
      VALUES ${sql.join(lines.map((l, i) => sql`(${i}, ${l.productId}, ${l.batchId}, ${l.unitLevel})`))}
    )
    SELECT l.i AS i, b.product_id AS batch_product_id, b.batch_no AS batch_no,
           b.expiry_date AS expiry_date, b.status AS status, s.qty_base AS qty_base,
           u.base_qty AS base_qty, p.brand_name AS brand_name
    FROM l
    LEFT JOIN batches b ON b.id = l.batch_id
    LEFT JOIN stock_levels s ON s.batch_id = l.batch_id
    LEFT JOIN product_units u ON u.product_id = l.product_id AND u.level = l.unit_level
    LEFT JOIN products p ON p.id = l.product_id
  `.execute(trx);
  const facts: SaleLineFact[] = lines.map((l) => ({
    batch: null,
    unitBaseQty: null,
    productName: l.productId,
  }));
  for (const r of rows) {
    const fact = facts[Number(r.i)];
    if (!fact) continue;
    fact.unitBaseQty = r.base_qty === null ? null : Number(r.base_qty);
    fact.productName = r.brand_name ?? fact.productName;
    if (r.batch_product_id !== null) {
      fact.batch = {
        productId: r.batch_product_id,
        batchNo: r.batch_no ?? '',
        expiryDate: r.expiry_date ?? '',
        status: r.status ?? '',
        qtyBase: Number(r.qty_base ?? 0),
      };
    }
  }
  return facts;
}

/**
 * Money and stock invariants of a retail sale that the UI is not trusted to keep (Final review A):
 *  - an open shift on this device (item 6), so every sale lands in a Z-report;
 *  - a line discount never exceeds the line's gross (item 12);
 *  - the sale's subtotal is the sum of qty x unit price and its discount the sum of the line
 *    discounts, as the till computes them (R1-S1; the wholesale guard already checks this);
 *  - each line's quantity in base units is its quantity in its unit times that unit's size, and a
 *    line's batch is a batch of the line's product (R1-S1: else stock is taken from the wrong
 *    product, or 1 box is charged but 1 tablet leaves stock);
 *  - non-cash payments never exceed the total, so change comes only out of cash (item 13);
 *  - a batched line may not take more than the batch holds unless the actor or the approver holds
 *    `stock.negative_override` (item 5): a parked or restored cart must not skip that approval.
 * Dispatch only: a sale op already in a ledger replays, and a synced one applies, as before.
 * Returns the line facts it read, so the caller's expiry check does not read them again.
 */
export async function guardRetailSale(
  trx: Trx,
  payload: LedgerOpPayloadMap['sale.completed'],
  deviceId: string,
  negativeStockApproved: boolean,
): Promise<SaleLineFact[]> {
  await requireOpenShift(trx, payload.shiftId, deviceId, 'A sale');

  let gross = 0;
  let lineDiscounts = 0;
  for (const line of payload.lines) {
    const lineGross = line.qty * line.unitPriceUgx;
    if (line.discountUgx > lineGross) {
      throw new SaleValidationError(
        `Line discount ${String(line.discountUgx)} is more than the line total ${String(lineGross)}`,
      );
    }
    gross += lineGross;
    lineDiscounts += line.discountUgx;
  }
  if (payload.subtotalUgx !== gross) {
    throw new SaleValidationError(
      `The lines add up to ${formatUgx(ugx(gross))}, but the sale's subtotal is ${formatUgx(ugx(payload.subtotalUgx))}`,
    );
  }
  if (payload.discountUgx !== lineDiscounts) {
    throw new SaleValidationError(
      `The line discounts add up to ${formatUgx(ugx(lineDiscounts))}, but the sale's discount is ${formatUgx(ugx(payload.discountUgx))}`,
    );
  }

  const nonCash = payload.payments
    .filter((p) => p.method !== 'cash')
    .reduce((a, p) => a + p.amountUgx, 0);
  if (nonCash > payload.totalUgx) {
    throw new SaleValidationError(
      `Non-cash payments (${String(nonCash)}) are more than the sale total (${String(payload.totalUgx)}): only cash can give change`,
    );
  }

  const facts = await loadSaleLineFacts(trx, payload.lines);
  const wanted = new Map<string, { qty: number; onHand: number; label: string }>();
  for (const [i, line] of payload.lines.entries()) {
    const fact = facts[i] as SaleLineFact;
    if (fact.unitBaseQty === null) {
      throw new SaleValidationError(
        `${fact.productName} has no "${line.unitLevel}" selling unit: set up its selling units in Products first`,
      );
    }
    if (line.qty * fact.unitBaseQty !== line.qtyBase) {
      throw new SaleValidationError(
        `${String(line.qty)} ${line.unitLevel} is ${String(line.qty * fact.unitBaseQty)} base units, not ${String(line.qtyBase)}: add the item to the sale again`,
      );
    }
    if (!line.batchId) continue;
    if (fact.batch && fact.batch.productId !== line.productId) {
      throw new SaleValidationError(
        `Line ${String(i + 1)}: batch ${fact.batch.batchNo} is not a batch of ${fact.productName}`,
      );
    }
    const w = wanted.get(line.batchId) ?? {
      qty: 0,
      onHand: fact.batch?.qtyBase ?? 0,
      label: `${fact.batch?.batchNo || line.batchId} of ${fact.productName}`,
    };
    w.qty += line.qtyBase;
    wanted.set(line.batchId, w);
  }

  if (!negativeStockApproved) {
    for (const { qty, onHand, label } of wanted.values()) {
      if (qty > onHand) {
        throw new SaleValidationError(
          `Batch ${label} has ${String(onHand)} in stock but the sale takes ${String(qty)}: selling more than the batch holds needs a manager's negative-stock approval`,
        );
      }
    }
  }
  return facts;
}

/**
 * A void or refund names the open shift it happens in, so the cash is netted there. Without a
 * `shiftId` it would be netted in the sale's own shift: allowed only while that shift is still
 * open (the same shift's Z-report is still being counted). If the sale's shift is already closed,
 * a reversal with no shift would change a closed Z-report, so `dispatch` refuses it (final review
 * A, item 7). The schema field stays optional so ops written earlier still replay; only dispatch
 * enforces this.
 */
export async function guardSaleReversal(
  trx: Trx,
  payload: LedgerOpPayloadMap['sale.voided'] | LedgerOpPayloadMap['sale.refunded'],
  deviceId: string,
): Promise<void> {
  if (payload.shiftId) {
    await requireOpenShift(trx, payload.shiftId, deviceId, 'A void or refund');
    return;
  }
  const sale = await trx
    .selectFrom('sales')
    .select('shift_id')
    .where('id', '=', payload.originalSaleId)
    .executeTakeFirst();
  if (!sale?.shift_id) return;
  const shift = await trx
    .selectFrom('shifts')
    .select('status')
    .where('id', '=', sale.shift_id)
    .executeTakeFirst();
  if (shift && shift.status !== 'open') {
    throw new SaleValidationError(
      `Sale ${payload.originalSaleId} belongs to a closed shift: a void or refund must name the open shift it happens in, so the closed Z-report does not change`,
    );
  }
}

/** A batch's number for messages (its id when the batch is unknown). Read on the refusal path only. */
async function batchNumber(trx: Trx, batchId: string): Promise<string> {
  const row = await trx
    .selectFrom('batches')
    .select('batch_no')
    .where('id', '=', batchId)
    .executeTakeFirst();
  return row?.batch_no || batchId;
}

/** A product's name for messages (its id when the product is unknown). Refusal path only. */
async function productNameOf(trx: Trx, productId: string): Promise<string> {
  const row = await trx
    .selectFrom('products')
    .select('brand_name')
    .where('id', '=', productId)
    .executeTakeFirst();
  return row?.brand_name || productId;
}

/**
 * A void or refund puts back only what the sale took (R1-S1). Each line maps to the sale's lines:
 *  - a batched line to the sale lines of the same batch AND product: together the reversal puts
 *    back no more than they sold (a void restoring 90 of a line that sold 1, or a refund into a
 *    batch the sale never touched, would create stock);
 *  - a no-stock void line (Q06) must name its sale line (`originalMovementId`), of the same product,
 *    and put back no more than that line sold.
 * "Already reversed" is always nothing: a sale is reversed once (its status must be `completed`).
 *
 * A refund also may not reverse a sale with a no-stock line (R1-M2): a refund line must name a
 * batch, so that line would stay owed and the next delivery would be charged for goods that came
 * back. Such a sale is reversed with Void, which also cancels its no-stock lines.
 * Dispatch only: reversal ops already in a ledger replay, and synced ones apply, as before.
 */
export async function guardReversalLines(
  trx: Trx,
  kind: 'void' | 'refund',
  payload: LedgerOpPayloadMap['sale.voided'] | LedgerOpPayloadMap['sale.refunded'],
): Promise<void> {
  const saleLines = await trx
    .selectFrom('sale_lines')
    .select(['product_id', 'batch_id', 'qty_base', 'movement_id'])
    .where('sale_id', '=', payload.originalSaleId)
    .execute();
  if (kind === 'refund' && saleLines.some((l) => l.batch_id === null)) {
    throw new SaleValidationError(
      'This sale has an item that was sold with no stock on the system, so it cannot be refunded. Use Void to cancel the whole sale.',
    );
  }
  const sold = new Map<string, number>();
  for (const l of saleLines) {
    if (l.batch_id === null) continue;
    const key = `${l.batch_id}\u0000${l.product_id}`;
    sold.set(key, (sold.get(key) ?? 0) + l.qty_base);
  }
  const back = new Map<string, number>();
  const backByMovement = new Map<string, number>();
  for (const line of payload.lines) {
    if (line.batchId) {
      const key = `${line.batchId}\u0000${line.productId}`;
      const total = (back.get(key) ?? 0) + line.qtyBase;
      back.set(key, total);
      const took = sold.get(key) ?? 0;
      if (total > took) {
        const [batchNo, productName] = await Promise.all([
          batchNumber(trx, line.batchId),
          productNameOf(trx, line.productId),
        ]);
        throw new SaleValidationError(
          `This ${kind} puts back ${String(total)} of ${productName} from batch ${batchNo}, but the sale took ${String(took)} of it from that batch`,
        );
      }
      continue;
    }
    const movementId = 'originalMovementId' in line ? line.originalMovementId : undefined;
    if (!movementId) {
      throw new SaleValidationError(
        'A void line with no batch must name the sale line it reverses (sold with no stock)',
      );
    }
    const saleLine = saleLines.find((l) => l.movement_id === movementId && l.batch_id === null);
    if (!saleLine) {
      throw new SaleValidationError(
        `A void line of ${await productNameOf(trx, line.productId)} does not match any item of this sale that was sold with no stock`,
      );
    }
    if (saleLine.product_id !== line.productId) {
      const [voided, sold] = await Promise.all([
        productNameOf(trx, line.productId),
        productNameOf(trx, saleLine.product_id),
      ]);
      throw new SaleValidationError(
        `A void line of ${voided} points at the sale's ${sold} line: it must be the same product`,
      );
    }
    const total = (backByMovement.get(movementId) ?? 0) + line.qtyBase;
    backByMovement.set(movementId, total);
    if (total > saleLine.qty_base) {
      throw new SaleValidationError(
        `This void puts back ${String(total)}, but that line sold ${String(saleLine.qty_base)}`,
      );
    }
  }
}

/** A no-stock void line must point at a line of the sale being voided. */
export async function guardVoidLinks(
  trx: Trx,
  payload: LedgerOpPayloadMap['sale.voided'],
): Promise<void> {
  for (const line of payload.lines) {
    if (!line.originalMovementId) continue;
    const found = await trx
      .selectFrom('sale_lines')
      .select('id')
      .where('movement_id', '=', line.originalMovementId)
      .where('sale_id', '=', payload.originalSaleId)
      .executeTakeFirst();
    if (!found) {
      throw new SaleValidationError(
        `A void line of ${await productNameOf(trx, line.productId)} does not match any item of this sale`,
      );
    }
  }
}

/** Cash taken on a receivable goes into an open shift's drawer (item 8). */
export async function guardWholesaleCash(
  trx: Trx,
  payload: LedgerOpPayloadMap['wholesale.payment_received'],
  deviceId: string,
): Promise<void> {
  if (payload.method !== 'cash') return;
  await requireOpenShift(trx, payload.shiftId, deviceId, 'A cash payment');
}

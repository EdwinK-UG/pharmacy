import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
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

/**
 * Money and stock invariants of a retail sale that the UI is not trusted to keep (Final review A):
 *  - an open shift on this device (item 6), so every sale lands in a Z-report;
 *  - a line discount never exceeds the line's gross (item 12);
 *  - non-cash payments never exceed the total, so change comes only out of cash (item 13);
 *  - a batched line may not take more than the batch holds unless the actor or the approver holds
 *    `stock.negative_override` (item 5): a parked or restored cart must not skip that approval.
 */
export async function guardRetailSale(
  trx: Trx,
  payload: LedgerOpPayloadMap['sale.completed'],
  deviceId: string,
  negativeStockApproved: boolean,
): Promise<void> {
  await requireOpenShift(trx, payload.shiftId, deviceId, 'A sale');

  for (const line of payload.lines) {
    const gross = line.qty * line.unitPriceUgx;
    if (line.discountUgx > gross) {
      throw new SaleValidationError(
        `Line discount ${String(line.discountUgx)} is more than the line total ${String(gross)}`,
      );
    }
  }

  const nonCash = payload.payments
    .filter((p) => p.method !== 'cash')
    .reduce((a, p) => a + p.amountUgx, 0);
  if (nonCash > payload.totalUgx) {
    throw new SaleValidationError(
      `Non-cash payments (${String(nonCash)}) are more than the sale total (${String(payload.totalUgx)}): only cash can give change`,
    );
  }

  if (negativeStockApproved) return;
  const wanted = new Map<string, number>();
  for (const line of payload.lines) {
    if (!line.batchId) continue;
    wanted.set(line.batchId, (wanted.get(line.batchId) ?? 0) + line.qtyBase);
  }
  for (const [batchId, qty] of wanted) {
    const level = await trx
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', batchId)
      .executeTakeFirst();
    const onHand = level?.qty_base ?? 0;
    if (qty > onHand) {
      throw new SaleValidationError(
        `Batch ${batchId} has ${String(onHand)} in stock but the sale takes ${String(qty)}: selling more than the batch holds needs a manager's negative-stock approval`,
      );
    }
  }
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

/**
 * A refund puts back only the lines that name a batch (a refund line must name one), and pays out
 * the whole sale's cash. A line sold with no stock on the system (Q06) would stay owed, so the next
 * delivery of that product would be charged for goods that came back (R1-M2). Such a sale is
 * reversed with Void, which also cancels its no-stock lines. Dispatch only: refund ops already in
 * a ledger replay and sync exactly as before.
 */
export async function guardRefundHasNoStockLines(
  trx: Trx,
  payload: LedgerOpPayloadMap['sale.refunded'],
): Promise<void> {
  const noStock = await trx
    .selectFrom('sale_lines')
    .select('id')
    .where('sale_id', '=', payload.originalSaleId)
    .where('batch_id', 'is', null)
    .executeTakeFirst();
  if (noStock) {
    throw new SaleValidationError(
      'This sale has an item that was sold with no stock on the system, so it cannot be refunded. Use Void to cancel the whole sale.',
    );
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
        `Void line points at ${line.originalMovementId}, which is not a line of sale ${payload.originalSaleId}`,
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

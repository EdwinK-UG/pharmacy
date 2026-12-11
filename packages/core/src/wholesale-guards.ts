import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
import {
  checkBatchSellable,
  SafetyBlockError,
  toKampalaIsoDate,
  type BatchStatus,
} from './fefo.js';
import { divRoundHalfUpUgx, ugx } from './money.js';
import type { LedgerOpPayloadMap } from './ops.js';
import {
  effectiveMinShelfLifeMonths,
  isBelowMinimumMargin,
  meetsMinShelfLife,
  resolveUnitPrice,
  type PriceBreak,
} from './pricing.js';
import { baseQty } from './units.js';
import { requireOpenShift } from './sale-guards.js';
import { loadSettings, type AppSettings } from './settings.js';
import {
  ComplianceBlockError,
  CreditLimitError,
  customerBalanceUgx,
  evaluateCreditLimit,
  evaluateWholesaleCompliance,
  listReturnableLines,
  returnLineCreditUgx,
  signedOrderDueBy,
  WholesaleValidationError,
} from './wholesale.js';

type Trx = Transaction<LedgerDatabase>;

export interface WholesaleGuardContext {
  /** True when the actor, or the approver who entered their PIN, may override a credit limit. */
  creditOverrideApproved: boolean;
  asOfDateIso?: string;
  /** This till. Cash taken on the invoice goes into a shift that is open on it (review R4-M3). */
  deviceId?: string;
}

// ---- prices (review R4-M1) ------------------------------------------------------------------

export interface WholesalePriceCut {
  lineId: string;
  /** `below_list`: under the lowest price the desk itself would charge; `below_margin`: under cost + X %. */
  kind: 'below_list' | 'below_margin';
}

interface UnitRow {
  level: string;
  base_qty: number;
  sell_price: number;
}

/** The lowest price `resolveUnitPrice` gives for `unit` at any quantity from `minQty` to `maxQty`. */
function lowestBreakPrice(
  breaks: readonly PriceBreak[],
  unit: UnitRow,
  minQty: number,
  maxQty: number,
): number {
  // The resolved price only changes where a break starts: the ends and every break inside.
  const qtys = [
    minQty,
    ...breaks
      .filter((b) => b.unitLevel === unit.level && b.minQty > minQty && b.minQty <= maxQty)
      .map((b) => b.minQty),
  ];
  return Math.min(
    ...qtys.map((q) => resolveUnitPrice(breaks, unit.level, q, unit.sell_price).priceUgx as number),
  );
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * Whether `total` base units are a sum of whole packs of the given sizes, any number of each
 * (PR #166 review 3: 130 tablets are a pack of 30 and a box of 100). The work is bounded by the
 * pack sizes, never by the quantity: with the sizes divided by their common factor, every count
 * from (smallest − 1) × (largest − 1) up can be made (Schur's bound), so only counts below that
 * are worked out, one step per count and size.
 */
export function isWholePacks(total: number, sizes: readonly number[]): boolean {
  if (total === 0) return true;
  const common = sizes.reduce(gcd, 0);
  if (common === 0 || total % common !== 0) return false;
  const steps = [...new Set(sizes.map((s) => s / common))].sort((a, b) => a - b);
  const count = total / common;
  const smallest = steps[0] ?? 1;
  const largest = steps[steps.length - 1] ?? 1;
  if (count >= (smallest - 1) * (largest - 1)) return true;
  const made = new Uint8Array(count + 1);
  made[0] = 1;
  for (let q = smallest; q <= count; q++) {
    for (const step of steps) {
      if (step > q) break;
      if (made[q - step] === 1) {
        made[q] = 1;
        break;
      }
    }
  }
  return made[count] === 1;
}

/**
 * A unit price typed below what the desk would charge is a discount by another name, and so is a
 * price below the owner's minimum margin (review R4-M1). This finds the lines that are, from the
 * ledger (never from the screen): the customer's price list, the units' own prices and each
 * batch's cost.
 *
 * "What the desk would charge" is the lowest price `deriveWholesaleOrder` can produce for a line,
 * so an invoice built on the screen without typing a price never needs approval:
 *  - the quantity break for any quantity of that unit up to the product's total on the invoice
 *    (a row's break uses the row quantity, and a row can be split over batches);
 *  - for the single-unit level, a pack's price per unit, only in the shape a pack split makes: the
 *    loose remainders of a pack row split at a batch boundary are sold at that price, and they
 *    always add up to whole packs. Loose lines priced below the loose unit's own price are put with
 *    the pack price they rely on (the dearest pack price per unit at or under theirs); per price
 *    they must add up to whole packs, of any sizes whose price per unit is at or under that price,
 *    or they are a cut (PR #166 review: 1 box plus 99 loose tablets, or 150 loose tablets, at the
 *    box price per tablet). Whole packs at or under the price cost the customer no more at the
 *    desk, so this opens no gap; and a split pack row always leaves whole packs of its own size
 *    (review 3: a pack of 30 and a box of 100 split at 400 a tablet leave 130 tablets).
 * A price above the list is the seller's call and is never flagged.
 */
export async function findWholesalePriceCuts(
  trx: Trx,
  payload: LedgerOpPayloadMap['wholesale.invoice_issued'],
  minMarginPercent: number,
): Promise<WholesalePriceCut[]> {
  const productIds = [...new Set(payload.lines.map((l) => l.productId))];
  if (productIds.length === 0) return [];
  const customer = payload.customerId
    ? await trx
        .selectFrom('customers')
        .select('price_list_id')
        .where('id', '=', payload.customerId)
        .executeTakeFirst()
    : undefined;
  const priceListId = customer?.price_list_id ?? null;
  const unitRows = await trx
    .selectFrom('product_units')
    .select(['product_id', 'level', 'base_qty', 'sell_price'])
    .where('product_id', 'in', productIds)
    .execute();
  const breakRows = priceListId
    ? await trx
        .selectFrom('price_list_items')
        .select(['product_id', 'unit_level', 'min_qty', 'price'])
        .where('price_list_id', '=', priceListId)
        .where('product_id', 'in', productIds)
        .execute()
    : [];
  const batchRows = await trx
    .selectFrom('batches')
    .select(['id', 'cost_per_base_unit'])
    .where(
      'id',
      'in',
      payload.lines.map((l) => l.batchId),
    )
    .execute();
  const costOf = new Map(batchRows.map((b) => [b.id, b.cost_per_base_unit]));

  const belowList = new Set<string>();
  const belowMargin = new Set<string>();
  /** Loose lines that rely on a pack's price, by product and price: their sum must be whole packs. */
  const onPackPrice = new Map<
    string,
    { packSizes: number[]; qtyBase: number; lineIds: string[] }
  >();
  for (const line of payload.lines) {
    const units = unitRows.filter((u) => u.product_id === line.productId);
    const unit = units.find((u) => u.level === line.unitLevel);
    // An unknown unit or batch is refused by the invoice guard itself.
    if (!unit) continue;
    const breaks: PriceBreak[] = breakRows
      .filter((b) => b.product_id === line.productId)
      .map((b) => ({ unitLevel: b.unit_level, minQty: b.min_qty, priceUgx: b.price }));
    const totalBase = payload.lines
      .filter((l) => l.productId === line.productId)
      .reduce((a, l) => a + l.qtyBase, 0);
    const own = lowestBreakPrice(
      breaks,
      unit,
      line.qty,
      Math.max(line.qty, Math.floor(totalBase / Math.max(1, unit.base_qty))),
    );
    if (line.unitPriceUgx < own) {
      // Below the unit's own price: only a loose line at a pack's price per unit can be the
      // desk's own price (the remainder of a split pack row).
      // Every pack's lowest price per unit on this invoice; the line relies on the dearest one at
      // or under its own price, and may be made of any pack at or under that.
      const packs: { size: number; perUnit: number }[] = [];
      if (unit.base_qty === 1) {
        for (const pack of units) {
          if (pack.base_qty <= 1 || totalBase < pack.base_qty) continue;
          const packPrice = lowestBreakPrice(
            breaks,
            pack,
            1,
            Math.floor(totalBase / pack.base_qty),
          );
          const perUnit = divRoundHalfUpUgx(ugx(packPrice), pack.base_qty) as number;
          if (perUnit <= line.unitPriceUgx) packs.push({ size: pack.base_qty, perUnit });
        }
      }
      if (packs.length === 0) {
        belowList.add(line.lineId);
      } else {
        const relied = Math.max(...packs.map((p) => p.perUnit));
        const key = `${line.productId}|${String(relied)}`;
        const group = onPackPrice.get(key) ?? {
          packSizes: packs.map((p) => p.size),
          qtyBase: 0,
          lineIds: [],
        };
        group.qtyBase += line.qtyBase;
        group.lineIds.push(line.lineId);
        onPackPrice.set(key, group);
      }
    }
    const cost = costOf.get(line.batchId);
    if (
      cost !== undefined &&
      isBelowMinimumMargin({
        unitPriceUgx: line.unitPriceUgx,
        discountUgx: line.discountUgx,
        qty: line.qty,
        costPerBaseUnitUgx: cost,
        unitBaseQty: unit.base_qty,
        marginPercent: minMarginPercent,
      })
    ) {
      belowMargin.add(line.lineId);
    }
  }
  // Loose lines at a pack's price must make whole packs at or under that price: whole strips at
  // the strip price cost what the strips would (PR #166 review 2: with a strip and a box at the
  // same price a tablet, a split strip row's tablets make whole strips, not boxes), and a pack of
  // 30 and a box of 100 make 130 (review 3).
  for (const group of onPackPrice.values()) {
    if (!isWholePacks(group.qtyBase, group.packSizes)) {
      for (const id of group.lineIds) belowList.add(id);
    }
  }
  const cuts: WholesalePriceCut[] = [];
  for (const line of payload.lines) {
    if (belowList.has(line.lineId)) cuts.push({ lineId: line.lineId, kind: 'below_list' });
    if (belowMargin.has(line.lineId)) cuts.push({ lineId: line.lineId, kind: 'below_margin' });
  }
  return cuts;
}

/**
 * Command-layer rules for the wholesale ops (PLAN §10, §16 rule 2). Runs inside the dispatch
 * transaction, throws on any violation, and returns the canonical payload to be hashed:
 *  - compliance fields are stripped unless the owner's setting asks for them (nothing is
 *    recorded for a rule that is off),
 *  - the signed-order 24 h follow-up is added when `wholesale.signedOrder = follow_up`.
 */
export async function guardWholesaleInvoice(
  trx: Trx,
  payload: LedgerOpPayloadMap['wholesale.invoice_issued'],
  ctx: WholesaleGuardContext,
): Promise<LedgerOpPayloadMap['wholesale.invoice_issued']> {
  const asOfDate = ctx.asOfDateIso ?? toKampalaIsoDate(payload.createdAt);

  // ---- arithmetic ------------------------------------------------------------------------
  const subtotal = payload.lines.reduce((acc, l) => acc + l.qty * l.unitPriceUgx, 0);
  const lineDiscounts = payload.lines.reduce((acc, l) => acc + l.discountUgx, 0);
  if (payload.discountUgx !== lineDiscounts) {
    throw new WholesaleValidationError(
      `Invoice discount ${String(payload.discountUgx)} does not match line discounts ${String(lineDiscounts)}`,
    );
  }
  const expectedTotal = subtotal - payload.discountUgx + payload.taxUgx;
  if (payload.totalUgx !== expectedTotal || expectedTotal < 0) {
    throw new WholesaleValidationError(
      `Invoice total mismatch: expected ${String(expectedTotal)}, got ${String(payload.totalUgx)}`,
    );
  }
  const paid = payload.payments.reduce((acc, p) => acc + p.amountUgx, 0);
  if (paid + payload.creditUgx !== payload.totalUgx) {
    throw new WholesaleValidationError(
      `Invoice payments (${String(paid)}) plus credit (${String(payload.creditUgx)}) must equal the total (${String(payload.totalUgx)})`,
    );
  }
  if (payload.creditUgx > 0 && !payload.customerId) {
    throw new WholesaleValidationError('Credit sales need a customer account (not Walk-in)');
  }
  if (payload.creditUgx > 0 && !payload.dueDate) {
    throw new WholesaleValidationError('Credit sales need a due date');
  }
  // Cash goes into a drawer, and a drawer belongs to the device it sits at (review R4-M3): the
  // shift must be open on THIS device, as for payments and cash refunds. Credit and mobile money
  // need no shift, but an invoice never names another till's shift (its Z-report would be wrong).
  if (ctx.deviceId !== undefined) {
    const cash = payload.payments.some((p) => p.method === 'cash');
    if (cash || payload.shiftId) {
      await requireOpenShift(
        trx,
        payload.shiftId,
        ctx.deviceId,
        cash ? 'An invoice paid in cash' : 'An invoice',
      );
    }
  }

  // ---- customer --------------------------------------------------------------------------
  const customer = payload.customerId
    ? await trx
        .selectFrom('customers')
        .selectAll()
        .where('id', '=', payload.customerId)
        .executeTakeFirst()
    : undefined;
  if (payload.customerId && !customer) {
    throw new WholesaleValidationError(`Unknown customer: ${payload.customerId}`);
  }

  const settings = await loadSettings(trx);
  // Short-dated stock (PLAN §10.4, Q07): below the effective minimum remaining shelf life a line
  // needs a business reason. This is the owner's wholesale guard, enforced here, not in the UI.
  const minShelfMonths = effectiveMinShelfLifeMonths(
    customer?.min_shelf_life_months,
    settings.wholesale.minShelfLifeMonths,
  );

  // ---- lines: every line carries batch + expiry; built-in safety blocks; no negative stock -
  const neededByBatch = new Map<string, number>();
  const lineProducts: { productId: string; regClass: string }[] = [];
  for (const line of payload.lines) {
    const batch = await trx
      .selectFrom('batches')
      .select(['id', 'product_id', 'batch_no', 'expiry_date', 'status'])
      .where('id', '=', line.batchId)
      .executeTakeFirst();
    if (!batch)
      throw new WholesaleValidationError(`Cannot sell from unknown batch: ${line.batchId}`);
    if (batch.product_id !== line.productId) {
      throw new WholesaleValidationError(
        `Batch ${batch.batch_no} does not belong to the line product`,
      );
    }
    if (batch.batch_no !== line.batchNo || batch.expiry_date !== line.expiryDate) {
      throw new WholesaleValidationError(
        `Line batch/expiry (${line.batchNo} / ${line.expiryDate}) does not match batch ${batch.batch_no} / ${batch.expiry_date}`,
      );
    }
    const unit = await trx
      .selectFrom('product_units')
      .select('base_qty')
      .where('product_id', '=', line.productId)
      .where('level', '=', line.unitLevel)
      .executeTakeFirst();
    if (!unit || unit.base_qty * line.qty !== line.qtyBase) {
      throw new WholesaleValidationError(
        `Line quantity ${String(line.qty)} ${line.unitLevel} does not match ${String(line.qtyBase)} base units`,
      );
    }
    if (line.discountUgx > line.qty * line.unitPriceUgx) {
      throw new WholesaleValidationError('Line discount exceeds the line value');
    }

    const sellable = checkBatchSellable(
      { status: batch.status as BatchStatus, expiryDate: batch.expiry_date, qtyBase: baseQty(1) },
      asOfDate,
    );
    if (!sellable.sellable && sellable.reason !== 'empty') {
      throw new SafetyBlockError(
        sellable.reason,
        batch.id,
        `Blocked sale of batch ${batch.batch_no}: batch is ${sellable.reason}`,
      );
    }
    if (
      !meetsMinShelfLife(batch.expiry_date, asOfDate, minShelfMonths) &&
      !line.shelfLifeOverrideReason?.trim()
    ) {
      throw new WholesaleValidationError(
        `Batch ${batch.batch_no} expires ${batch.expiry_date}, inside the ${String(minShelfMonths)}-month minimum shelf life: a reason is required to sell it`,
      );
    }
    neededByBatch.set(line.batchId, (neededByBatch.get(line.batchId) ?? 0) + line.qtyBase);

    const product = await trx
      .selectFrom('products')
      .select('reg_class')
      .where('id', '=', line.productId)
      .executeTakeFirst();
    lineProducts.push({
      productId: line.productId,
      regClass: product?.reg_class ?? 'Unclassified',
    });
  }
  for (const [batchId, needed] of neededByBatch) {
    const level = await trx
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', batchId)
      .executeTakeFirst();
    if ((level?.qty_base ?? 0) < needed) {
      throw new WholesaleValidationError(
        `Insufficient stock in batch ${batchId}: need ${String(needed)}, have ${String(level?.qty_base ?? 0)} (wholesale lines must carry a real batch)`,
      );
    }
  }

  // ---- owner-controlled compliance (all default off) --------------------------------------
  const evaluation = evaluateWholesaleCompliance({
    settings,
    customer: customer
      ? { licenceNo: customer.licence_no, licenceExpiry: customer.licence_expiry }
      : null,
    lines: lineProducts,
    asOfDateIso: asOfDate,
  });
  if (evaluation.blocks.length > 0) {
    throw new ComplianceBlockError(
      evaluation.blocks,
      `Blocked by owner setting: ${evaluation.blocks.map((b) => `${b.message} (${b.cite})`).join('; ')}`,
    );
  }

  const canonical: LedgerOpPayloadMap['wholesale.invoice_issued'] = { ...payload };
  delete canonical.signedOrder;
  delete canonical.signedOrderFollowUp;
  delete canonical.complianceOverrides;

  if (evaluation.signedOrder.applies) {
    if (payload.signedOrder) {
      canonical.signedOrder = payload.signedOrder;
    } else if (evaluation.signedOrder.required) {
      throw new ComplianceBlockError(
        [],
        'A signed order is required for Class A/B/C-II items (wholesale.signedOrder = require)',
      );
    } else if (evaluation.signedOrder.followUp) {
      canonical.signedOrderFollowUp = {
        signedOrderId: `so-${payload.documentId}`,
        dueBy: signedOrderDueBy(payload.createdAt),
      };
    }
  }
  // Override logging exists ONLY if the owner turned compliance.logOverrides on.
  if (settings.compliance.logOverrides && payload.complianceOverrides?.length) {
    canonical.complianceOverrides = payload.complianceOverrides;
  }

  // ---- credit limit -----------------------------------------------------------------------
  if (payload.creditUgx > 0 && customer) {
    const outstanding = await customerBalanceUgx(trx, customer.id);
    const credit = evaluateCreditLimit({
      mode: settings.wholesale.creditLimitMode,
      limitUgx: customer.credit_limit,
      outstandingUgx: outstanding,
      newCreditUgx: payload.creditUgx,
    });
    const limit = credit.limitUgx ?? 0;
    if (credit.outcome === 'block') {
      throw new CreditLimitError(
        'block',
        limit,
        credit.projectedUgx,
        `Credit limit exceeded: ${String(credit.projectedUgx)} > ${String(limit)} UGX`,
      );
    }
    if (credit.outcome === 'pin' && !ctx.creditOverrideApproved) {
      throw new CreditLimitError(
        'pin',
        limit,
        credit.projectedUgx,
        `Credit limit exceeded: ${String(credit.projectedUgx)} > ${String(limit)} UGX. Manager PIN approval required`,
      );
    }
  }

  return canonical;
}

export async function guardWholesalePayment(
  trx: Trx,
  payload: LedgerOpPayloadMap['wholesale.payment_received'],
): Promise<void> {
  const customer = await trx
    .selectFrom('customers')
    .select('id')
    .where('id', '=', payload.customerId)
    .executeTakeFirst();
  if (!customer) throw new WholesaleValidationError(`Unknown customer: ${payload.customerId}`);

  const allocated = payload.allocations.reduce((acc, a) => acc + a.amountUgx, 0);
  if (allocated > payload.amountUgx) {
    throw new WholesaleValidationError('Payment allocations exceed the amount received');
  }
  const seen = new Set<string>();
  for (const alloc of payload.allocations) {
    if (seen.has(alloc.documentId)) {
      throw new WholesaleValidationError(`Duplicate allocation for ${alloc.documentId}`);
    }
    seen.add(alloc.documentId);
    const doc = await trx
      .selectFrom('sales_documents')
      .selectAll()
      .where('id', '=', alloc.documentId)
      .where('kind', '=', 'invoice')
      .executeTakeFirst();
    if (!doc || doc.customer_id !== payload.customerId) {
      throw new WholesaleValidationError(
        `Document ${alloc.documentId} is not an invoice of this customer`,
      );
    }
    const outstanding = doc.total_ugx - doc.paid_ugx - doc.credited_ugx;
    if (alloc.amountUgx > outstanding) {
      throw new WholesaleValidationError(
        `Allocation ${String(alloc.amountUgx)} exceeds outstanding ${String(outstanding)} on ${doc.number}`,
      );
    }
  }
}

/**
 * A return is only accepted for lines/batches actually sold on that invoice to that customer,
 * within the quantity not yet returned, with a reason. Goods land in quarantine (projection).
 */
export async function guardWholesaleReturn(
  trx: Trx,
  payload: LedgerOpPayloadMap['wholesale.return_posted'],
  deviceId: string,
  settings: AppSettings,
): Promise<LedgerOpPayloadMap['wholesale.return_posted']> {
  const doc = await trx
    .selectFrom('sales_documents')
    .selectAll()
    .where('id', '=', payload.originalDocumentId)
    .where('kind', '=', 'invoice')
    .executeTakeFirst();
  if (!doc) {
    throw new WholesaleValidationError(`Unknown invoice: ${payload.originalDocumentId}`);
  }
  if ((doc.customer_id ?? null) !== (payload.customerId ?? null)) {
    throw new WholesaleValidationError('Return customer does not match the invoice customer');
  }

  const returnable = new Map(
    (await listReturnableLines(trx, payload.originalDocumentId)).map((l) => [l.lineId, l]),
  );
  const requestedByLine = new Map<string, number>();
  let totalCredit = 0;
  for (const line of payload.lines) {
    const orig = returnable.get(line.originalLineId);
    if (!orig) {
      throw new WholesaleValidationError(
        `Line ${line.originalLineId} was not sold on invoice ${doc.number}`,
      );
    }
    if (orig.unitBaseQty * line.qty !== line.qtyBase || line.unitLevel !== orig.unitLevel) {
      throw new WholesaleValidationError(
        'Return quantity must be in the unit the line was sold in',
      );
    }
    const requested = (requestedByLine.get(line.originalLineId) ?? 0) + line.qtyBase;
    requestedByLine.set(line.originalLineId, requested);
    if (requested > orig.returnableQtyBase) {
      throw new WholesaleValidationError(
        `Cannot return ${String(requested)} base units of ${orig.batchNo}: only ${String(orig.returnableQtyBase)} returnable`,
      );
    }
    const expectedCredit = returnLineCreditUgx({
      lineNetUgx: orig.lineNetUgx,
      soldQtyBase: orig.soldQtyBase,
      alreadyReturnedBase: orig.returnedQtyBase + (requested - line.qtyBase),
      returnQtyBase: line.qtyBase,
    });
    if (line.creditUgx !== expectedCredit) {
      throw new WholesaleValidationError(
        `Return credit mismatch for ${orig.batchNo}: expected ${String(expectedCredit)}, got ${String(line.creditUgx)}`,
      );
    }
    totalCredit += line.creditUgx;
    const exists = await trx
      .selectFrom('batches')
      .select('id')
      .where('id', '=', line.quarantineBatchId)
      .executeTakeFirst();
    if (exists) {
      throw new WholesaleValidationError(
        `Quarantine batch ${line.quarantineBatchId} already exists`,
      );
    }
  }
  // Q23: the part of the credit that reduces the invoice is fixed here; what is left over is the
  // "excess". By default it is PAID BACK (cash from the till, or the original non-cash method).
  // Keeping it as account credit is a choice per return, and the owner can make it the default
  // (`wholesale.returnExcess`). A walk-in has no account to hold credit, so it is always paid back.
  const outstanding = doc.total_ugx - doc.paid_ugx - doc.credited_ugx;
  const applied = Math.max(0, Math.min(totalCredit, outstanding));
  const excess = totalCredit - applied;
  const handling =
    payload.excessHandling ?? (payload.customerId ? settings.wholesale.returnExcess : 'pay_back');
  if (!payload.customerId && handling === 'account_credit') {
    throw new WholesaleValidationError(
      'A walk-in return must be paid back: there is no customer account to hold credit',
    );
  }
  const cashBack = payload.cashRefundUgx;
  if (handling === 'pay_back' && cashBack !== excess) {
    throw new WholesaleValidationError(
      excess === 0
        ? 'Nothing to pay back: the invoice still owes this much, so the credit reduces it'
        : `Pay the customer back UGX ${String(excess)} (the part of the return the invoice no longer owes), or choose to keep it as account credit`,
    );
  }
  if (handling === 'account_credit' && cashBack !== 0) {
    throw new WholesaleValidationError(
      'Keeping the excess as account credit means nothing is paid back now',
    );
  }
  // Cash leaving the till must be on a shift's Z-report: it has to be paid from a shift that is
  // open on THIS device (a drawer belongs to the device it sits at).
  if (cashBack > 0 && (payload.refundMethod ?? 'cash') === 'cash') {
    if (!payload.shiftId) {
      throw new WholesaleValidationError(
        'A cash refund must be paid from an open shift: open a shift on the retail POS first',
      );
    }
    const shift = await trx
      .selectFrom('shifts')
      .select(['status', 'device_id'])
      .where('id', '=', payload.shiftId)
      .executeTakeFirst();
    if (!shift) throw new WholesaleValidationError(`Unknown shift: ${payload.shiftId}`);
    if (shift.status !== 'open' || shift.device_id !== deviceId) {
      throw new WholesaleValidationError(
        'A cash refund must be paid from a shift that is open on this device',
      );
    }
  }

  // The decision and the credit that reduces the invoice are carried in the payload, so the result
  // never depends on the order in which payments and credit notes sync (ADR-006 §6).
  return {
    ...payload,
    excessHandling: handling,
    refundMethod: payload.refundMethod ?? 'cash',
    appliedToInvoiceUgx: applied,
  };
}

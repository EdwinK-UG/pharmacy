import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
import {
  checkBatchSellable,
  SafetyBlockError,
  toKampalaIsoDate,
  type BatchStatus,
} from './fefo.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { effectiveMinShelfLifeMonths, meetsMinShelfLife } from './pricing.js';
import { baseQty } from './units.js';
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

import type { LedgerDatabase } from '@dawa/db';
import {
  evaluateBuyerLicenceChecks,
  evaluateSignedOrder,
  SIGNED_ORDER_FOLLOW_UP_HOURS,
  type BuyerAccountInput,
  type RuleFinding,
  type RuleLineInput,
  type SignedOrderEvaluation,
} from '@dawa/rules';
import { sql, type Kysely, type Transaction } from 'kysely';
import { divRoundHalfUpUgx, ugx } from './money.js';
import type { AppSettings, CreditLimitMode } from './settings.js';

type DbOrTrx = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/** Thrown when an owner-enabled `require` rule blocks a wholesale document. */
export class ComplianceBlockError extends Error {
  constructor(
    public readonly findings: readonly RuleFinding[],
    message: string,
  ) {
    super(message);
    this.name = 'ComplianceBlockError';
  }
}

/** Thrown when a credit sale exceeds the customer's limit and the owner's mode forbids it. */
export class CreditLimitError extends Error {
  constructor(
    public readonly mode: CreditLimitMode,
    public readonly limitUgx: number,
    public readonly projectedUgx: number,
    message: string,
  ) {
    super(message);
    this.name = 'CreditLimitError';
  }
}

export class WholesaleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WholesaleValidationError';
  }
}

// ---------------------------------------------------------------------------------------------
// Receivables
// ---------------------------------------------------------------------------------------------

/** Outstanding receivable (debits − credits) for a customer, in integer UGX. May be negative. */
export async function customerBalanceUgx(db: DbOrTrx, customerId: string): Promise<number> {
  const row = await db
    .selectFrom('customer_ledger')
    .select([
      sql<number>`COALESCE(SUM(debit), 0)`.as('debit'),
      sql<number>`COALESCE(SUM(credit), 0)`.as('credit'),
    ])
    .where('customer_id', '=', customerId)
    .executeTakeFirst();
  return Number(row?.debit ?? 0) - Number(row?.credit ?? 0);
}

export interface CreditLimitEvaluation {
  /** `ok` when no limit applies or it is respected. */
  outcome: 'ok' | 'block' | 'warn' | 'pin';
  limitUgx: number | null;
  projectedUgx: number;
}

/**
 * Credit-limit mode (PLAN §10.4): `block`, `warn` or manager-`pin` override. A customer with no
 * configured limit (NULL) is never checked. The check runs only for the on-account part.
 */
export function evaluateCreditLimit(params: {
  mode: CreditLimitMode;
  limitUgx: number | null;
  outstandingUgx: number;
  newCreditUgx: number;
}): CreditLimitEvaluation {
  const projectedUgx = params.outstandingUgx + params.newCreditUgx;
  if (params.newCreditUgx <= 0 || params.limitUgx === null || projectedUgx <= params.limitUgx) {
    return { outcome: 'ok', limitUgx: params.limitUgx, projectedUgx };
  }
  return { outcome: params.mode, limitUgx: params.limitUgx, projectedUgx };
}

export interface OpenInvoiceForAllocation {
  documentId: string;
  outstandingUgx: number;
  createdAt: string;
}

/** Oldest-first allocation of a payment across open invoices. Remainder stays as credit. */
export function allocatePaymentOldestFirst(
  invoices: readonly OpenInvoiceForAllocation[],
  amountUgx: number,
): { allocations: { documentId: string; amountUgx: number }[]; unallocatedUgx: number } {
  let remaining = amountUgx;
  const allocations: { documentId: string; amountUgx: number }[] = [];
  const sorted = [...invoices].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.documentId.localeCompare(b.documentId),
  );
  for (const inv of sorted) {
    if (remaining <= 0) break;
    if (inv.outstandingUgx <= 0) continue;
    const take = Math.min(remaining, inv.outstandingUgx);
    allocations.push({ documentId: inv.documentId, amountUgx: take });
    remaining -= take;
  }
  return { allocations, unallocatedUgx: remaining };
}

export interface OpenInvoiceRow {
  documentId: string;
  number: string;
  customerId: string | null;
  totalUgx: number;
  paidUgx: number;
  creditedUgx: number;
  outstandingUgx: number;
  dueDate: string | null;
  createdAt: string;
  overdue: boolean;
}

export async function listOpenInvoices(
  db: DbOrTrx,
  customerId: string,
  asOfDateIso: string,
): Promise<OpenInvoiceRow[]> {
  const rows = await db
    .selectFrom('sales_documents')
    .selectAll()
    .where('kind', '=', 'invoice')
    .where('customer_id', '=', customerId)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows
    .map((r) => {
      const outstandingUgx = r.total_ugx - r.paid_ugx - r.credited_ugx;
      return {
        documentId: r.id,
        number: r.number,
        customerId: r.customer_id,
        totalUgx: r.total_ugx,
        paidUgx: r.paid_ugx,
        creditedUgx: r.credited_ugx,
        outstandingUgx,
        dueDate: r.due_date,
        createdAt: r.created_at,
        overdue: outstandingUgx > 0 && r.due_date !== null && r.due_date < asOfDateIso,
      };
    })
    .filter((r) => r.outstandingUgx > 0);
}

export interface RecentInvoiceRow {
  documentId: string;
  number: string;
  customerName: string;
  totalUgx: number;
  /** total - paid - credited: what is still owed on it (0 when settled). */
  outstandingUgx: number;
  createdAt: string;
}

/** How many invoices the desk lists to reopen, newest first. */
export const RECENT_INVOICES_LIMIT = 20;

/**
 * The newest invoices on this ledger, any customer (walk-in cash sales too) and any payment state,
 * so a desk can reopen one to print it again after the moment of issue has passed.
 */
export async function listRecentInvoices(
  db: DbOrTrx,
  limit: number = RECENT_INVOICES_LIMIT,
): Promise<RecentInvoiceRow[]> {
  const rows = await db
    .selectFrom('sales_documents')
    .select([
      'id',
      'number',
      'customer_name',
      'total_ugx',
      'paid_ugx',
      'credited_ugx',
      'created_at',
    ])
    .where('kind', '=', 'invoice')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
  return rows.map((r) => ({
    documentId: r.id,
    number: r.number,
    customerName: r.customer_name,
    totalUgx: r.total_ugx,
    outstandingUgx: Math.max(0, r.total_ugx - r.paid_ugx - r.credited_ugx),
    createdAt: r.created_at,
  }));
}

// ---------------------------------------------------------------------------------------------
// Compliance (owner opt-in; all off by default)
// ---------------------------------------------------------------------------------------------

export interface WholesaleComplianceEvaluation {
  blocks: RuleFinding[];
  warnings: RuleFinding[];
  signedOrder: SignedOrderEvaluation;
}

/**
 * Runs the `UG-wholesale-cap206-v1` rule pack against a wholesale document using the owner's
 * settings. With every setting at its default (`off`) the result is always empty.
 */
export function evaluateWholesaleCompliance(params: {
  settings: AppSettings;
  customer: BuyerAccountInput | null;
  lines: readonly RuleLineInput[];
  asOfDateIso: string;
}): WholesaleComplianceEvaluation {
  const buyer = evaluateBuyerLicenceChecks({
    settings: params.settings.wholesale.buyerLicenceCheck,
    lines: params.lines,
    buyer: params.customer,
    asOfDateIso: params.asOfDateIso,
  });
  const signedOrder = evaluateSignedOrder({
    mode: params.settings.wholesale.signedOrder,
    lines: params.lines,
  });
  return { blocks: buyer.blocks, warnings: buyer.warnings, signedOrder };
}

/** `createdAt + 24 h` (s.24(3) emergency follow-up window) as an ISO timestamp. */
export function signedOrderDueBy(createdAtIso: string): string {
  const ms = new Date(createdAtIso).getTime();
  if (Number.isNaN(ms)) throw new Error(`Invalid createdAt: ${createdAtIso}`);
  return new Date(ms + SIGNED_ORDER_FOLLOW_UP_HOURS * 3_600_000).toISOString();
}

// ---------------------------------------------------------------------------------------------
// Returns (customer credit notes → quarantine)
// ---------------------------------------------------------------------------------------------

export interface ReturnableLine {
  lineId: string;
  productId: string;
  batchId: string;
  batchNo: string;
  expiryDate: string;
  unitLevel: string;
  unitBaseQty: number;
  unitPriceUgx: number;
  soldQty: number;
  soldQtyBase: number;
  returnedQtyBase: number;
  /** Remaining base units that may still be returned. */
  returnableQtyBase: number;
  /** Line value net of the line discount. */
  lineNetUgx: number;
}

/**
 * Lines of an invoice with the quantity already returned by earlier credit notes. A return is
 * checked against exactly the batches and quantities sold to that customer (PLAN §10.4).
 */
export async function listReturnableLines(
  db: DbOrTrx,
  documentId: string,
): Promise<ReturnableLine[]> {
  const doc = await db
    .selectFrom('sales_documents')
    .selectAll()
    .where('id', '=', documentId)
    .where('kind', '=', 'invoice')
    .executeTakeFirst();
  if (!doc?.sale_id) return [];

  const lines = await db
    .selectFrom('sale_lines')
    .innerJoin('batches', 'batches.id', 'sale_lines.batch_id')
    .select([
      'sale_lines.id as id',
      'sale_lines.product_id as product_id',
      'sale_lines.batch_id as batch_id',
      'sale_lines.unit_level as unit_level',
      'sale_lines.qty as qty',
      'sale_lines.qty_base as qty_base',
      'sale_lines.unit_price as unit_price',
      'sale_lines.discount as discount',
      'batches.batch_no as batch_no',
      'batches.expiry_date as expiry_date',
    ])
    .where('sale_lines.sale_id', '=', doc.sale_id)
    .orderBy('sale_lines.id', 'asc')
    .execute();

  const returned = await db
    .selectFrom('credit_note_lines')
    .select(['original_line_id', sql<number>`COALESCE(SUM(qty_base), 0)`.as('total')])
    .where('original_line_id', 'in', lines.length > 0 ? lines.map((l) => l.id) : [''])
    .groupBy('original_line_id')
    .execute();
  const returnedMap = new Map(returned.map((r) => [r.original_line_id, Number(r.total)]));

  return lines.map((l) => {
    const returnedQtyBase = returnedMap.get(l.id) ?? 0;
    return {
      lineId: l.id,
      productId: l.product_id,
      batchId: l.batch_id ?? '',
      batchNo: l.batch_no,
      expiryDate: l.expiry_date,
      unitLevel: l.unit_level,
      unitBaseQty: l.qty > 0 ? Math.round(l.qty_base / l.qty) : l.qty_base,
      unitPriceUgx: l.unit_price,
      soldQty: l.qty,
      soldQtyBase: l.qty_base,
      returnedQtyBase,
      returnableQtyBase: Math.max(0, l.qty_base - returnedQtyBase),
      lineNetUgx: l.qty * l.unit_price - l.discount,
    };
  });
}

/**
 * Credit value for returning `returnQtyBase` of a line that has already had `alreadyReturnedBase`
 * returned. Proportional on the net line value with cumulative half-up rounding, so the credits
 * of all partial returns never exceed what the customer was invoiced.
 */
export function returnLineCreditUgx(params: {
  lineNetUgx: number;
  soldQtyBase: number;
  alreadyReturnedBase: number;
  returnQtyBase: number;
}): number {
  const { lineNetUgx, soldQtyBase, alreadyReturnedBase, returnQtyBase } = params;
  if (soldQtyBase <= 0) return 0;
  const cumulative = (qty: number) =>
    divRoundHalfUpUgx(ugx(lineNetUgx * qty), soldQtyBase) as number;
  return cumulative(alreadyReturnedBase + returnQtyBase) - cumulative(alreadyReturnedBase);
}

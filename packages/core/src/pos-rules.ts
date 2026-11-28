import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import {
  roundUgx,
  subUgx,
  sumUgx,
  ugx,
  ZERO_UGX,
  type Ugx,
  type UgxRoundingStep,
} from './money.js';

export type NegativeStockMode = 'block' | 'warn' | 'pin_override';

export interface PosSettings {
  /** Default: 'pin_override' (QUESTIONS.md Q06 & REVIEW_GUIDE §2). */
  allowNegativeStock: NegativeStockMode;
  /** Default: 0 (no rounding); selectable 50, 100, or 500 UGX (PLAN §4.3). */
  cashRoundingStep: UgxRoundingStep;
}

export const DEFAULT_POS_SETTINGS: PosSettings = {
  allowNegativeStock: 'pin_override',
  cashRoundingStep: 0,
};

/** Standard Ugandan Shilling banknote denominations for 1-click tender buttons (PLAN §4.3). */
export const UGX_NOTE_DENOMINATIONS: readonly Ugx[] = [
  ugx(1000),
  ugx(2000),
  ugx(5000),
  ugx(10000),
  ugx(20000),
  ugx(50000),
] as const;

export interface TenderPaymentLine {
  method: 'cash' | 'momo_mtn' | 'momo_airtel' | 'card' | 'credit' | 'insurance';
  amountUgx: Ugx;
  ref?: string | null;
}

export interface TenderSummary {
  subtotalUgx: Ugx;
  discountUgx: Ugx;
  netBeforeRoundingUgx: Ugx;
  roundingDeltaUgx: Ugx;
  payableTotalUgx: Ugx;
  totalTenderedUgx: Ugx;
  changeDueUgx: Ugx;
  shortfallUgx: Ugx;
  isSettled: boolean;
}

/**
 * Computes exact integer UGX tender totals, rounding delta, change due, or remaining shortfall.
 * Cash rounding is applied when any cash payment is present or as the default cash total.
 */
export function calculateTenderSummary(
  subtotalUgx: Ugx,
  discountUgx: Ugx,
  payments: readonly TenderPaymentLine[],
  roundingStep: UgxRoundingStep = 0,
): TenderSummary {
  const netRaw = Math.max(0, (subtotalUgx as number) - (discountUgx as number));
  const netBeforeRoundingUgx = ugx(netRaw);
  const { rounded: payableTotalUgx, roundingDelta: roundingDeltaUgx } = roundUgx(
    netBeforeRoundingUgx,
    roundingStep,
  );
  const totalTenderedUgx = sumUgx(payments.map((p) => p.amountUgx));
  const diff = (totalTenderedUgx as number) - (payableTotalUgx as number);
  const changeDueUgx = diff > 0 ? ugx(diff) : ZERO_UGX;
  const shortfallUgx = diff < 0 ? ugx(-diff) : ZERO_UGX;

  return {
    subtotalUgx,
    discountUgx,
    netBeforeRoundingUgx,
    roundingDeltaUgx,
    payableTotalUgx,
    totalTenderedUgx,
    changeDueUgx,
    shortfallUgx,
    isSettled: diff >= 0,
  };
}

/**
 * Parses counter search input supporting quantity prefixes such as "3*amox" or "5*pcm" (PLAN §4.3).
 */
export function parseQtyPrefixedSearch(input: string): { qty: number; query: string } {
  const m = /^\s*(\d+)\s*\*\s*(.+)$/.exec(input);
  if (!m?.[1] || !m[2]) {
    return { qty: 1, query: input.trim() };
  }
  const qty = Number(m[1]);
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    return { qty: 1, query: input.trim() };
  }
  return { qty, query: m[2].trim() };
}

export interface ShiftZReport {
  shiftId: string;
  userId: string;
  deviceId: string;
  status: string;
  openedAt: string;
  closedAt: string | null;
  openingFloatUgx: Ugx;
  completedSalesCount: number;
  voidedSalesCount: number;
  refundedSalesCount: number;
  grossSalesUgx: Ugx;
  discountsUgx: Ugx;
  netSalesUgx: Ugx;
  paymentsByMethod: Record<string, Ugx>;
  /** Cash handed back for wholesale returns during this shift (already netted from expected). */
  cashRefundsUgx: Ugx;
  expectedCashUgx: Ugx;
  countedCashUgx: Ugx | null;
  cashVarianceUgx: Ugx | null;
}

/**
 * Computes a shift Z-report strictly from SQLite ledger projections (integer UGX).
 */
export async function computeShiftZReport(
  db: Kysely<LedgerDatabase>,
  shiftId: string,
): Promise<ShiftZReport> {
  const shift = await db
    .selectFrom('shifts')
    .selectAll()
    .where('id', '=', shiftId)
    .executeTakeFirst();

  if (!shift) {
    throw new Error(`Shift not found: ${shiftId}`);
  }

  const sales = await db.selectFrom('sales').selectAll().where('shift_id', '=', shiftId).execute();

  const completedSales = sales.filter((s) => s.status === 'completed');
  const voidedSalesCount = sales.filter((s) => s.status === 'voided').length;
  const refundedSalesCount = sales.filter((s) => s.status === 'refunded').length;

  const grossSalesUgx = sumUgx(completedSales.map((s) => ugx(s.subtotal)));
  const discountsUgx = sumUgx(completedSales.map((s) => ugx(s.discount)));
  const netSalesUgx = sumUgx(completedSales.map((s) => ugx(s.total)));

  const completedIds = completedSales.map((s) => s.id);
  const paymentsByMethod: Record<string, Ugx> = {
    cash: ZERO_UGX,
    momo_mtn: ZERO_UGX,
    momo_airtel: ZERO_UGX,
    card: ZERO_UGX,
    credit: ZERO_UGX,
    insurance: ZERO_UGX,
  };

  if (completedIds.length > 0) {
    const payments = await db
      .selectFrom('payments')
      .selectAll()
      .where('sale_id', 'in', completedIds)
      .execute();

    const paymentsBySale = new Map<string, typeof payments>();
    for (const p of payments) {
      let arr = paymentsBySale.get(p.sale_id);
      if (!arr) {
        arr = [];
        paymentsBySale.set(p.sale_id, arr);
      }
      arr.push(p);
    }

    for (const sale of completedSales) {
      const salePays = paymentsBySale.get(sale.id) ?? [];
      const totalTendered = salePays.reduce((acc, p) => acc + p.amount, 0);
      const changeGiven = Math.max(0, totalTendered - sale.total);
      let remainingChange = changeGiven;

      for (const p of salePays) {
        let netAmount = p.amount;
        if (p.method === 'cash' && remainingChange > 0) {
          const deducted = Math.min(netAmount, remainingChange);
          netAmount -= deducted;
          remainingChange -= deducted;
        }
        const prev = paymentsByMethod[p.method] ?? ZERO_UGX;
        paymentsByMethod[p.method] = ugx((prev as number) + netAmount);
      }
    }
  }

  const openingFloatUgx = ugx(shift.opening_float);
  const cashCollected = paymentsByMethod.cash ?? ZERO_UGX;
  // Cash handed back at the till for wholesale returns left the drawer during this shift.
  const refundRow = await db
    .selectFrom('wholesale_cash_refunds')
    .select(sql<number>`COALESCE(SUM(amount_ugx), 0)`.as('total'))
    .where('shift_id', '=', shiftId)
    .executeTakeFirst();
  const cashRefundsUgx = ugx(Number(refundRow?.total ?? 0));
  const expectedCashUgx = ugx(
    (openingFloatUgx as number) + (cashCollected as number) - (cashRefundsUgx as number),
  );
  const countedCashUgx = shift.counted_cash !== null ? ugx(shift.counted_cash) : null;
  const cashVarianceUgx = countedCashUgx !== null ? subUgx(countedCashUgx, expectedCashUgx) : null;

  return {
    shiftId: shift.id,
    userId: shift.user_id,
    deviceId: shift.device_id,
    status: shift.status,
    openedAt: shift.opened_at,
    closedAt: shift.closed_at,
    openingFloatUgx,
    completedSalesCount: completedSales.length,
    voidedSalesCount,
    refundedSalesCount,
    grossSalesUgx,
    discountsUgx,
    netSalesUgx,
    paymentsByMethod,
    cashRefundsUgx,
    expectedCashUgx,
    countedCashUgx,
    cashVarianceUgx,
  };
}

/**
 * Generates a monotonic per-device document number in the format
 * `<DOC_TYPE>-<DEVICE_PREFIX>-<SEQ_6>` per PLAN §3.4 / QUESTIONS.md Q08.
 */
export async function nextDocumentNumber(
  db: Kysely<LedgerDatabase>,
  docType: 'RCP' | 'INV' | 'DN' | 'CN' | 'GRN',
  deviceId: string,
): Promise<string> {
  const prefix = deviceId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-4)
    .toUpperCase()
    .padStart(4, 'X');
  const seriesPrefix = `${docType}-${prefix}-`;

  const numbers: string[] = await listExistingDocumentNumbers(db, docType, deviceId, seriesPrefix);

  let maxSeq = 0;
  for (const num of numbers) {
    const suffix = num.slice(seriesPrefix.length);
    const n = Number.parseInt(suffix, 10);
    if (Number.isSafeInteger(n) && n > maxSeq) {
      maxSeq = n;
    }
  }
  return `${seriesPrefix}${String(maxSeq + 1).padStart(6, '0')}`;
}

async function listExistingDocumentNumbers(
  db: Kysely<LedgerDatabase>,
  docType: 'RCP' | 'INV' | 'DN' | 'CN' | 'GRN',
  deviceId: string,
  seriesPrefix: string,
): Promise<string[]> {
  switch (docType) {
    case 'GRN':
      return (
        await db
          .selectFrom('grns')
          .select('grn_no')
          .where('grn_no', 'like', `${seriesPrefix}%`)
          .execute()
      ).map((r) => r.grn_no);
    case 'DN':
      return (
        await db
          .selectFrom('sales_documents')
          .select('delivery_note_no')
          .where('device_id', '=', deviceId)
          .where('delivery_note_no', 'like', `${seriesPrefix}%`)
          .execute()
      ).flatMap((r) => (r.delivery_note_no ? [r.delivery_note_no] : []));
    case 'CN':
      return (
        await db
          .selectFrom('sales_documents')
          .select('number')
          .where('kind', '=', 'credit_note')
          .where('device_id', '=', deviceId)
          .where('number', 'like', `${seriesPrefix}%`)
          .execute()
      ).map((r) => r.number);
    default:
      return (
        await db
          .selectFrom('sales')
          .select('number')
          .where('device_id', '=', deviceId)
          .where('number', 'like', `${seriesPrefix}%`)
          .execute()
      ).map((r) => r.number);
  }
}

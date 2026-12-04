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

/**
 * A document number the command layer allocates inside the dispatch transaction (wholesale returns
 * today). Pass it as `number` instead of reading the next number first, so a double submit cannot
 * produce two documents with the same number.
 */
export const AUTO_DOCUMENT_NUMBER = 'AUTO';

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
  /**
   * Cash that left the drawer during this shift for wholesale returns and for retail voids and
   * refunds of sales made in an EARLIER shift (already netted from expected).
   */
  cashRefundsUgx: Ugx;
  /** Cash taken on wholesale receivables during this shift (already added to expected). */
  wholesaleCashReceivedUgx: Ugx;
  /** Voids and refunds done in this shift for sales of an earlier shift (cash is in `cashRefundsUgx`). */
  earlierShiftReversalsCount: number;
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

  // A sale voided or refunded in ANOTHER shift stays in its own shift's figures, so a closed
  // Z-report never changes afterwards; the cash goes out in the shift where it happened (below).
  const reversedElsewhere = new Set(
    (
      await sql<{ sale_id: string }>`
        SELECT e.sale_id AS sale_id FROM shift_cash_events e
        JOIN sales s ON s.id = e.sale_id
        WHERE s.shift_id = ${shiftId} AND e.shift_id <> ${shiftId}
          AND e.kind IN ('sale_void', 'sale_refund')`.execute(db)
    ).rows.map((r) => r.sale_id),
  );
  const completedSales = sales.filter(
    (s) => s.status === 'completed' || reversedElsewhere.has(s.id),
  );
  const voidedSalesCount = sales.filter(
    (s) => s.status === 'voided' && !reversedElsewhere.has(s.id),
  ).length;
  const refundedSalesCount = sales.filter(
    (s) => s.status === 'refunded' && !reversedElsewhere.has(s.id),
  ).length;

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
  const earlier = await sql<{ n: number; total: number }>`
    SELECT COUNT(*) AS n, COALESCE(SUM(e.amount_ugx), 0) AS total FROM shift_cash_events e
    LEFT JOIN sales s ON s.id = e.sale_id
    WHERE e.shift_id = ${shiftId} AND e.kind IN ('sale_void', 'sale_refund')
      AND (s.shift_id IS NULL OR s.shift_id <> ${shiftId})`.execute(db);
  const cashRefundsUgx = ugx(Number(refundRow?.total ?? 0) + Number(earlier.rows[0]?.total ?? 0));
  const wholesaleIn = await sql<{ total: number }>`
    SELECT COALESCE(SUM(amount_ugx), 0) AS total FROM shift_cash_events
    WHERE shift_id = ${shiftId} AND kind = 'wholesale_payment'`.execute(db);
  const wholesaleCashReceivedUgx = ugx(Number(wholesaleIn.rows[0]?.total ?? 0));
  const expectedCashUgx = ugx(
    (openingFloatUgx as number) +
      (cashCollected as number) +
      (wholesaleCashReceivedUgx as number) -
      (cashRefundsUgx as number),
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
    wholesaleCashReceivedUgx,
    earlierShiftReversalsCount: Number(earlier.rows[0]?.n ?? 0),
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
  const prefix = await documentPrefix(db, deviceId);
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

const shortPrefix = (deviceId: string, len: number): string =>
  deviceId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-len)
    .toUpperCase()
    .padStart(len, 'X');

/**
 * This device's part of a document number: the last 4 letters and digits of its id. Devices of one
 * pharmacy sync (ADR-024), so two of them could share those 4 characters and print the same
 * receipt number. When this ledger shows another device with the same 4, this device uses the
 * last 8 instead (its whole random part), so the series stay apart from then on.
 */
export async function documentPrefix(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
): Promise<string> {
  const short = shortPrefix(deviceId, 4);
  // One index seek per device on (device_id, seq), not a scan of every op: this runs per receipt.
  let after = '';
  for (;;) {
    const next = await db
      .selectFrom('ops')
      .select('device_id')
      .where('device_id', '>', after)
      .orderBy('device_id', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!next) return short;
    if (next.device_id !== deviceId && shortPrefix(next.device_id, 4) === short) {
      return shortPrefix(deviceId, 8);
    }
    after = next.device_id;
  }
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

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

type DocumentType = 'RCP' | 'INV' | 'DN' | 'CN' | 'GRN';

/**
 * Generates a monotonic per-device document number in the format
 * `<DOC_TYPE>-<DEVICE_PREFIX>-<SEQ_6>` per PLAN §3.4 / QUESTIONS.md Q08: one more than the
 * largest SEQ in this till's series. SEQ is zero-padded to six digits and simply grows past
 * 999,999 (`RCP-A1B2-1000000`).
 *
 * Receipts and invoices: one sale per number (migration 17). The count still starts from this
 * till's own highest number, so another device's sales cannot move it, and a number another sale
 * already holds (a synced sale from a device that used this till's series) is skipped.
 */
export async function nextDocumentNumber(
  db: Kysely<LedgerDatabase>,
  docType: DocumentType,
  deviceId: string,
): Promise<string> {
  const prefix = await documentPrefix(db, deviceId);
  const seriesPrefix = `${docType}-${prefix}-`;

  if (UNIQUE_SALE_NUMBER[docType]) return nextFreeSaleNumber(db, deviceId, seriesPrefix);

  let maxSeq = 0;
  for (const num of await highestNumberOfEachLength(db, docType, deviceId, seriesPrefix)) {
    const n = Number.parseInt(num.slice(seriesPrefix.length), 10);
    if (Number.isSafeInteger(n) && n > maxSeq) {
      maxSeq = n;
    }
  }
  return `${seriesPrefix}${String(maxSeq + 1).padStart(6, '0')}`;
}

/** Receipts and invoices: one sale per number (migration 17). */
const UNIQUE_SALE_NUMBER: Record<DocumentType, boolean> = {
  RCP: true,
  INV: true,
  DN: false,
  CN: false,
  GRN: false,
};
/** Numbers looked at in one statement after this till's highest. */
const FREE_NUMBER_BATCH = 64;

/**
 * The first number after this till's own highest that no sale holds. One statement finds the
 * highest (as `highestNumberOfEachLength`) and which of the next numbers are taken, by a step
 * down the one-sale-per-number index for each. Only if all of those are taken (another device
 * wrote that many sales in this till's series) does it look further, a batch at a time; there
 * are only so many sales, so a free number is always found.
 */
async function nextFreeSaleNumber(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
  seriesPrefix: string,
): Promise<string> {
  const upper = `${seriesPrefix.slice(0, -1)}.`;
  const shortest = sql.lit(seriesPrefix.length + 1);
  const longest = sql.lit(seriesPrefix.length + MAX_SEQ_DIGITS);
  const batch = sql.lit(FREE_NUMBER_BATCH);
  for (let skip = 0; ; skip += FREE_NUMBER_BATCH) {
    const r = await sql<{ base: number; taken: string }>`
      WITH RECURSIVE len(n) AS (
        SELECT ${shortest} UNION ALL SELECT n + 1 FROM len WHERE n < ${longest}
      ),
      tops(number) AS (
        SELECT (
          SELECT number FROM sales
          WHERE device_id = ${deviceId} AND length(number) = len.n
            AND number >= ${seriesPrefix} AND number < ${upper}
            AND substr(number, ${shortest}) NOT GLOB '*[^0-9]*'
          ORDER BY number DESC
          LIMIT 1
        ) FROM len
      ),
      own(seq) AS (
        SELECT coalesce(max(CAST(substr(number, ${shortest}) AS INTEGER)), 0) FROM tops
        WHERE number IS NOT NULL
          AND CAST(substr(number, ${shortest}) AS INTEGER) <= ${sql.lit(Number.MAX_SAFE_INTEGER)}
      ),
      cand(i, seq) AS (
        SELECT 1, seq + 1 + ${skip} FROM own
        UNION ALL SELECT i + 1, seq + 1 FROM cand WHERE i < ${batch}
      )
      SELECT (SELECT seq FROM own) AS base,
             (SELECT json_group_array(c.seq) FROM cand c
              WHERE EXISTS (SELECT 1 FROM sales s
                            WHERE s.number = ${seriesPrefix} || printf('%06d', c.seq))) AS taken
    `.execute(db);
    const row = r.rows[0];
    const base = Number(row?.base ?? 0);
    const taken = new Set((JSON.parse(row?.taken ?? '[]') as number[]).map(Number));
    for (let seq = base + 1 + skip; seq <= base + skip + FREE_NUMBER_BATCH; seq += 1) {
      if (!Number.isSafeInteger(seq)) {
        throw new Error('This till has no receipt or invoice numbers left.');
      }
      if (!taken.has(seq)) return `${seriesPrefix}${String(seq).padStart(6, '0')}`;
    }
  }
}

const shortPrefix = (deviceId: string, len: number): string =>
  deviceId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-len)
    .toUpperCase()
    .padStart(len, 'X');

/**
 * This device's part of a document number: the last 4 letters and digits of its id. Devices of one
 * pharmacy sync (ADR-025), so two of them could share those 4 characters and print the same
 * receipt number. When this ledger shows another device with the same 4, this device uses the
 * last 8 instead (its whole random part), so the series stay apart from then on.
 *
 * Not cached: a till that syncs in later can change the answer, and a stale answer would print the
 * same numbers on two tills. It is one statement instead (R3-P3).
 */
export async function documentPrefix(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
): Promise<string> {
  const short = shortPrefix(deviceId, 4);
  // Every device that wrote an op, in ONE statement: one index step down (device_id, seq) per
  // device, not a read of every op. This runs for every receipt, and on the desktop app each
  // statement is a round trip over the Tauri bridge.
  const devices = await sql<{ id: string }>`
    WITH RECURSIVE device(id) AS (
      SELECT min(device_id) FROM ops
      UNION ALL
      SELECT (SELECT min(device_id) FROM ops WHERE device_id > device.id)
      FROM device WHERE device.id IS NOT NULL
    )
    SELECT id FROM device WHERE id IS NOT NULL
  `.execute(db);
  for (const d of devices.rows) {
    if (d.id !== deviceId && shortPrefix(d.id, 4) === short) return shortPrefix(deviceId, 8);
  }
  return short;
}

/** Where each kind of number is kept. Fixed names: they are written into the SQL text. */
const NUMBER_COLUMNS: Record<
  DocumentType,
  { table: string; column: string; byDevice: boolean; credit?: boolean }
> = {
  RCP: { table: 'sales', column: 'number', byDevice: true },
  INV: { table: 'sales', column: 'number', byDevice: true },
  DN: { table: 'sales_documents', column: 'delivery_note_no', byDevice: true },
  CN: { table: 'sales_documents', column: 'number', byDevice: true, credit: true },
  // A goods-received note carries no device: every GRN in the series counts, as it always has.
  GRN: { table: 'grns', column: 'grn_no', byDevice: false },
};

/** The longest SEQ read: the largest safe integer has 16 digits, and a larger one was never used. */
const MAX_SEQ_DIGITS = 16;

/**
 * The highest number of each length in the series (one row per length that has any), in ONE
 * statement. Within one length, numbers whose SEQ is all digits sort in number order, so each is a
 * single step down the `*_number_series` index (device, length(number), number) of migration 12;
 * no other row is read. The caller compares them by value, so `RCP-A1B2-1000000` beats
 * `RCP-A1B2-999999`, and a series never collides with a longer prefix or another document type.
 * A SEQ that is not all digits is not part of the series (the app never writes one).
 */
async function highestNumberOfEachLength(
  db: Kysely<LedgerDatabase>,
  docType: DocumentType,
  deviceId: string,
  seriesPrefix: string,
): Promise<string[]> {
  const { table, column, byDevice, credit } = NUMBER_COLUMNS[docType];
  const t = sql.raw(table);
  const c = sql.raw(column);
  // Exactly the texts that start with the series prefix: it ends in '-', and '.' comes next.
  const upper = `${seriesPrefix.slice(0, -1)}.`;
  const shortest = sql.lit(seriesPrefix.length + 1);
  const longest = sql.lit(seriesPrefix.length + MAX_SEQ_DIGITS);
  const r = await sql<{ number: string }>`
    WITH RECURSIVE len(n) AS (
      SELECT ${shortest} UNION ALL SELECT n + 1 FROM len WHERE n < ${longest}
    )
    SELECT number FROM (
      SELECT (
        SELECT ${c} FROM ${t}
        WHERE ${byDevice ? sql`device_id = ${deviceId} AND ` : sql``}length(${c}) = len.n
          AND ${c} >= ${seriesPrefix} AND ${c} < ${upper}
          AND substr(${c}, ${shortest}) NOT GLOB '*[^0-9]*'
          ${credit ? sql`AND kind = ${'credit_note'}` : sql``}
        ORDER BY ${c} DESC
        LIMIT 1
      ) AS number
      FROM len
    )
    WHERE number IS NOT NULL
  `.execute(db);
  return r.rows.map((x) => x.number);
}

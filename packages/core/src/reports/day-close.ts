import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { computeShiftZReport, type ShiftZReport } from '../pos-rules.js';
import { requireReportAccess } from './access.js';
import { addDaysIso, assertIsoDay, hlcBounds, rangeBounds } from './dates.js';
import { checkDayNumbers, type DayNumberCheck } from './sale-numbers.js';

/** One person's counter activity on the day (PLAN §11.4: "voids, discounts and refunds by user"). */
export interface DayCloseUserRow {
  userId: string;
  name: string;
  salesCount: number;
  netSalesUgx: number;
  /** Line discounts the person gave on sales that stand. */
  discountsUgx: number;
  /** Sales this person voided, with the value of those sales. */
  voidedCount: number;
  voidedUgx: number;
  /** Sales this person refunded, with the value of those sales. */
  refundedCount: number;
  refundedUgx: number;
}

export interface DayCloseShift extends ShiftZReport {
  userName: string;
  /**
   * The shift began before this day or ended after it (or is still open after it). Its expected and
   * counted cash cover the WHOLE shift, not just this day, so they will not match this day's sales.
   */
  spansDays: boolean;
}

export interface DayCloseReport {
  day: string;
  /** Shifts opened or closed on this day, each with the existing Z-report maths (M05, M08). */
  shifts: DayCloseShift[];
  /** Everything sold that day, whatever the shift (a sale with no shift still counts). */
  sales: {
    count: number;
    grossUgx: number;
    discountsUgx: number;
    roundingUgx: number;
    taxUgx: number;
    netUgx: number;
    byChannel: { retail: number; wholesale: number };
    /** Money taken by method, net of change given. `credit` is sold on account, not cash in. */
    paymentsByMethod: Record<string, number>;
  };
  byUser: DayCloseUserRow[];
  voids: { count: number; totalUgx: number };
  refunds: { count: number; totalUgx: number };
  /** Cash and mobile money received against wholesale accounts (Q21), by method. */
  receivedOnAccount: { totalUgx: number; byMethod: Record<string, number> };
  /** Cash handed back at a till for wholesale returns that day (Q30). */
  cashRefundsUgx: number;
  /** Sum of each shift's expected cash and counted cash, and the variance across closed shifts. */
  cash: {
    expectedUgx: number;
    countedUgx: number | null;
    varianceUgx: number | null;
    openShifts: number;
  };
  /** Receipt and invoice numbers missing from a till's series, or given to two sales. */
  numbers: DayNumberCheck;
}

interface OpRow {
  actor_user_id: string;
  payload: string;
}

const METHODS = ['cash', 'momo_mtn', 'momo_airtel', 'card', 'credit', 'insurance'] as const;

function parsePayload<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/**
 * Day close (Z-report for the whole day). Consolidates the per-shift Z-report from M05/M07/M08
 * (`computeShiftZReport`, unchanged) with the day's totals, so there is one set of cash maths.
 * Reads projections plus the few `sale.voided` / `sale.refunded` / `wholesale.payment_received`
 * ops of the day (indexed by type and time, never a replay).
 */
export async function dayCloseReport(
  db: Kysely<LedgerDatabase>,
  params: { day: string; actorUserId?: string | null; nowMs?: number },
): Promise<DayCloseReport> {
  await requireReportAccess(db, params.actorUserId);
  assertIsoDay(params.day, 'day');
  const day = params.day;
  const { fromIso, toExclusiveIso } = rangeBounds({ fromDay: day, toDay: day });
  // The op clock and the business time can differ a little (a slow PC clock); the payload's own
  // timestamp decides below, this only narrows the index scan.
  const { fromHlc, toHlcExclusive } = hlcBounds({
    fromDay: addDaysIso(day, -1),
    toDay: addDaysIso(day, 1),
  });

  const users = await db.selectFrom('users').select(['id', 'display_name']).execute();
  const names = new Map(users.map((u) => [u.id, u.display_name]));
  const nameOf = (id: string): string => names.get(id) ?? id;

  // ---- shifts --------------------------------------------------------------------------------
  // Every shift that overlaps the day: opened before it ends and not closed before it starts. A shift
  // left open through a whole day is listed on each day it spans, flagged `spansDays`.
  const shiftRows = await db
    .selectFrom('shifts')
    .select(['id', 'opened_at', 'closed_at', 'status'])
    .where('opened_at', '<', toExclusiveIso)
    .where((eb) => eb.or([eb('closed_at', 'is', null), eb('closed_at', '>=', fromIso)]))
    .orderBy('opened_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const nowIso = new Date(params.nowMs ?? Date.now()).toISOString();
  const shifts: DayCloseShift[] = [];
  for (const s of shiftRows) {
    const z = await computeShiftZReport(db, s.id);
    // Open shifts whose day is over are still running past it.
    const endsAfter =
      s.closed_at === null ? toExclusiveIso <= nowIso : s.closed_at >= toExclusiveIso;
    shifts.push({
      ...z,
      userName: nameOf(z.userId),
      spansDays: s.opened_at < fromIso || endsAfter,
    });
  }

  // ---- the day's sales -----------------------------------------------------------------------
  const sales = await db
    .selectFrom('sales')
    .select(['id', 'cashier_id', 'channel', 'subtotal', 'discount', 'tax', 'total', 'rounding'])
    .where('status', '=', 'completed')
    .where('created_at', '>=', fromIso)
    .where('created_at', '<', toExclusiveIso)
    .execute();

  const saleById = new Map(sales.map((s) => [s.id, s]));
  const paymentsByMethod: Record<string, number> = Object.fromEntries(METHODS.map((m) => [m, 0]));
  if (sales.length > 0) {
    const pays = await sql<{ sale_id: string; method: string; amount: number }>`
      SELECT p.sale_id, p.method, p.amount
      FROM payments p JOIN sales s ON s.id = p.sale_id
      WHERE s.status = 'completed' AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
      ORDER BY p.sale_id, p.id`.execute(db);
    const bySale = new Map<string, { method: string; amount: number }[]>();
    for (const p of pays.rows) {
      const arr = bySale.get(p.sale_id) ?? [];
      arr.push(p);
      bySale.set(p.sale_id, arr);
    }
    for (const [saleId, list] of bySale) {
      const sale = saleById.get(saleId);
      if (!sale) continue;
      // Change given back comes out of cash first (same rule as the shift Z-report).
      const tendered = list.reduce((a, p) => a + p.amount, 0);
      let change = Math.max(0, tendered - sale.total);
      for (const p of list) {
        let net = p.amount;
        if (p.method === 'cash' && change > 0) {
          const d = Math.min(net, change);
          net -= d;
          change -= d;
        }
        paymentsByMethod[p.method] = (paymentsByMethod[p.method] ?? 0) + net;
      }
    }
  }

  const byUser = new Map<string, DayCloseUserRow>();
  const userRow = (id: string): DayCloseUserRow => {
    let r = byUser.get(id);
    if (!r) {
      r = {
        userId: id,
        name: nameOf(id),
        salesCount: 0,
        netSalesUgx: 0,
        discountsUgx: 0,
        voidedCount: 0,
        voidedUgx: 0,
        refundedCount: 0,
        refundedUgx: 0,
      };
      byUser.set(id, r);
    }
    return r;
  };
  let gross = 0;
  let discounts = 0;
  let rounding = 0;
  let tax = 0;
  let net = 0;
  const byChannel = { retail: 0, wholesale: 0 };
  for (const s of sales) {
    gross += s.subtotal;
    discounts += s.discount;
    rounding += s.rounding;
    tax += s.tax;
    net += s.total;
    if (s.channel === 'wholesale') byChannel.wholesale += 1;
    else byChannel.retail += 1;
    const u = userRow(s.cashier_id);
    u.salesCount += 1;
    u.netSalesUgx += s.total;
    u.discountsUgx += s.discount;
  }

  // ---- voids and refunds (who did them; the projection only keeps the sale's status) ---------
  const reversals = async (type: 'sale.voided' | 'sale.refunded') => {
    const res = await sql<OpRow>`
      SELECT actor_user_id, payload FROM ops
      WHERE type = ${type} AND hlc >= ${fromHlc} AND hlc < ${toHlcExclusive}
      ORDER BY hlc, id`.execute(db);
    const out: { actor: string; saleId: string; atIso: string }[] = [];
    for (const r of res.rows) {
      const p = parsePayload<{ originalSaleId?: string; voidedAt?: string; createdAt?: string }>(
        r.payload,
      );
      const atIso = p?.voidedAt ?? p?.createdAt;
      if (!p?.originalSaleId || !atIso) continue;
      if (atIso < fromIso || atIso >= toExclusiveIso) continue;
      out.push({ actor: r.actor_user_id, saleId: p.originalSaleId, atIso });
    }
    return out;
  };
  const saleTotals = async (ids: string[]): Promise<Map<string, number>> => {
    const m = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await db
        .selectFrom('sales')
        .select(['id', 'total'])
        .where('id', 'in', chunk)
        .execute();
      for (const r of rows) m.set(r.id, r.total);
    }
    return m;
  };
  const voidOps = await reversals('sale.voided');
  const refundOps = await reversals('sale.refunded');
  const totals = await saleTotals([...new Set([...voidOps, ...refundOps].map((o) => o.saleId))]);
  const voids = { count: 0, totalUgx: 0 };
  for (const o of voidOps) {
    const v = totals.get(o.saleId) ?? 0;
    voids.count += 1;
    voids.totalUgx += v;
    const u = userRow(o.actor);
    u.voidedCount += 1;
    u.voidedUgx += v;
  }
  const refunds = { count: 0, totalUgx: 0 };
  for (const o of refundOps) {
    const v = totals.get(o.saleId) ?? 0;
    refunds.count += 1;
    refunds.totalUgx += v;
    const u = userRow(o.actor);
    u.refundedCount += 1;
    u.refundedUgx += v;
  }

  // ---- received on account (Q21) and cash handed back (Q30) -----------------------------------
  const rec = await sql<OpRow>`
    SELECT actor_user_id, payload FROM ops
    WHERE type = 'wholesale.payment_received' AND hlc >= ${fromHlc} AND hlc < ${toHlcExclusive}
    ORDER BY hlc, id`.execute(db);
  const receivedByMethod: Record<string, number> = {};
  let receivedTotal = 0;
  for (const r of rec.rows) {
    const p = parsePayload<{ method?: string; amountUgx?: number; receivedAt?: string }>(r.payload);
    if (!p?.method || !Number.isSafeInteger(p.amountUgx) || !p.receivedAt) continue;
    if (p.receivedAt < fromIso || p.receivedAt >= toExclusiveIso) continue;
    receivedByMethod[p.method] = (receivedByMethod[p.method] ?? 0) + (p.amountUgx as number);
    receivedTotal += p.amountUgx as number;
  }
  const refundRow = await db
    .selectFrom('wholesale_cash_refunds')
    .select(sql<number>`COALESCE(SUM(amount_ugx), 0)`.as('t'))
    .where('at', '>=', fromIso)
    .where('at', '<', toExclusiveIso)
    .executeTakeFirst();

  const closed = shifts.filter((s) => s.countedCashUgx !== null);
  const expectedUgx = shifts.reduce((a, s) => a + (s.expectedCashUgx as number), 0);
  const countedUgx = closed.length
    ? closed.reduce((a, s) => a + (s.countedCashUgx as number), 0)
    : null;
  const varianceUgx = closed.length
    ? closed.reduce((a, s) => a + (s.cashVarianceUgx as number), 0)
    : null;

  return {
    day,
    shifts,
    sales: {
      count: sales.length,
      grossUgx: gross,
      discountsUgx: discounts,
      roundingUgx: rounding,
      taxUgx: tax,
      netUgx: net,
      byChannel,
      paymentsByMethod,
    },
    byUser: [...byUser.values()].sort(
      (a, b) => b.netSalesUgx - a.netSalesUgx || a.name.localeCompare(b.name),
    ),
    voids,
    refunds,
    receivedOnAccount: { totalUgx: receivedTotal, byMethod: receivedByMethod },
    cashRefundsUgx: Number(refundRow?.t ?? 0),
    cash: {
      expectedUgx,
      countedUgx,
      varianceUgx,
      openShifts: shifts.filter((s) => s.status === 'open').length,
    },
    numbers: await checkDayNumbers(db, fromIso, toExclusiveIso),
  };
}

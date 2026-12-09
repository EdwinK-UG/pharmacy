import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { toKampalaIsoDate } from '../fefo.js';
import { requireReportAccess } from './access.js';
import { diffDaysIso, resolveAsOfDay, SQL_KAMPALA_DAY } from './dates.js';

export const AGEING_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];

export const AGEING_BUCKET_LABELS: Record<AgeingBucket, string> = {
  current: 'Not yet due',
  d1_30: '1–30 days late',
  d31_60: '31–60 days late',
  d61_90: '61–90 days late',
  d90_plus: 'Over 90 days late',
};

const AGEING_LIMITS = [0, 30, 60, 90] as const;

export function ageingBucket(daysPastDue: number): AgeingBucket {
  const i = AGEING_LIMITS.findIndex((limit) => daysPastDue <= limit);
  return AGEING_BUCKETS[i] ?? 'd90_plus';
}

export interface AgeingInvoice {
  documentId: string;
  number: string;
  customerId: string | null;
  customer: string;
  issuedDay: string;
  /** The due date on the invoice; an invoice with none is due the day it was issued. */
  dueDay: string;
  totalUgx: number;
  outstandingUgx: number;
  daysPastDue: number;
  bucket: AgeingBucket;
}

export interface AgeingCustomerRow {
  customerId: string | null;
  customer: string;
  phone: string | null;
  creditLimitUgx: number | null;
  invoices: number;
  buckets: Record<AgeingBucket, number>;
  totalUgx: number;
  oldestDaysPastDue: number;
}

export interface ReceivablesAgeingReport {
  asOfDay: string;
  customers: AgeingCustomerRow[];
  invoices: AgeingInvoice[];
  totals: { invoices: number; buckets: Record<AgeingBucket, number>; totalUgx: number };
}

const emptyBuckets = (): Record<AgeingBucket, number> => ({
  current: 0,
  d1_30: 0,
  d31_60: 0,
  d61_90: 0,
  d90_plus: 0,
});

const OUTSTANDING = sql`sd.total_ugx - sd.paid_ugx - sd.credited_ugx`;
const OPEN_INVOICE = sql`sd.kind = 'invoice' AND ${OUTSTANDING} > 0`;

/** The same open balances as the ageing table, grouped without customer or invoice details. */
export async function receivablesAgeingTotals(
  db: Kysely<LedgerDatabase>,
  params: { asOfDay: string; actorUserId: string | null; nowMs: number },
): Promise<{ asOfDay: string; buckets: Record<AgeingBucket, number>; totalUgx: number }> {
  await requireReportAccess(db, params.actorUserId);
  const asOfDay = resolveAsOfDay(params.asOfDay, params.nowMs);
  const cases = AGEING_LIMITS.map(
    (limit, i) => sql`WHEN days_late <= ${limit} THEN ${AGEING_BUCKETS[i]}`,
  );
  const { rows } = await sql<{ bucket: AgeingBucket; outstanding: number }>`
    WITH open_balances AS (
      SELECT ${OUTSTANDING} AS outstanding,
             julianday(${asOfDay}) - julianday(COALESCE(sd.due_date, ${sql.raw(SQL_KAMPALA_DAY('sd.created_at'))})) AS days_late
      FROM sales_documents sd
      WHERE ${OPEN_INVOICE}
    )
    SELECT CASE ${sql.join(cases, sql` `)} ELSE 'd90_plus' END AS bucket,
           SUM(outstanding) AS outstanding
    FROM open_balances
    GROUP BY bucket`.execute(db);
  const buckets = emptyBuckets();
  let totalUgx = 0;
  for (const row of rows) {
    buckets[row.bucket] = row.outstanding;
    totalUgx += row.outstanding;
  }
  return { asOfDay, buckets, totalUgx };
}

/**
 * Receivables ageing (PLAN §1.2 #8, §11.4): every wholesale invoice that is not fully paid or
 * credited, by how many days it is past its due date, per customer. Reads `sales_documents`
 * (paid and credited amounts are kept up to date by the payment and return ops), so it is one
 * indexed scan of the open invoices.
 */
export async function receivablesAgeingReport(
  db: Kysely<LedgerDatabase>,
  params: { asOfDay?: string; actorUserId?: string | null; nowMs?: number },
): Promise<ReceivablesAgeingReport> {
  await requireReportAccess(db, params.actorUserId);
  const asOfDay = resolveAsOfDay(params.asOfDay, params.nowMs);

  const res = await sql<{
    id: string;
    number: string;
    customer_id: string | null;
    customer_name: string;
    created_at: string;
    due_date: string | null;
    total_ugx: number;
    outstanding: number;
    phone: string | null;
    credit_limit: number | null;
  }>`
    SELECT sd.id, sd.number, sd.customer_id, sd.customer_name, sd.created_at, sd.due_date,
           sd.total_ugx, ${OUTSTANDING} AS outstanding,
           c.phone, c.credit_limit
    FROM sales_documents sd
    LEFT JOIN customers c ON c.id = sd.customer_id
    WHERE ${OPEN_INVOICE}
    ORDER BY sd.created_at ASC, sd.id ASC`.execute(db);

  const invoices: AgeingInvoice[] = res.rows.map((r) => {
    const issuedDay = toKampalaIsoDate(r.created_at);
    const dueDay = r.due_date ?? issuedDay;
    const daysPastDue = diffDaysIso(dueDay, asOfDay);
    return {
      documentId: r.id,
      number: r.number,
      customerId: r.customer_id,
      customer: r.customer_name,
      issuedDay,
      dueDay,
      totalUgx: r.total_ugx,
      outstandingUgx: r.outstanding,
      daysPastDue,
      bucket: ageingBucket(daysPastDue),
    };
  });

  const byCustomer = new Map<string, AgeingCustomerRow>();
  const totals = { invoices: invoices.length, buckets: emptyBuckets(), totalUgx: 0 };
  const contact = new Map(res.rows.map((r) => [r.id, r]));
  for (const inv of invoices) {
    const key = inv.customerId ?? `walk-in:${inv.customer}`;
    let row = byCustomer.get(key);
    if (!row) {
      const src = contact.get(inv.documentId);
      row = {
        customerId: inv.customerId,
        customer: inv.customer,
        phone: src?.phone ?? null,
        creditLimitUgx: src?.credit_limit ?? null,
        invoices: 0,
        buckets: emptyBuckets(),
        totalUgx: 0,
        oldestDaysPastDue: inv.daysPastDue,
      };
      byCustomer.set(key, row);
    }
    row.invoices += 1;
    row.buckets[inv.bucket] += inv.outstandingUgx;
    row.totalUgx += inv.outstandingUgx;
    row.oldestDaysPastDue = Math.max(row.oldestDaysPastDue, inv.daysPastDue);
    totals.buckets[inv.bucket] += inv.outstandingUgx;
    totals.totalUgx += inv.outstandingUgx;
  }
  const customers = [...byCustomer.values()].sort(
    (a, b) => b.totalUgx - a.totalUgx || a.customer.localeCompare(b.customer),
  );
  return { asOfDay, customers, invoices, totals };
}

import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';

/** Receipt and invoice numbers of one day, checked for the day close. */
export interface DayNumberCheck {
  /** Numbers missing from a till's series up to its last sale of the day, oldest first. */
  missing: string[];
  /** How many are missing; only the first `MISSING_LISTED` are listed. */
  missingCount: number;
  /** Numbers two sales were given: the later sale is shown as `laterNumber`. */
  repeated: { number: string; laterNumber: string }[];
}

/** At most this many missing numbers are listed (the count says the rest). */
export const MISSING_LISTED = 50;
/** A series that jumps further than this in one day is not walked number by number. */
const MAX_SPAN = 100_000;
const SERIES = /^((?:RCP|INV)-[A-Z0-9]+)-(\d{1,15})$/;

/**
 * Each till numbers its receipts and invoices one after another, and the number is taken as the
 * sale is written. So a number missing from a series, up to that till's last sale of the day,
 * means a sale this device has not seen: not synced yet, or no longer in the records. Every sale
 * counts, voided or refunded too. Numbers given twice come from the clashes the projection lists.
 */
export async function checkDayNumbers(
  db: Kysely<LedgerDatabase>,
  fromIso: string,
  toExclusiveIso: string,
): Promise<DayNumberCheck> {
  const rows = await db
    .selectFrom('sales')
    .select(['number', 'device_id'])
    .where('created_at', '>=', fromIso)
    .where('created_at', '<', toExclusiveIso)
    .execute();
  const series = new Map<
    string,
    { prefix: string; deviceId: string; seqs: Set<number>; first: string }
  >();
  for (const r of rows) {
    const m = SERIES.exec(r.number);
    if (!m?.[1] || !m[2]) continue;
    const key = `${r.device_id}\u0000${m[1]}`;
    const s = series.get(key) ?? {
      prefix: m[1],
      deviceId: r.device_id,
      seqs: new Set<number>(),
      first: r.number,
    };
    s.seqs.add(Number(m[2]));
    if (
      r.number.length < s.first.length ||
      (r.number.length === s.first.length && r.number < s.first)
    ) {
      s.first = r.number;
    }
    series.set(key, s);
  }

  const candidates: string[] = [];
  for (const s of series.values()) {
    const last = Math.max(...s.seqs);
    // The last number of the series written before this day, below the day's first; a series
    // starts at 1. A higher number from before the day was written with a clock that was off. A
    // sale shown under another number ("<number> (<sale id>)", see the projection) is not part
    // of the series.
    const before = await sql<{ number: string }>`
      SELECT number FROM sales
      WHERE device_id = ${s.deviceId} AND number > ${`${s.prefix}-`} AND number < ${`${s.prefix}.`}
        AND instr(number, ' ') = 0 AND created_at < ${fromIso}
        AND (length(number) < ${s.first.length}
             OR (length(number) = ${s.first.length} AND number < ${s.first}))
      ORDER BY length(number) DESC, number DESC
      LIMIT 1`.execute(db);
    const prev = SERIES.exec(before.rows[0]?.number ?? '');
    const start = prev?.[2] ? Number(prev[2]) + 1 : 1;
    if (last - start > MAX_SPAN) continue;
    for (let n = start; n < last; n += 1) {
      if (!s.seqs.has(n)) candidates.push(`${s.prefix}-${String(n).padStart(6, '0')}`);
    }
  }
  // A number used on another day (a clock that was off) is not missing.
  const seen = new Set<string>();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500);
    const found = await db
      .selectFrom('sales')
      .select('number')
      .where('number', 'in', chunk)
      .execute();
    for (const f of found) seen.add(f.number);
  }
  const missing = candidates.filter((c) => !seen.has(c)).sort();

  const repeated = await sql<{ number: string; laterNumber: string }>`
    SELECT c.code AS number, s.number AS laterNumber
    FROM sync_conflicts c JOIN sales s ON s.id = c.loser_id
    WHERE c.kind = 'sale_number' AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
    ORDER BY c.at_hlc, c.op_id`.execute(db);

  return {
    missing: missing.slice(0, MISSING_LISTED),
    missingCount: missing.length,
    repeated: repeated.rows,
  };
}

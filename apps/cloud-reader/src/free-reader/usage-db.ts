/**
 * Page counts of the free cloud reader, in a D1 (SQLite) database bound as READER_DB.
 *
 * Every limit is checked and counted in the same statement, and all the limits of one read in the
 * same batch. D1 runs a batch as one transaction: when any limit would be passed, the statement
 * writes NULL into a NOT NULL column, the batch fails and nothing of it is kept. So reads that
 * arrive together can never pass a limit between them, which separate "check, then count" steps
 * could.
 */

/** The part of a D1 prepared statement used here. */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

/** The part of a D1 database binding used here. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown[]>;
}

export const USAGE_TABLE = 'free_reader_usage';

const CREATE = [
  `CREATE TABLE IF NOT EXISTS ${USAGE_TABLE} (key TEXT PRIMARY KEY, pages INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ${USAGE_TABLE}_expires ON ${USAGE_TABLE} (expires)`,
];

/**
 * Adds `pages` to the count under `key` only while the count stays at or under `cap`. Otherwise the
 * new value is NULL, which the NOT NULL column refuses, failing the statement and its batch.
 */
const TAKE = `INSERT INTO ${USAGE_TABLE} (key, pages, expires) VALUES (?1, CASE WHEN ?2 <= ?3 THEN ?2 END, ?4)
ON CONFLICT (key) DO UPDATE SET pages = CASE WHEN pages + ?2 <= ?3 THEN pages + ?2 END`;

const GIVE_BACK = `UPDATE ${USAGE_TABLE} SET pages = max(pages - ?2, 0) WHERE key = ?1`;

const SWEEP = `DELETE FROM ${USAGE_TABLE} WHERE expires < ?1`;

/** One limit: at most `cap` pages under `key`, kept until `expires` (Unix seconds). */
export interface UsageLimit {
  key: string;
  cap: number;
  expires: number;
}

export type TakeResult = { ok: true } | { ok: false; over: string[] };

const ready = new WeakSet<object>();

/** Creates the table once per database binding per Worker instance. Safe to repeat. */
export async function ensureUsageTable(db: D1Like): Promise<void> {
  if (ready.has(db)) return;
  await db.batch(CREATE.map((sql) => db.prepare(sql)));
  ready.add(db);
}

const isLimitFailure = (e: unknown): boolean =>
  e instanceof Error && /NOT NULL constraint failed/i.test(e.message);

/**
 * Counts `pages` against every limit, or against none. When a limit would be passed, returns the
 * keys whose count, read just after, has no room for `pages` (empty when another read gave pages
 * back in between). Any other database failure is thrown.
 */
export async function takePages(
  db: D1Like,
  limits: UsageLimit[],
  pages: number,
  nowSeconds: number,
): Promise<TakeResult> {
  await ensureUsageTable(db);
  try {
    await db.batch([
      db.prepare(SWEEP).bind(nowSeconds),
      ...limits.map((l) => db.prepare(TAKE).bind(l.key, pages, l.cap, l.expires)),
    ]);
    return { ok: true };
  } catch (e) {
    if (!isLimitFailure(e)) throw e;
  }
  const counts = await readCounts(
    db,
    limits.map((l) => l.key),
  );
  return {
    ok: false,
    over: limits.filter((l) => (counts.get(l.key) ?? 0) + pages > l.cap).map((l) => l.key),
  };
}

/** Hands `pages` back to every limit (never below 0), all in one batch. */
export async function givePagesBack(db: D1Like, keys: string[], pages: number): Promise<void> {
  if (pages <= 0 || keys.length === 0) return;
  await db.batch(keys.map((key) => db.prepare(GIVE_BACK).bind(key, pages)));
}

/** The current counts under `keys` (a missing key counts 0). */
export async function readCounts(db: D1Like, keys: string[]): Promise<Map<string, number>> {
  await ensureUsageTable(db);
  if (keys.length === 0) return new Map();
  const marks = keys.map((_, i) => `?${String(i + 1)}`).join(', ');
  const { results } = await db
    .prepare(`SELECT key, pages FROM ${USAGE_TABLE} WHERE key IN (${marks})`)
    .bind(...keys)
    .all<{ key: string; pages: number }>();
  return new Map(results.map((r) => [r.key, Number(r.pages)]));
}

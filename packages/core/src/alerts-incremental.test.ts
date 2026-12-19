/**
 * R1-P3 / R3-P4 / R1-P9: the alerts pass after a sale looks only at the products the sale moved,
 * and raises and resolves are written in chunks (one transaction each), not one op per commit.
 * Made-up data only.
 */
import {
  createDawaDb,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALERT_WRITE_CHUNK,
  runAlertEvaluation,
  type AlertPassMark,
  type EvaluationResult,
} from './alerts.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import { allOps } from './sync-sim.testkit.js';
import { addProduct, openTestShift, receiveBatch, type TestHarness } from './test-harness.js';

// 2026-11-28 12:00 in Kampala (09:00Z)
const T0 = Date.UTC(2026, 10, 28, 9, 0);
const SOON = '2027-02-01'; // 65 days: inside the default 90-day lead (an expiry alert)
const LATER = '2028-06-01'; // beyond every default lead (no expiry alert)

interface Call {
  sql: string;
  parameters: readonly unknown[];
  rows: number;
}

/**
 * Notes what is sent to SQLite while `recording`. `failIn` makes a statement fail part-way
 * through a transaction, as a power cut would: the `statement`-th one of the `transaction`-th.
 */
class RecordingExecutor implements SqliteExecutor {
  readonly dialectKind: SqliteExecutor['dialectKind'];
  calls: Call[] = [];
  transactions = 0;
  recording = false;
  failIn: { transaction: number; statement: number } | null = null;
  private inTransaction = 0;

  constructor(readonly inner: SqliteExecutor) {
    this.dialectKind = inner.dialectKind;
  }

  async execute<R = Record<string, unknown>>(
    query: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    if (this.recording && this.failIn?.transaction === this.transactions) {
      this.inTransaction += 1;
      if (this.inTransaction >= this.failIn.statement) {
        this.failIn = null;
        throw new Error('power cut');
      }
    }
    const r = await this.inner.execute<R>(query, parameters);
    if (this.recording) this.calls.push({ sql: query, parameters, rows: r.rows.length });
    return r;
  }
  beginTransaction(): Promise<void> {
    if (this.recording) this.transactions += 1;
    this.inTransaction = 0;
    return this.inner.beginTransaction();
  }
  commitTransaction(): Promise<void> {
    return this.inner.commitTransaction();
  }
  rollbackTransaction(): Promise<void> {
    return this.inner.rollbackTransaction();
  }
  getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return this.inner.getPragmaStatus();
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

interface Ledger extends TestHarness {
  rec: RecordingExecutor;
}

const open: Ledger[] = [];
afterEach(() => {
  for (const l of open.splice(0)) l.close();
});

async function ledger(deviceId = 'dev-till-1'): Promise<Ledger> {
  const rec = new RecordingExecutor(new NodeSqliteExecutor(':memory:'));
  const db = createDawaDb<LedgerDatabase>(rec);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, deviceId, 'unenforced');
  let n = 0;
  const ctx = (extra: Partial<CommandContext> = {}): CommandContext => ({
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId,
    actorUserId: 'usr-clerk',
    nowMs: T0 + (n += 1) * 10,
    ...extra,
  });
  const l: Ledger = {
    db,
    bus,
    ctx,
    rec,
    secondDevice: () => Promise.reject(new Error('not used')),
    close: () => void db.destroy(),
  };
  open.push(l);
  return l;
}

async function stocked(l: Ledger, productId: string, qtyBase: number, expiryDate = LATER) {
  await addProduct(l, productId);
  await receiveBatch(l, { batchId: `b-${productId}`, productId, expiryDate, qtyBase });
}

async function stockRule(l: Ledger, minBoxes: number): Promise<void> {
  await l.bus.dispatch(
    {
      type: 'alert_rule.set',
      payload: {
        kind: 'stock',
        scopeType: 'global',
        scopeId: null,
        active: true,
        params: { minQty: minBoxes, unitLevel: 'box' },
      },
    },
    l.ctx(),
  );
}

let saleNo = 0;
async function sell(l: Ledger, productId: string, qtyBase: number): Promise<void> {
  saleNo += 1;
  const saleId = `sale-${String(saleNo)}`;
  await l.bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId,
        number: `RCP-TEST-${String(saleNo).padStart(6, '0')}`,
        channel: 'retail',
        cashierId: 'usr-clerk',
        shiftId: 'shift-t',
        subtotalUgx: qtyBase * 400,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qtyBase * 400,
        roundingUgx: 0,
        createdAt: new Date(T0).toISOString(),
        lines: [
          {
            lineId: `${saleId}-l1`,
            productId,
            batchId: `b-${productId}`,
            movementId: `${saleId}-m1`,
            unitLevel: 'tablet',
            qty: qtyBase,
            qtyBase,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 200,
          },
        ],
        payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: qtyBase * 400 }],
      },
    },
    l.ctx(),
  );
}

/** One background pass as the app runs it (system context), with what it sent to SQLite. */
async function pass(
  l: Ledger,
  since?: AlertPassMark | null,
): Promise<{ ev: EvaluationResult; calls: Call[]; transactions: number }> {
  l.rec.calls = [];
  l.rec.transactions = 0;
  l.rec.recording = true;
  try {
    const ev = await runAlertEvaluation(
      l.db,
      l.bus,
      l.ctx({ nowMs: T0 + 60_000 }),
      since === undefined ? { backup: false } : { backup: false, since },
    );
    return { ev, calls: l.rec.calls, transactions: l.rec.transactions };
  } finally {
    l.rec.recording = false;
  }
}

async function openAlerts(db: Kysely<LedgerDatabase>): Promise<string[]> {
  return (
    await db
      .selectFrom('alerts')
      .select('dedupe_key')
      .where('status', '=', 'open')
      .orderBy('dedupe_key')
      .execute()
  ).map((r) => r.dedupe_key);
}

async function count(db: Kysely<LedgerDatabase>, q: string): Promise<number> {
  return Number((await sql<{ n: number }>`${sql.raw(q)}`.execute(db)).rows[0]?.n ?? 0);
}

/**
 * The tables a plan reads row by row. A subquery's or CTE's own rows ("CO-ROUTINE x" then
 * "SCAN x") and a constant row are not tables; anything else scanned is, whatever its alias.
 */
function scannedTables(plan: readonly string[]): string[] {
  const own = new Set(
    plan.flatMap((d) => /^(?:CO-ROUTINE|MATERIALIZE) (\S+)/.exec(d)?.slice(1) ?? []),
  );
  return plan.flatMap((d) => {
    const m = /^SCAN (\S+)/.exec(d);
    return m?.[1] && m[1] !== 'CONSTANT' && !own.has(m[1]) ? [d] : [];
  });
}

describe('the alerts pass after a sale (R1-P3, R3-P4)', () => {
  it('looks only at the products the sale moved: a few statements, a few rows, no scan', async () => {
    const l = await ledger();
    await openTestShift(l);
    for (let i = 1; i <= 40; i += 1) await stocked(l, `p${String(i)}`, 500);
    await stocked(l, 'p-low', 150);
    await stockRule(l, 1); // one box = 100 tablets
    const first = await pass(l);
    expect(first.ev.scope).toBe('all');
    expect(await openAlerts(l.db)).toEqual([]);

    // A sale that changes no alert: one product read, nothing written.
    await sell(l, 'p1', 10);
    const quiet = await pass(l, first.ev.mark);
    expect(quiet.ev.scope).toBe('products');
    expect(quiet.ev.raised).toEqual([]);
    // The first pass wrote nothing, so nothing for the alerts centre or e-mail either.
    expect(quiet.ev.quiet).toBe(true);
    expect(quiet.transactions).toBe(0);
    expect(quiet.calls.length).toBeLessThanOrEqual(12);
    expect(quiet.calls.reduce((n, c) => n + c.rows, 0)).toBeLessThanOrEqual(20);
    for (const call of quiet.calls) {
      const plan = (
        await l.rec.inner.execute<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${call.sql}`,
          call.parameters,
        )
      ).rows.map((r) => r.detail);
      expect(scannedTables(plan), call.sql).toEqual([]);
    }

    // A sale that takes p-low under its minimum raises exactly that alert, in one transaction.
    await sell(l, 'p-low', 60);
    const low = await pass(l, quiet.ev.mark);
    expect(low.ev.scope).toBe('products');
    expect(low.ev.raised.map((r) => r.desired.dedupeKey)).toEqual(['low_stock:p-low']);
    expect(low.transactions).toBe(1);
    expect(low.ev.quiet).toBe(false);

    // Nothing new since: nothing read beyond the two bookkeeping statements.
    const idle = await pass(l, low.ev.mark);
    expect(idle.ev.scope).toBe('none');
    expect(idle.calls.length).toBeLessThanOrEqual(2);
    // The alert the last pass raised is its own write, already counted: nothing new to show.
    expect(idle.ev.quiet).toBe(true);
    // Someone read an alert: the centre's count changed, so the pass is not quiet.
    await l.bus.dispatch(
      {
        type: 'alert.read',
        payload: {
          alertIds: [low.ev.raised[0]?.alertId ?? ''],
          userId: 'usr-clerk',
          readAt: new Date(T0).toISOString(),
        },
      },
      l.ctx(),
    );
    const read = await pass(l, idle.ev.mark);
    expect(read.ev.scope).toBe('none');
    expect(read.ev.quiet).toBe(false);
    expect(await openAlerts(l.db)).toEqual(['low_stock:p-low']);
  });

  it('resolves only the alerts of the products that moved, never anyone else’s', async () => {
    const l = await ledger();
    await openTestShift(l);
    await stocked(l, 'p-a', 30, SOON);
    await stocked(l, 'p-b', 30, SOON);
    const first = await pass(l);
    expect(await openAlerts(l.db)).toEqual(['expiry:b-p-a', 'expiry:b-p-b']);

    await sell(l, 'p-a', 30); // batch sold out: its expiry alert no longer applies
    const after = await pass(l, first.ev.mark);
    expect(after.ev.scope).toBe('products');
    expect(after.ev.resolved).toEqual(['expiry:b-p-a']);
    expect(await openAlerts(l.db)).toEqual(['expiry:b-p-b']);
  });

  it('a pass after anything but stock movements looks at everything, as before', async () => {
    const l = await ledger();
    await openTestShift(l);
    await stocked(l, 'p1', 500);
    const first = await pass(l);

    await stockRule(l, 10); // a rule changed: every product may now be low
    const ruled = await pass(l, first.ev.mark);
    expect(ruled.ev.scope).toBe('all');
    expect(ruled.ev.raised.map((r) => r.desired.dedupeKey)).toEqual(['low_stock:p1']);

    await l.bus.dispatch(
      {
        type: 'batch.status_changed',
        payload: { batchId: 'b-p1', status: 'quarantined', reason: 'Test' },
      },
      l.ctx(),
    );
    expect((await pass(l, ruled.ev.mark)).ev.scope).toBe('all');

    // The ledger behind the mark is not this one any more (a restore, a start-over).
    const mark = (await pass(l)).ev.mark;
    expect(mark).not.toBeNull();
    if (!mark) return;
    expect((await pass(l, { ...mark, opId: 'op-from-another-ledger' })).ev.scope).toBe('all');
    // No mark yet (the app just started): everything.
    expect((await pass(l, null)).ev.scope).toBe('all');
  });

  it('after a projection rebuild a sale is still seen', async () => {
    const l = await ledger();
    await openTestShift(l);
    await stocked(l, 'p-low', 150);
    await stockRule(l, 1);
    const first = await pass(l);
    await rebuildProjections(l.db);
    await sell(l, 'p-low', 60);
    const after = await pass(l, first.ev.mark);
    expect(after.ev.raised.map((r) => r.desired.dedupeKey)).toEqual(['low_stock:p-low']);
  });
});

describe('changes another device made, replayed late (PR #172 review)', () => {
  it('a pass after a deferred replay sees what the replay changed', async () => {
    const a = await ledger('dev-till-1');
    await openTestShift(a);
    await stocked(a, 'p-recall', 100, SOON);
    await stocked(a, 'p-other', 100);
    const first = await pass(a);
    expect(await openAlerts(a.db)).toContain('expiry:b-p-recall');

    // Another till recalls the batch.
    const b = await ledger('dev-till-2');
    await b.bus.ingestRemoteOps(await allOps(a.db), T0 + 1_000);
    await b.bus.dispatch(
      { type: 'batch.status_changed', payload: { batchId: 'b-p-recall', status: 'recalled' } },
      b.ctx({ nowMs: T0 + 2_000 }),
    );

    // This till is busy, so the recall is stored but its replay waits.
    await a.db
      .insertInto('sync_local')
      .values({ key: 'replay_due', value: new Date(T0).toISOString() })
      .execute();
    const have = new Set((await allOps(a.db)).map((o) => o.id));
    await a.bus.ingestRemoteOps(
      (await allOps(b.db)).filter((o) => !have.has(o.id)),
      T0 + 3_000,
      { replay: 'defer' },
    );
    // A sale, and its pass, while the replay waits: the tables do not show the recall yet.
    await sell(a, 'p-other', 1);
    const during = await pass(a, first.ev.mark);
    expect(await openAlerts(a.db)).toContain('expiry:b-p-recall');

    // The replay runs (it writes no op); the next pass must see the recall.
    expect(await a.bus.replayIfDue()).toBe(true);
    await pass(a, during.ev.mark);
    expect(await openAlerts(a.db)).not.toContain('expiry:b-p-recall');
  });
});

describe('raises and resolves are written in chunks (R1-P3, R1-P9)', () => {
  // More than one chunk, so the chunking and a power cut between chunks are both exercised.
  const N = 250;
  // Setting up N products through the bus is most of the time; a slow CI runner needs more than
  // vitest's default 5 s for it.
  const SLOW = 30_000;

  async function shelfOfExpiring(l: Ledger): Promise<void> {
    for (let i = 1; i <= N; i += 1) await stocked(l, `p${String(i)}`, 10, SOON);
  }

  it(
    `writes ${String(N)} new alerts in ${String(Math.ceil(N / ALERT_WRITE_CHUNK))} transactions`,
    async () => {
      const l = await ledger();
      await shelfOfExpiring(l);
      const first = await pass(l);
      expect(first.ev.raised).toHaveLength(N);
      expect(first.transactions).toBe(Math.ceil(N / ALERT_WRITE_CHUNK));
      // The statements are the ops' own (about 9 each, as before); what changed is the commits.
      expect(first.calls.length).toBeLessThanOrEqual(N * 9 + 20);
      expect((await openAlerts(l.db)).length).toBe(N);
      expect(await count(l.db, `SELECT COUNT(*) AS n FROM ops WHERE type = 'alert.raised'`)).toBe(
        N,
      );
      expect((await verifyLedgerIntegrity(l.db)).valid).toBe(true);
    },
    SLOW,
  );

  it(
    'a power cut part-way through leaves no alert op without its stored state, and the next pass finishes',
    async () => {
      const l = await ledger();
      await shelfOfExpiring(l);
      // Fail part-way through the second chunk's transaction (about 9 statements per alert op): the
      // first chunk is committed by then.
      l.rec.failIn = { transaction: 2, statement: 2 * (N - ALERT_WRITE_CHUNK) };
      await expect(pass(l)).rejects.toThrow('power cut');
      const ops = await count(l.db, `SELECT COUNT(*) AS n FROM ops WHERE type = 'alert.raised'`);
      const stored = await count(l.db, `SELECT COUNT(*) AS n FROM alerts`);
      expect(ops).toBe(ALERT_WRITE_CHUNK);
      expect(stored).toBe(ops);
      expect((await verifyLedgerIntegrity(l.db)).valid).toBe(true);

      const again = await pass(l);
      expect(again.ev.raised).toHaveLength(N - ALERT_WRITE_CHUNK);
      expect((await openAlerts(l.db)).length).toBe(N);
      expect(await count(l.db, `SELECT COUNT(*) AS n FROM ops WHERE type = 'alert.raised'`)).toBe(
        N,
      );
      expect((await verifyLedgerIntegrity(l.db)).valid).toBe(true);
    },
    SLOW,
  );

  it('two passes at the same time still raise each alert once', async () => {
    const l = await ledger();
    for (let i = 1; i <= 5; i += 1) await stocked(l, `p${String(i)}`, 10, SOON);
    const ctx = l.ctx({ nowMs: T0 + 60_000 });
    const [a, b] = await Promise.all([
      runAlertEvaluation(l.db, l.bus, ctx, { backup: false }),
      runAlertEvaluation(l.db, l.bus, ctx, { backup: false }),
    ]);
    expect(a.raised.length + b.raised.length).toBe(5);
    expect(await count(l.db, `SELECT COUNT(*) AS n FROM ops WHERE type = 'alert.raised'`)).toBe(5);
    expect((await openAlerts(l.db)).length).toBe(5);
  });
});

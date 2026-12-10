#!/usr/bin/env node
/**
 * R1-P3 / R3-P4 / R1-P9: what the alerts pass costs after a sale, and what the first pass costs
 * when it has thousands of alerts to raise (native SQLite through node:sqlite, no CPU throttle;
 * the browser is several times slower and every statement is a round trip to the SQLite worker).
 *
 *   node scripts/bench-alerts-pass.mjs [--products 20000] [--runs 15] [--fresh]
 *
 * The ledger is the demo catalogue (`generateDemoCatalogueAndSales`, made-up data) with
 * `--products` products, built once into tmp/ and copied for each scenario (`--fresh` rebuilds it):
 *
 *   first run  the first pass over a shelf where nothing has been alerted yet (the default expiry
 *              rule finds every batch within 180 days): time, statements, transactions, alerts.
 *   per sale   one global low-stock rule; after each cash sale of one item, the background cycle
 *              the app runs (apps/web/src/alerts/engine.ts: the alerts pass, then queue e-mail,
 *              digests, delivery and the unread count, which it skips when a pass after a sale
 *              changed nothing). Median and 95th percentile over `--runs` sales.
 *
 * "DB time" is the time spent inside SQLite calls; "statements" and "rows" are what crossed to
 * SQLite and back. A build without the incremental pass runs a full pass after every sale.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import {
  CommandBus,
  deliverDueOutbox,
  generateDemoCatalogueAndSales,
  loadNotificationCentre,
  queueDueDigests,
  queueImmediateNotifications,
  runAlertEvaluation,
  SYSTEM_PRINCIPAL_ID,
} from '../packages/core/dist/index.js';
import { createDawaDb, runLedgerMigrations } from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const PRODUCTS = Number(arg('--products', '20000'));
const RUNS = Number(arg('--runs', '15'));
const FRESH = process.argv.includes('--fresh');
// The demo ledger ends on 2026-11-27 (12:00 in Kampala); "now" is that moment.
const END = Date.UTC(2026, 10, 27, 9, 0);
const TILL = 'dev-bench-till';
const CASHIER = 'usr-bench';
const BASE = `tmp/bench-alerts-${PRODUCTS}.sqlite3`;
const WORK = `tmp/bench-alerts-${PRODUCTS}-work.sqlite3`;

class CountingExecutor {
  constructor(inner) {
    this.inner = inner;
    this.dialectKind = inner.dialectKind;
    this.reset();
  }
  reset() {
    this.statements = 0;
    this.rows = 0;
    this.transactions = 0;
    this.dbMs = 0;
  }
  async timed(fn) {
    const t = performance.now();
    try {
      return await fn();
    } finally {
      this.dbMs += performance.now() - t;
    }
  }
  async execute(query, params) {
    const r = await this.timed(() => this.inner.execute(query, params));
    this.statements += 1;
    this.rows += r.rows.length;
    return r;
  }
  beginTransaction() {
    this.transactions += 1;
    return this.timed(() => this.inner.beginTransaction());
  }
  commitTransaction() {
    return this.timed(() => this.inner.commitTransaction());
  }
  rollbackTransaction() {
    return this.timed(() => this.inner.rollbackTransaction());
  }
  getPragmaStatus() {
    return this.inner.getPragmaStatus();
  }
  close() {
    return this.inner.close();
  }
}

const removeDb = (path) => {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const ms = (x) => `${x.toFixed(x < 10 ? 2 : 0)} ms`;

async function buildBase() {
  mkdirSync('tmp', { recursive: true });
  removeDb(BASE);
  const exec = new NodeSqliteExecutor(BASE);
  const db = createDawaDb(exec);
  await runLedgerMigrations(db);
  const t = performance.now();
  await generateDemoCatalogueAndSales(db, {
    productCount: PRODUCTS,
    daysOfSales: 2,
    salesPerDay: 10,
    endTimestampMs: END,
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: 'dev-perf-seed',
    actorUserId: CASHIER,
  });
  await db.destroy();
  console.log(`built ${BASE} in ${((performance.now() - t) / 1000).toFixed(0)} s`);
}

async function openWork() {
  removeDb(WORK);
  copyFileSync(BASE, WORK);
  const exec = new CountingExecutor(new NodeSqliteExecutor(WORK));
  const db = createDawaDb(exec);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, TILL, 'unenforced');
  let tick = 0;
  // The app's background context: the system principal, so it runs while the till is locked.
  const ctx = (actorUserId = SYSTEM_PRINCIPAL_ID) => ({
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: TILL,
    actorUserId,
    nowMs: END + (tick += 1000),
  });
  return { exec, db, bus, ctx };
}

const transport = {
  id: 'bench',
  status: () => Promise.resolve({ available: false, reason: 'bench' }),
  send: () => Promise.reject(new Error('not used')),
};

/** One cycle as apps/web/src/alerts/engine.ts runs it; `since` is the mark of the last pass. */
async function cycle(w, since) {
  const ev = await runAlertEvaluation(w.db, w.bus, w.ctx(), since === undefined ? {} : { since });
  // The engine stops here when the pass was quiet (the same person stays signed in).
  if (ev.quiet !== true) {
    await queueImmediateNotifications(w.db, w.bus, w.ctx());
    await queueDueDigests(w.db, w.bus, w.ctx());
    await deliverDueOutbox(w.db, w.bus, w.ctx(), transport, { pharmacyName: 'Bench Pharmacy' });
    await loadNotificationCentre(w.db, CASHIER);
  }
  return ev;
}

if (FRESH || !existsSync(BASE)) await buildBase();

// --- first run -------------------------------------------------------------------------------
{
  const w = await openWork();
  w.exec.reset();
  const t = performance.now();
  const ev = await runAlertEvaluation(w.db, w.bus, w.ctx());
  const wall = performance.now() - t;
  console.log(
    `\nfirst pass, ${PRODUCTS.toLocaleString('en')} products: raised ${ev.raised.length}, ` +
      `${ms(wall)} (DB ${ms(w.exec.dbMs)}), ${w.exec.statements} statements, ` +
      `${w.exec.transactions} transactions`,
  );
  await w.db.destroy();
}

// --- per sale, one global low-stock rule -------------------------------------------------------
{
  const w = await openWork();
  const [unit] = (
    await w.exec.inner.execute(
      `SELECT level, COUNT(*) AS n FROM product_units GROUP BY level ORDER BY n DESC LIMIT 1`,
    )
  ).rows;
  await w.bus.dispatch(
    {
      type: 'alert_rule.set',
      payload: {
        kind: 'stock',
        scopeType: 'global',
        scopeId: null,
        active: true,
        params: { minQty: 20, unitLevel: unit.level },
      },
    },
    w.ctx(CASHIER),
  );
  await w.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-bench',
        userId: CASHIER,
        openingFloatUgx: 0,
        openedAt: new Date(END).toISOString(),
      },
    },
    w.ctx(CASHIER),
  );
  // Settle: the first pass raises everything that is due, as a till that has been running would.
  let last = await cycle(w);
  const [stock] = (
    await w.exec.inner.execute(
      `SELECT b.id AS batch_id, b.product_id, sl.qty_base FROM batches b
       JOIN stock_levels sl ON sl.batch_id = b.id
       WHERE b.status = 'available' AND b.expiry_date > '2027-06-01' AND sl.qty_base > ?
       ORDER BY sl.qty_base DESC LIMIT 1`,
      [RUNS + 10],
    )
  ).rows;
  const [u] = (
    await w.exec.inner.execute(
      `SELECT level FROM product_units WHERE product_id = ? ORDER BY base_qty ASC LIMIT 1`,
      [stock.product_id],
    )
  ).rows;
  let saleNo = 0;
  const sell = (productId, batchId, unitLevel, qtyBase) => {
    saleNo += 1;
    const saleId = `sale-bench-${saleNo}`;
    return w.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId,
          number: `RCP-BNCH-${String(saleNo).padStart(6, '0')}`,
          channel: 'retail',
          cashierId: CASHIER,
          shiftId: 'shift-bench',
          subtotalUgx: 500,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 500,
          roundingUgx: 0,
          createdAt: new Date(END + saleNo * 60_000).toISOString(),
          lines: [
            {
              lineId: `${saleId}-l1`,
              productId,
              batchId,
              movementId: `${saleId}-m1`,
              unitLevel,
              qty: qtyBase,
              qtyBase,
              unitPriceUgx: 500,
              discountUgx: 0,
              costBaseUgx: 100,
            },
          ],
          payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: 500 }],
        },
      },
      w.ctx(CASHIER),
    );
  };
  /** Runs `sale` then times the cycle after it; returns what the cycles cost, warm-up dropped. */
  const measure = async (sales, warmUp) => {
    const out = { times: [], db: [], statements: [], rows: [], tx: [], raised: 0 };
    for (const [i, sale] of sales.entries()) {
      await sale();
      w.exec.reset();
      const t = performance.now();
      last = await cycle(w, last.mark ?? undefined);
      if (i < warmUp) continue;
      out.times.push(performance.now() - t);
      out.db.push(w.exec.dbMs);
      out.statements.push(w.exec.statements);
      out.rows.push(w.exec.rows);
      out.tx.push(w.exec.transactions);
      out.raised += last.raised.length;
    }
    return out;
  };
  const report = (label, m) =>
    console.log(
      `${label}: p50 ${ms(pct(m.times, 50))} (DB ${ms(pct(m.db, 50))}), ` +
        `p95 ${ms(pct(m.times, 95))} (DB ${ms(pct(m.db, 95))}), ${pct(m.statements, 50)} statements, ` +
        `${pct(m.rows, 50)} rows back, ${pct(m.tx, 50)} transactions` +
        (m.raised ? `, ${m.raised} alerts raised in ${m.times.length} passes` : ''),
    );

  report(
    `after each sale (global low-stock rule on "${unit.level}")`,
    await measure(
      Array.from(
        { length: RUNS + 3 },
        () => () => sell(stock.product_id, stock.batch_id, u.level, 1),
      ),
      3,
    ),
  );

  // Sales that take a product just under the minimum: the alert is raised, then mail is queued,
  // digests and delivery run and the unread count is redone (the whole cycle, as before).
  const crossing = (
    await w.exec.inner.execute(
      `SELECT b.id AS batch_id, b.product_id, sl.qty_base, pu.base_qty, base.level AS base_level
       FROM batches b
       JOIN stock_levels sl ON sl.batch_id = b.id
       JOIN product_units pu ON pu.product_id = b.product_id AND pu.level = ?
       JOIN product_units base ON base.product_id = b.product_id AND base.base_qty = 1
       WHERE b.status = 'available' AND b.expiry_date > '2027-06-01'
         AND (SELECT COUNT(*) FROM batches o WHERE o.product_id = b.product_id) = 1
         AND sl.qty_base >= 20 * pu.base_qty
       ORDER BY b.product_id LIMIT ?`,
      [unit.level, RUNS + 1],
    )
  ).rows;
  report(
    'after a sale that raises a low-stock alert',
    await measure(
      crossing.map(
        (c) => () => sell(c.product_id, c.batch_id, c.base_level, c.qty_base - 20 * c.base_qty + 1),
      ),
      1,
    ),
  );
  await w.db.destroy();
}
removeDb(WORK);

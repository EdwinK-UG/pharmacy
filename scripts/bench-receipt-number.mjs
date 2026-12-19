#!/usr/bin/env node
/**
 * R1-P1 / R3-P3: what finding the next receipt or document number costs on a till with many
 * receipts (native SQLite through node:sqlite, no CPU throttle; the browser is several times
 * slower, and on the desktop app every statement is one round trip over the Tauri bridge).
 *
 *   node scripts/bench-receipt-number.mjs [--sizes 15000,150000] [--runs 60]
 *
 * For each size it builds a fresh ledger file under tmp/ with made-up rows: two tills known to the
 * ledger (one op each), till A with N receipts, N/20 wholesale invoices (with delivery notes),
 * N/200 credit notes and N/50 goods-received notes, and till B with N/10 receipts of its own. It
 * then times `nextDocumentNumber` for each document type on till A (median and 95th percentile of
 * `--runs` calls after 5 warm-up calls) and counts the statements sent and rows returned per call.
 * It also times 1,000 single-row receipt inserts in one transaction (the write cost of the indexes).
 * When the build has migration 12, it times that step on the same ledger, from version 11 with the
 * new indexes dropped, and reports how much the file grew.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { CommandBus, nextDocumentNumber } from '../packages/core/dist/index.js';
import {
  createDawaDb,
  LATEST_SCHEMA_VERSION,
  runLedgerMigrations,
} from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const SIZES = String(arg('--sizes', '15000,150000'))
  .split(',')
  .map((s) => Number(s.trim()));
const RUNS = Number(arg('--runs', '60'));
const TILL_A = 'dev-bench-a1b2';
const TILL_B = 'dev-bench-c3d4';
const NOW = Date.UTC(2026, 10, 28, 9, 0);

class CountingExecutor {
  constructor(inner) {
    this.inner = inner;
    this.dialectKind = inner.dialectKind;
    this.statements = 0;
    this.rows = 0;
  }
  async execute(query, params) {
    const r = await this.inner.execute(query, params);
    this.statements += 1;
    this.rows += r.rows.length;
    return r;
  }
  beginTransaction() {
    return this.inner.beginTransaction();
  }
  commitTransaction() {
    return this.inner.commitTransaction();
  }
  rollbackTransaction() {
    return this.inner.rollbackTransaction();
  }
  getPragmaStatus() {
    return this.inner.getPragmaStatus();
  }
  close() {
    return this.inner.close();
  }
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const ms = (x) => `${x.toFixed(x < 1 ? 3 : 1)} ms`;

/** Plain SQL straight to the connection (not counted). */
const raw = async (base, query, params = []) => (await base.execute(query, params)).rows;

async function inTransaction(base, fn) {
  await base.beginTransaction();
  try {
    await fn();
    await base.commitTransaction();
  } catch (e) {
    await base.rollbackTransaction();
    throw e;
  }
}

async function seed(db, base, n) {
  let k = 0;
  for (const deviceId of [TILL_A, TILL_B]) {
    const bus = await CommandBus.open(db, deviceId, 'unenforced');
    await bus.dispatch(
      {
        type: 'product.upserted',
        payload: {
          productId: `prod-${deviceId}`,
          fields: { brandName: 'Bench Paracetamol 500', regClass: 'OTC' },
        },
      },
      {
        tenantId: 'ten-bench',
        branchId: 'br-main',
        deviceId,
        actorUserId: 'usr-bench',
        asOfDateIso: '2026-11-28',
        nowMs: NOW + (k += 1),
      },
    );
  }
  const SERIES = `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?)`;
  const sales = (deviceId, series, count) =>
    raw(
      base,
      `INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                          discount, tax, total, rounding, created_at)
       ${SERIES}
       SELECT 'sale-' || ? || i, ? || printf('%06d', i), 'br-main', ?, 'usr-bench', 'retail',
              'completed', 1000, 0, 0, 1000, 0, '2026-11-28T09:00:00.000Z'
       FROM s`,
      [count, series, series, deviceId],
    );
  const docs = (kind, series, dn, count) =>
    raw(
      base,
      `INSERT INTO sales_documents (id, kind, number, delivery_note_no, device_id, customer_name,
                                   total_ugx, created_at)
       ${SERIES}
       SELECT 'doc-' || ? || i, ?, ? || printf('%06d', i),
              CASE WHEN ? IS NULL THEN NULL ELSE ? || printf('%06d', i) END,
              ?, 'Bench Clinic', 5000, '2026-11-28T09:00:00.000Z'
       FROM s`,
      [count, series, kind, series, dn, dn, TILL_A],
    );
  await inTransaction(base, async () => {
    await sales(TILL_A, 'RCP-A1B2-', n);
    await sales(TILL_A, 'INV-A1B2-', Math.round(n / 20));
    await sales(TILL_B, 'RCP-C3D4-', Math.round(n / 10));
    await docs('invoice', 'INV-A1B2-', 'DN-A1B2-', Math.round(n / 20));
    await docs('credit_note', 'CN-A1B2-', null, Math.round(n / 200));
    await raw(
      base,
      `INSERT INTO grns (id, grn_no, supplier_id, invoice_no, invoice_date, subtotal_ugx, total_ugx,
                         verified_by, posted_at, created_at)
       ${SERIES}
       SELECT 'grn-' || i, 'GRN-A1B2-' || printf('%06d', i), 'sup-bench', 'SUP-' || i,
              '2026-11-28', 1000, 1000, 'usr-bench', '2026-11-28T09:00:00.000Z',
              '2026-11-28T09:00:00.000Z'
       FROM s`,
      [Math.round(n / 50)],
    );
  });
}

async function timeInserts(base, n) {
  const t = performance.now();
  await base.beginTransaction();
  for (let i = 1; i <= 1000; i += 1) {
    await raw(
      base,
      `INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                          discount, tax, total, rounding, created_at)
       VALUES (?, ?, 'br-main', ?, 'usr-bench', 'retail', 'completed', 1000, 0, 0, 1000, 0,
               '2026-11-28T09:00:00.000Z')`,
      [`sale-x-${i}`, `RCP-A1B2-${String(n + i).padStart(6, '0')}`, TILL_A],
    );
  }
  const took = performance.now() - t;
  await base.rollbackTransaction();
  return took;
}

const fileBytes = async (base) => {
  const [pc] = await raw(base, 'PRAGMA page_count');
  const [ps] = await raw(base, 'PRAGMA page_size');
  return Number(pc.page_count) * Number(ps.page_size);
};

mkdirSync('tmp', { recursive: true });
console.log(`schema version ${LATEST_SCHEMA_VERSION}, ${RUNS} timed calls per type`);
for (const n of SIZES) {
  const path = `tmp/bench-receipt-number-${n}.sqlite3`;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  const base = new NodeSqliteExecutor(path);
  const counter = new CountingExecutor(base);
  const db = createDawaDb(counter);
  await runLedgerMigrations(db);
  await seed(db, base, n);
  console.log(
    `\n${n.toLocaleString('en')} receipts on till A (file ${((await fileBytes(base)) / 1e6).toFixed(1)} MB)`,
  );
  for (const docType of ['RCP', 'INV', 'DN', 'CN', 'GRN']) {
    for (let i = 0; i < 5; i += 1) await nextDocumentNumber(db, docType, TILL_A);
    const times = [];
    let statements = 0;
    let rows = 0;
    let next = '';
    for (let i = 0; i < RUNS; i += 1) {
      counter.statements = 0;
      counter.rows = 0;
      const t = performance.now();
      next = await nextDocumentNumber(db, docType, TILL_A);
      times.push(performance.now() - t);
      statements = counter.statements;
      rows = counter.rows;
    }
    console.log(
      `  ${docType.padEnd(3)} next ${next.padEnd(17)} p50 ${ms(pct(times, 50)).padStart(9)}  p95 ${ms(pct(times, 95)).padStart(9)}  ` +
        `${statements} statements, ${rows} rows back per call`,
    );
  }
  console.log(`  1,000 receipt inserts in one transaction: ${ms(await timeInserts(base, n))}`);
  if (LATEST_SCHEMA_VERSION >= 12) {
    const names = await raw(
      base,
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%number_series'`,
    );
    for (const r of names) await raw(base, `DROP INDEX ${r.name}`);
    await raw(base, 'VACUUM');
    await raw(base, 'PRAGMA user_version = 11');
    const before = await fileBytes(base);
    const t = performance.now();
    const report = await runLedgerMigrations(db);
    const took = performance.now() - t;
    const after = await fileBytes(base);
    console.log(
      `  migration ${report.applied.join(', ')}: ${ms(took)}, file +${((after - before) / 1e6).toFixed(1)} MB`,
    );
  }
  await db.destroy();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
}

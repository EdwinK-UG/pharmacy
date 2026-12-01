#!/usr/bin/env node
/**
 * Deterministic 2,000-product + 2-year sales demo database generator CLI (M04).
 *
 * Usage:
 *   node scripts/generate-demo-db.mjs [output.sqlite3] [--products 2000] [--days 730] [--sales-per-day 5] [--seed 20260418]
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  generateDemoCatalogueAndSales,
  verifyLedgerIntegrity,
} from '../packages/core/dist/index.js';
import { createDawaDb, runLedgerMigrations } from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';

function getNumArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || !process.argv[idx + 1]) return fallback;
  const n = Number(process.argv[idx + 1]);
  return Number.isFinite(n) ? n : fallback;
}

const positional = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const dbPath = positional ?? 'tmp/dawa-demo-2k.sqlite3';
const productCount = getNumArg('--products', 2000);
const daysOfSales = getNumArg('--days', 730);
const seed = getNumArg('--seed', 20260418);
const salesPerDay = getNumArg('--sales-per-day', 5);

if (dbPath !== ':memory:') {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const executor = new NodeSqliteExecutor(dbPath);
const db = createDawaDb(executor);
try {
  await runLedgerMigrations(db);
  const summary = await generateDemoCatalogueAndSales(db, {
    productCount,
    daysOfSales,
    salesPerDay,
    seed,
  });
  const integrity = await verifyLedgerIntegrity(db);
  if (!integrity.valid) {
    console.error('[demo:generate] Integrity check FAILED:', integrity);
    process.exit(1);
  }
  console.log('[demo:generate] Generated verified demo database:', dbPath);
  console.log(JSON.stringify({ ...summary, integrityValid: integrity.valid }, null, 2));
} finally {
  await db.destroy();
}

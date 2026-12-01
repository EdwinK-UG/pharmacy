#!/usr/bin/env node
/**
 * CLI importer for Uganda EMHSLU and NDA/NDHPA human-medicines register CSV files (M04).
 *
 * Usage:
 *   node scripts/import-seed-catalogue.mjs --kind emhslu --file path/to/emhslu.csv [--db ./seed.sqlite3] [--dry-run]
 *   node scripts/import-seed-catalogue.mjs --kind nda --file path/to/nda.csv [--db ./seed.sqlite3] [--dry-run]
 */
import { readFileSync } from 'node:fs';
import {
  CommandBus,
  parseEmhsluCsv,
  parseNdaRegisterCsv,
  seedBaseCatalogue,
} from '../packages/core/dist/index.js';
import { createDawaDb, runLedgerMigrations } from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const kind = getArg('--kind');
const filePath = getArg('--file');
const dbPath = getArg('--db') ?? ':memory:';
const dryRun = process.argv.includes('--dry-run');

if (!kind || !filePath || (kind !== 'emhslu' && kind !== 'nda')) {
  console.error(
    'Usage: node scripts/import-seed-catalogue.mjs --kind <emhslu|nda> --file <path.csv> [--db <path.sqlite3>] [--dry-run]',
  );
  process.exit(1);
}

const csvText = readFileSync(filePath, 'utf8');
const parsed = kind === 'emhslu' ? parseEmhsluCsv(csvText) : parseNdaRegisterCsv(csvText);

console.log(
  `[seed:import] Parsed ${parsed.rows.length} ${kind.toUpperCase()} row(s) with ${parsed.warnings.length} warning(s).`,
);
for (const w of parsed.warnings.slice(0, 10)) {
  console.warn(`  WARN: ${w}`);
}

if (dryRun) {
  process.exit(0);
}

const executor = new NodeSqliteExecutor(dbPath);
const db = createDawaDb(executor);
try {
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-seed-cli', 'unenforced');
  const ctx = {
    tenantId: 'ten-seed',
    branchId: 'br-main',
    deviceId: 'dev-seed-cli',
    actorUserId: 'usr-seed-cli',
  };
  await seedBaseCatalogue(bus, ctx);

  let imported = 0;
  if (kind === 'emhslu') {
    for (const row of parsed.rows) {
      const genericId = `gen-emhslu-${row.innName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      await bus.dispatch(
        {
          type: 'generic.upserted',
          payload: { genericId, fields: { innName: row.innName, synonyms: [] } },
        },
        ctx,
      );
      imported += 1;
    }
  } else {
    for (const row of parsed.rows) {
      const productId = `prod-nda-${row.ndaRegNo || String(row.lineNumber)}`.replace(
        /[^a-zA-Z0-9_-]+/g,
        '-',
      );
      await bus.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId,
            fields: {
              brandName: row.brandName,
              strengthValue: row.strength,
              dosageForm: row.dosageForm,
              manufacturer: row.manufacturer,
              ndaRegNo: row.ndaRegNo || null,
              regClass: row.regClass,
              isControlled: row.regClass === 'Controlled',
              active: true,
            },
          },
        },
        ctx,
      );
      imported += 1;
    }
  }
  console.log(
    `[seed:import] Committed ${imported} ${kind.toUpperCase()} record(s) into ${dbPath}.`,
  );
} finally {
  await db.destroy();
}

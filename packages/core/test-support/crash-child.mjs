/**
 * Child process of crash-recovery.test.ts (M14). It plays the till: opens a FILE ledger exactly as
 * the desktop app does (WAL, synchronous = FULL), then sells in a tight loop. After each sale has
 * been committed it tells the parent, which kills this process with SIGKILL at a random moment:
 * the closest thing to a power cut a test can do.
 *
 *   node crash-child.mjs <db-path> <first-sale-number> [<built-core-folder>]
 *
 * The built folder defaults to ../dist; the test passes a private build when dist is stale.
 *
 * stdout protocol: READY once, then `COMMITTED <n>` after sale n's dispatch resolved.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDawaDb, runLedgerMigrations } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';

const [dbPath, firstArg, builtArg] = process.argv.slice(2);
const builtIndex = builtArg
  ? pathToFileURL(join(builtArg, 'index.js')).href
  : new URL('../dist/index.js', import.meta.url).href;
const { CommandBus, quickAddProduct } = await import(builtIndex);
const first = Number(firstArg ?? '1');
const db = createDawaDb(new NodeSqliteExecutor(dbPath));
await runLedgerMigrations(db);
const bus = await CommandBus.open(db, 'dev-crash', 'unenforced');
const ctx = (n) => ({
  tenantId: 'ten-crash',
  branchId: 'br-main',
  deviceId: 'dev-crash',
  actorUserId: 'usr-till',
  asOfDateIso: '2026-11-28',
  nowMs: Date.parse('2026-11-28T08:00:00Z') + n * 1000,
});

if (first === 1) {
  await quickAddProduct(
    bus,
    {
      productId: 'p1',
      brandName: 'Crash test tablet',
      regClass: 'OTC',
      units: [{ level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true }],
    },
    ctx(0),
  );
  await bus.dispatch(
    {
      type: 'batch.received',
      payload: {
        batchId: 'b1',
        productId: 'p1',
        batchNo: 'B1',
        expiryDate: '2030-12-31',
        costPerBaseUnit: 200,
        receivedAt: '2026-11-28T07:00:00Z',
        qtyBase: 100000,
        movementId: 'mov-rcv-b1',
      },
    },
    ctx(0),
  );
  // A sale needs an open shift on this till (final review A).
  await bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-crash',
        userId: 'usr-till',
        openingFloatUgx: 0,
        openedAt: '2026-11-28T07:30:00Z',
      },
    },
    ctx(0),
  );
}
console.log('READY');

for (let n = first; ; n += 1) {
  // a two-line cart paid in cash and mobile money: several rows and movements per sale
  await bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId: `sale-${n}`,
        number: `RCP-CR-${String(n).padStart(6, '0')}`,
        channel: 'retail',
        shiftId: 'shift-crash',
        cashierId: 'usr-till',
        subtotalUgx: 4_000 + 800,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 4_800,
        roundingUgx: 0,
        createdAt: new Date(ctx(n).nowMs).toISOString(),
        lines: [
          {
            lineId: `ln-${n}-a`,
            productId: 'p1',
            batchId: 'b1',
            movementId: `mov-${n}-a`,
            unitLevel: 'tablet',
            qty: 10,
            qtyBase: 10,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 200,
          },
          {
            lineId: `ln-${n}-b`,
            productId: 'p1',
            batchId: 'b1',
            movementId: `mov-${n}-b`,
            unitLevel: 'tablet',
            qty: 2,
            qtyBase: 2,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 200,
          },
        ],
        payments: [
          { paymentId: `pay-${n}-1`, method: 'cash', amountUgx: 2_800 },
          { paymentId: `pay-${n}-2`, method: 'momo_mtn', amountUgx: 2_000, ref: `MM${n}` },
        ],
      },
    },
    ctx(n),
  );
  console.log(`COMMITTED ${n}`);
}

// @vitest-environment node
/**
 * The till speed benchmark: the waits a person at the counter feels, timed on a pharmacy-sized
 * ledger (20,000 products, two years of sales, older sold-out deliveries, a busy shift today).
 *
 * Run it with `node scripts/bench-till.mjs` (it builds the reference database once, copies it for
 * each round and prints medians and spread). It is skipped in the normal test run: it needs
 * `DAWA_TILL_BENCH_DB`, a copy of the reference database it may write to.
 *
 * Native SQLite in Node, no CPU throttle: the in-browser figures (SQLite-WASM in a worker, the
 * main thread throttled) come from `e2e/performance.spec.ts`. The queries and the code are the
 * app's own, so a change that makes one faster here makes the same work faster there.
 */
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import {
  AUTO_DOCUMENT_NUMBER,
  calculateTenderSummary,
  CommandBus,
  computeShiftZReport,
  dayCloseReport,
  generateUlid,
  parseScanInput,
  ugx,
} from '@dawa/core';
import { createSnapshot } from '@dawa/backup';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { formatEscPosReceipt } from '@dawa/print';
import { PharmacySearchIndex } from '@dawa/search';
import { describe, expect, it } from 'vitest';
import { migrateAndOpenBus } from '../db/open-ledger.js';
import { buildReceiptDocument } from '../print/documents.js';
import { DEFAULT_PRINT_SETTINGS } from '../print/print-settings.js';
import { writeActiveDraft } from '../pos/active-draft.js';
import { planRequest } from '../pos/cart-model.js';
import { loadWholeCatalogue, PosCatalogueStore, type SearchPort } from '../pos/catalogue.js';
import { clearSoldCart, saleCompletedCommand } from '../pos/counter-steps.js';
import { PosSearchState } from '../pos/pos-search-state.js';
import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';

const DB_PATH = process.env['DAWA_TILL_BENCH_DB'];
const OUT = process.env['DAWA_TILL_BENCH_OUT'];
const ITER = Math.max(1, Number(process.env['DAWA_TILL_BENCH_ITER'] ?? 10));
const ONLY = (process.env['DAWA_TILL_BENCH_ONLY'] ?? '').split(',').filter(Boolean);
const WARMUP = 2;
/** `DAWA_TILL_BENCH_PROFILE=<case>`: write a CPU profile of that case's timed runs (.cpuprofile). */
const PROFILE = process.env['DAWA_TILL_BENCH_PROFILE'] ?? '';

/** The reference ledger's sales end on 2026-11-27; the bench's counter day is the next day. */
const TODAY = '2026-11-28';
const DEVICE = 'dev-till-bench';
const SHIFT_SALES = 150;

type Db = ReturnType<typeof createDawaDb<LedgerDatabase>>;

/** What a cashier types, one keystroke at a time, plus a few whole-word and number searches. */
const TYPED = ['paracetamol', 'amoxicillin 500', 'ibuprofen', 'metronidazole', 'coartem'];
const WHOLE = ['pcm 500', 'amox 500', 'flagyl', 'cipro 500', 'omeprazole 20', 'al 80/480', 'vit c'];
function keystrokeQueries(): string[] {
  const out: string[] = [];
  for (const w of TYPED) for (let i = 1; i <= w.length; i++) out.push(w.slice(0, i));
  return [...out, ...WHOLE];
}

let clock = Date.UTC(2026, 10, 28, 6, 0);
const nextNow = () => (clock += 1_000);
const ctx = (actor = 'usr-bench-cashier') => ({
  tenantId: 'ten-local',
  branchId: 'br-main',
  deviceId: DEVICE,
  actorUserId: actor,
  asOfDateIso: TODAY,
  nowMs: nextNow(),
});

/** The app's own search state (what the search worker runs), in this thread. */
function memorySearch(): SearchPort {
  const state = new PosSearchState(null);
  return {
    build: async (p) => {
      await state.build(p);
    },
    updateStock: (updates) => {
      state.updateStock(updates);
      return Promise.resolve();
    },
    search: (q, limit) => Promise.resolve(state.search(q, limit)),
    dispose: () => undefined,
  };
}

interface CaseResult {
  name: string;
  what: string;
  samplesMs: number[];
}

async function time(
  results: CaseResult[],
  name: string,
  what: string,
  fn: () => Promise<unknown> | unknown,
  iterations = ITER,
): Promise<void> {
  if (ONLY.length > 0 && !ONLY.some((o) => name.startsWith(o))) return;
  for (let i = 0; i < WARMUP; i++) await fn();
  const profiling = PROFILE !== '' && name.startsWith(PROFILE) ? new Session() : null;
  if (profiling) {
    profiling.connect();
    await profiling.post('Profiler.enable');
    await profiling.post('Profiler.setSamplingInterval', { interval: 100 });
    await profiling.post('Profiler.start');
  }
  const samplesMs: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    samplesMs.push(performance.now() - t0);
  }
  if (profiling) {
    const { profile } = await profiling.post('Profiler.stop');
    writeFileSync(`${OUT ?? 'till-bench'}.${name}.cpuprofile`, JSON.stringify(profile));
    profiling.disconnect();
  }
  results.push({ name, what, samplesMs });
}

/** Three sellable products that need no approval, each sold as one base unit, FEFO-allocated. */
function cartOf(products: PosProductRecord[], offset: number): CartLine[] {
  const lines: CartLine[] = [];
  let k = 0;
  for (let j = 0; lines.length < 3 && j < products.length; j++) {
    const prod = products[(offset + j) % products.length];
    if (!prod || prod.regClass !== 'OTC' || prod.totalSellableBase < 10) continue;
    const unit = prod.units[prod.units.length - 1];
    if (!unit) continue;
    const plan = planRequest({
      prod,
      targetUnit: unit,
      qty: 1,
      existing: [],
      asOfIso: TODAY,
      lineKey: () => `bench-${String(offset)}-${String(k++)}`,
    });
    if (plan.shortfallBase > 0) continue;
    lines.push(...plan.lines);
  }
  if (lines.length === 0) throw new Error('no sellable products for the bench cart');
  return lines;
}

async function sell(bus: CommandBus, db: Db, cart: CartLine[], shiftId: string | null) {
  const saleId = `sale-${generateUlid()}`;
  const subtotal = cart.reduce((a, l) => a + l.qty * l.unitPriceUgx - l.discountUgx, 0);
  const summary = calculateTenderSummary(ugx(subtotal), ugx(0), [
    { method: 'cash', amountUgx: ugx(subtotal) },
  ]);
  const nowMs = nextNow();
  await writeActiveDraft(db, DEVICE, cart, saleId);
  const op = await bus.dispatch(
    saleCompletedCommand({
      saleId,
      receiptNumber: AUTO_DOCUMENT_NUMBER,
      cashierId: 'usr-bench-cashier',
      customerLabel: '',
      patientId: null,
      shiftId,
      summary,
      payments: [{ method: 'cash', amountUgx: ugx(subtotal) }],
      lines: cart,
      nowMs,
    }),
    { ...ctx(), nowMs },
  );
  await clearSoldCart({ db, deviceId: DEVICE });
  return { op, summary };
}

/** The Sell screen's view after a sale (RetailPos `readPosView`): parked carts, shift, last sales. */
async function readPosView(db: Db) {
  return Promise.all([
    db.selectFrom('parked_carts').selectAll().orderBy('updated_at', 'desc').execute(),
    db
      .selectFrom('shifts')
      .selectAll()
      .where('status', '=', 'open')
      .where('device_id', '=', DEVICE)
      .orderBy('opened_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom('sales')
      .selectAll()
      .where('channel', '=', 'retail')
      .orderBy('created_at', 'desc')
      .limit(10)
      .execute(),
  ]);
}

describe.skipIf(!DB_PATH)('till bench', () => {
  it('times the counter paths on the reference pharmacy', { timeout: 60 * 60_000 }, async () => {
    const path = DB_PATH as string;
    const results: CaseResult[] = [];

    // ---- Start: open the ledger (migrations check) and the command bus --------------------
    await time(results, 'start.open_ledger', 'Open the ledger and the command bus', async () => {
      const d = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(path));
      try {
        await migrateAndOpenBus(d, {
          openBus: () => CommandBus.open(d, DEVICE, 'unenforced'),
          replayRunner: null,
          syncs: () => Promise.resolve(false),
        });
      } finally {
        await d.destroy();
      }
    });

    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(path));
    await runLedgerMigrations(db);
    const bus = await CommandBus.open(db, DEVICE, 'unenforced');

    // A busy shift today on this till, for the Z report and day close.
    const shiftId = `shift-${generateUlid()}`;
    await bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId,
          userId: 'usr-bench-cashier',
          openingFloatUgx: 50_000,
          openedAt: new Date(nextNow()).toISOString(),
        },
      },
      ctx(),
    );

    // ---- Start: everything the Sell screen reads, and the search index --------------------
    let loaded = await loadWholeCatalogue(db, TODAY);
    await time(
      results,
      'start.load_catalogue',
      'Read the whole catalogue for the Sell screen',
      async () => {
        loaded = await loadWholeCatalogue(db, TODAY);
      },
    );
    const { catalogue, searchable } = loaded;
    expect(catalogue.productsById.size).toBeGreaterThan(1000);
    let index = new PharmacySearchIndex(searchable);
    await time(results, 'start.build_search', 'Build the search index', () => {
      index = new PharmacySearchIndex(searchable);
    });

    const products = [...catalogue.productsById.values()];
    for (let i = 0; i < SHIFT_SALES; i++)
      await sell(bus, db, cartOf(products, (i * 37) % 15_000), shiftId);

    // ---- Each keystroke in the search box --------------------------------------------------
    const queries = keystrokeQueries();
    if (ONLY.length === 0 || ONLY.some((o) => 'search.keystroke'.startsWith(o))) {
      for (let i = 0; i < WARMUP; i++) for (const q of queries) index.search(q, 20);
      const samplesMs: number[] = [];
      for (let i = 0; i < ITER; i++) {
        for (const q of queries) {
          const t0 = performance.now();
          index.search(q, 20);
          samplesMs.push(performance.now() - t0);
        }
      }
      results.push({
        name: 'search.keystroke',
        what: 'One keystroke in the search box',
        samplesMs,
      });
    }

    // ---- A barcode scan: lookup, FEFO allocation and pricing of one line -------------------
    const barcodes = [...catalogue.barcodeToProductId.keys()].slice(0, 200);
    let scanN = 0;
    await time(results, 'scan.add_line', 'Scan a barcode and add the line', () => {
      for (const code of barcodes.slice(scanN % 100, (scanN % 100) + 100)) {
        const parsed = parseScanInput(code);
        const id = catalogue.barcodeToProductId.get(
          parsed.kind === 'barcode' ? parsed.code : (parsed.ean13 ?? code),
        );
        const prod = id ? catalogue.productsById.get(id) : undefined;
        const unit = prod?.units[prod.units.length - 1];
        if (!prod || !unit) continue;
        planRequest({
          prod,
          targetUnit: unit,
          qty: 1,
          existing: [],
          asOfIso: TODAY,
          lineKey: () => 'k',
        });
      }
      scanN++;
    });
    // that case times 100 scans; report one
    const scan = results.find((r) => r.name === 'scan.add_line');
    if (scan) scan.samplesMs = scan.samplesMs.map((ms) => ms / 100);

    // ---- The cart is saved on each change ----------------------------------------------------
    const cart = cartOf(products, 500);
    await time(results, 'cart.save_draft', 'Save the cart on screen (each change)', () =>
      writeActiveDraft(db, DEVICE, cart, null),
    );

    // ---- F9: the sale is written ------------------------------------------------------------
    let saleN = 0;
    let lastSale: Awaited<ReturnType<typeof sell>> | null = null;
    let lastCart = cart;
    await time(results, 'sale.complete', 'Complete a 3-item cash sale (F9 to saved)', async () => {
      lastCart = cartOf(products, 1_000 + ((saleN++ * 53) % 15_000));
      lastSale = await sell(bus, db, lastCart, shiftId);
    });

    // ---- After the sale: the receipt, the sold products re-read, the Sell view -----------
    await time(results, 'receipt.build', 'Build the receipt and its printer bytes', () => {
      const s = lastSale;
      if (!s) throw new Error('no sale');
      const doc = buildReceiptDocument({
        tenant: {
          tradingName: 'Bench Pharmacy',
          legalName: 'Bench Pharmacy Ltd',
          premisesLicenceNo: 'BENCH-0001',
          address: 'Plot 1, Kampala',
          tin: null,
        },
        licenceId: null,
        receiptNumber: s.op.payload.number,
        issuedAtIso: s.op.payload.createdAt,
        cashierName: 'Cashier',
        customerLabel: '',
        settings: DEFAULT_PRINT_SETTINGS,
        lines: lastCart,
        subtotalUgx: s.summary.subtotalUgx as number,
        discountUgx: 0,
        roundingUgx: s.summary.roundingDeltaUgx as number,
        totalUgx: s.summary.payableTotalUgx as number,
        payments: [{ method: 'cash', amountUgx: s.summary.payableTotalUgx as number }],
        changeUgx: 0,
      } as Parameters<typeof buildReceiptDocument>[0]);
      formatEscPosReceipt(doc);
    });

    const store = new PosCatalogueStore({
      getDb: () => Promise.resolve(db),
      createSearch: () => memorySearch(),
      today: () => TODAY,
    });
    await store.ensureLoaded(0);
    const refreshIds = [...new Set(lastCart.map((l) => l.productId))];
    await time(
      results,
      'sale.refresh_after',
      'Re-read the sold products and the Sell view',
      async () => {
        await store.refreshProducts(refreshIds);
        await readPosView(db);
      },
    );
    store.dispose();

    // ---- Reports the till waits on ------------------------------------------------------------
    await time(results, 'shift.z_report', `Shift Z report (${String(SHIFT_SALES)}+ sales)`, () =>
      computeShiftZReport(db, shiftId),
    );
    await time(results, 'day_close.report', 'Day close report (a busy day)', () =>
      dayCloseReport(db, { day: '2026-11-27' }),
    );

    // ---- Backup: the snapshot of the whole ledger (before encryption) ------------------------
    await time(
      results,
      'backup.snapshot',
      'Back up: snapshot of the whole ledger',
      () =>
        createSnapshot(db, {
          deviceId: DEVICE,
          nowMs: nextNow(),
          backupId: `bk-${generateUlid()}`,
        }),
      Math.min(ITER, 3),
    );

    await db.destroy();
    if (OUT) writeFileSync(OUT, JSON.stringify({ results }, null, 1));
    expect(results.length).toBeGreaterThan(0);
  });
});

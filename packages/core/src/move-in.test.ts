import { sql } from 'kysely';
import { evaluateLicence } from '@dawa/licensing';
import { describe, expect, it, vi } from 'vitest';
import { PermissionDeniedError } from './authorization.js';
import type { CommandBus } from './command-bus.js';
import { LicenceBlockedError } from './licence-gate.js';
import {
  checkMoveInDryRun,
  getMoveInImportStatus,
  loadMoveInExistingContext,
  planMoveIn,
  runMoveIn,
  stopsWholeMoveIn,
  type MoveInDecisions,
  type MoveInPlanInput,
} from './move-in.js';
import { NO_EXPIRY_DATE } from './product-kind.js';
import { rebuildProjections } from './projections.js';
import { OP_SCHEMA_VERSION } from './sync-order.js';
import { addProduct, setupHarness, type TestHarness } from './test-harness.js';

const FILE_HASH = 'a'.repeat(64);
const AS_OF = '2026-12-01T15:30:00.000Z';
const NOW = Date.parse('2026-12-01T18:00:00.000Z');

const ctxOf = (h: TestHarness) => h.ctx({ nowMs: NOW });

function makeDecisions(h: TestHarness, over: Partial<MoveInDecisions> = {}): MoveInDecisions {
  return {
    branchId: h.ctx().branchId,
    nowMs: NOW,
    ...over,
  };
}

function makeSampleInput(over: Partial<MoveInPlanInput> = {}): MoveInPlanInput {
  return {
    fileSha256: FILE_HASH,
    asOf: AS_OF,
    products: [
      {
        productId: 'prd_mv_00000000000000000001',
        brandName: 'Zentamol 500mg Tabs',
        genericName: 'Paracetamol',
        newGenericId: 'gen_mv_00000000000000000001',
        strength: '500mg',
        kind: 'medicine',
        dosageForm: 'tablet',
        sellingUnit: 'Strip',
        sellPriceUgx: 3000,
        wholesalePriceUgx: 2400,
        barcode: '6001234567890',
        shelf: 'A1',
      },
      {
        productId: 'prd_mv_00000000000000000002',
        brandName: 'MediGauze Bandage 10cm',
        genericName: null,
        kind: 'medical_device_consumable',
        dosageForm: null,
        sellingUnit: 'Roll',
        sellPriceUgx: 2500,
        wholesalePriceUgx: null,
        barcode: null,
        shelf: 'B2',
      },
    ],
    lots: [
      {
        lotKey: 'lot-1',
        productId: 'prd_mv_00000000000000000001',
        batchNo: 'ZM-01',
        expiryDate: '2027-06-30',
        quantity: 20,
        costPerBaseUnitUgx: 1800,
        shelf: 'A1',
      },
      {
        lotKey: 'lot-2',
        productId: 'prd_mv_00000000000000000001',
        batchNo: null, // blank batch -> batchAuto: true
        expiryDate: '2025-01-31', // already expired on AS_OF -> still imported for expiry quarantine
        quantity: 5,
        costPerBaseUnitUgx: 1700,
        shelf: 'A1',
      },
      {
        lotKey: 'lot-3',
        productId: 'prd_mv_00000000000000000002',
        batchNo: 'MG-99',
        expiryDate: null, // non-medicine with no expiry -> NO_EXPIRY_DATE
        quantity: 30,
        costPerBaseUnitUgx: 1200,
        shelf: 'B2',
      },
    ],
    suppliers: [
      {
        supplierId: 'sup_mv_00000000000000000001',
        name: 'Savannah Pharma Distributors',
        phone: 'SYN-PHONE-001',
        email: 'orders@savannah.example',
        address: 'Plot 12 Industrial Rd',
        contactPerson: 'Grace N.',
        tin: '1000000001',
      },
    ],
    ...over,
  };
}

async function dumpProjections(h: TestHarness) {
  const [
    generics,
    products,
    units,
    barcodes,
    priceLists,
    priceItems,
    suppliers,
    locations,
    batches,
    stockLevels,
    sections,
    entries,
  ] = await Promise.all([
    h.db.selectFrom('generics').select(['id', 'inn_name']).orderBy('id').execute(),
    h.db
      .selectFrom('products')
      .select([
        'id',
        'brand_name',
        'generic_id',
        'strength_value',
        'strength_unit',
        'kind',
        'dosage_form',
      ])
      .orderBy('id')
      .execute(),
    h.db
      .selectFrom('product_units')
      .select(['product_id', 'level', 'name', 'base_qty', 'sell_price', 'splittable'])
      .orderBy('product_id')
      .orderBy('level')
      .execute(),
    h.db
      .selectFrom('product_barcodes')
      .select(['id', 'product_id', 'code', 'unit_level'])
      .orderBy('id')
      .execute(),
    h.db.selectFrom('price_lists').select(['id', 'name', 'kind']).orderBy('id').execute(),
    h.db
      .selectFrom('price_list_items')
      .select(['price_list_id', 'product_id', 'unit_level', 'min_qty', 'price'])
      .orderBy('price_list_id')
      .orderBy('product_id')
      .execute(),
    h.db
      .selectFrom('suppliers')
      .select(['id', 'name', 'phone', 'address', 'tin'])
      .orderBy('id')
      .execute(),
    h.db.selectFrom('locations').select(['id', 'code', 'name', 'kind']).orderBy('id').execute(),
    h.db
      .selectFrom('batches')
      .select([
        'id',
        'product_id',
        'batch_no',
        'batch_auto',
        'expiry_date',
        'cost_per_base_unit',
        'location_id',
      ])
      .orderBy('id')
      .execute(),
    h.db
      .selectFrom('stock_levels')
      .select(['batch_id', 'product_id', 'qty_base'])
      .orderBy('batch_id')
      .execute(),
    h.db.selectFrom('opening_count_sections').select(['id', 'label']).orderBy('id').execute(),
    h.db
      .selectFrom('opening_count_entries')
      .select([
        'id',
        'section_id',
        'product_id',
        'batch_id',
        'qty_base',
        'unit_level',
        'unit_qty',
        'status',
      ])
      .orderBy('id')
      .execute(),
  ]);
  return {
    generics,
    products,
    units,
    barcodes,
    priceLists,
    priceItems,
    suppliers,
    locations,
    batches,
    stockLevels,
    sections,
    entries,
  };
}

describe('move-in core writer (planMoveIn / runMoveIn)', () => {
  it('imports into an empty ledger with accurate projections, wholesale prices, shelves, non-medicine no-expiry, and OP_SCHEMA_VERSION=1', async () => {
    const h = await setupHarness();
    const input = makeSampleInput();
    const plan = await planMoveIn(input, makeDecisions(h), h.db);

    expect(plan.alreadyImported).toBe(false);
    expect(plan.counts.generics).toBe(1);
    expect(plan.counts.products).toBe(2);
    expect(plan.counts.units).toBe(2);
    expect(plan.counts.barcodes).toBe(1);
    expect(plan.counts.priceLists).toBe(1);
    expect(plan.counts.priceListItems).toBe(1);
    expect(plan.counts.suppliers).toBe(1);
    expect(plan.counts.locations).toBe(2);
    expect(plan.counts.openingCounts).toBe(3);

    const result = await runMoveIn(plan, h.bus, ctxOf(h));
    expect(result.finished).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.failed).toEqual([]);
    expect(result.writtenOps).toBe(plan.counts.totalCommands);
    expect(OP_SCHEMA_VERSION).toBe(1);

    const dump = await dumpProjections(h);
    expect(dump.products).toHaveLength(2);
    expect(dump.products[0]).toMatchObject({
      brand_name: 'Zentamol 500mg Tabs',
      strength_value: '500',
      strength_unit: 'mg',
      kind: 'medicine',
      dosage_form: 'tablet',
    });
    expect(dump.units.find((u) => u.product_id === 'prd_mv_00000000000000000001')).toMatchObject({
      level: 'strip',
      base_qty: 1,
      sell_price: 3000,
      splittable: 0,
    });
    expect(dump.priceLists).toHaveLength(1);
    expect(dump.priceLists[0]).toMatchObject({
      name: 'Wholesale (from old system)',
      kind: 'wholesale',
    });
    expect(dump.priceItems[0]?.price).toBe(2400);
    expect(dump.suppliers[0]?.address).toBe('Contact: Grace N.. Plot 12 Industrial Rd');
    expect(dump.locations.map((l) => l.code).sort()).toEqual(['A1', 'B2']);
    expect(dump.locations.every((l) => l.kind === 'shelf')).toBe(true);

    // Non-medicine lot has NO_EXPIRY_DATE; expired medicine lot was still imported; blank batch got batch_auto=1
    const nonMedBatch = dump.batches.find((b) => b.product_id === 'prd_mv_00000000000000000002');
    expect(nonMedBatch?.expiry_date).toBe(NO_EXPIRY_DATE);
    const autoBatch = dump.batches.find((b) => b.batch_auto === 1);
    expect(autoBatch?.expiry_date).toBe('2025-01-31');
    expect(autoBatch?.batch_no).toMatch(/^NB-OPEN-/);

    // Stock totals
    const zentamolStock = dump.stockLevels
      .filter((s) => s.product_id === 'prd_mv_00000000000000000001')
      .reduce((sum, s) => sum + s.qty_base, 0);
    expect(zentamolStock).toBe(25);

    // Rebuild projections from ops -> identical state!
    const opsCountBeforeRebuild = (await h.db.selectFrom('ops').select('id').execute()).length;
    await rebuildProjections(h.db);
    const dumpAfterRebuild = await dumpProjections(h);
    expect(dumpAfterRebuild).toEqual(dump);

    // Re-run the exact same file -> writes ZERO new ops!
    const status = await getMoveInImportStatus(h.db, FILE_HASH);
    expect(status.imported).toBe(true);
    const plan2 = await planMoveIn(input, makeDecisions(h), h.db);
    expect(plan2.alreadyImported).toBe(true);
    expect(plan2.commands).toHaveLength(0);
    const res2 = await runMoveIn(plan2, h.bus, ctxOf(h));
    expect(res2.alreadyImported).toBe(true);
    expect(res2.writtenOps).toBe(0);
    const opsCountAfterRerun = (await h.db.selectFrom('ops').select('id').execute()).length;
    expect(opsCountAfterRerun).toBe(opsCountBeforeRebuild);
  });

  it('resumes after mid-import interruption and produces the exact same projection state as an uninterrupted run', async () => {
    const input = makeSampleInput();

    // Harness A: uninterrupted run
    const hA = await setupHarness();
    const planA = await planMoveIn(input, makeDecisions(hA), hA.db);
    const resA = await runMoveIn(planA, hA.bus, ctxOf(hA), { chunkSize: 3 });
    expect(resA.finished).toBe(true);
    expect(resA.failed).toEqual([]);

    // Harness B: interrupt right after writing the first lot of product 1 (chunkSize: 2, abort on progress)
    const hB = await setupHarness();
    const planB1 = await planMoveIn(input, makeDecisions(hB), hB.db);
    const ac = new AbortController();
    let chunksDone = 0;
    const resB1 = await runMoveIn(planB1, hB.bus, ctxOf(hB), {
      chunkSize: 2,
      signal: ac.signal,
      onProgress: () => {
        chunksDone += 1;
        // Abort partway through opening_stock so batch 1 of Zentamol is written and batch 2 is not yet!
        if (chunksDone === 6) ac.abort();
      },
    });
    expect(resB1.aborted).toBe(true);
    expect(resB1.finished).toBe(false);

    // Resume on Harness B with the exact same file
    const planB2 = await planMoveIn(input, makeDecisions(hB), hB.db);
    expect(planB2.alreadyImported).toBe(false);
    expect(planB2.commands.length).toBeGreaterThan(0);
    const resB2 = await runMoveIn(planB2, hB.bus, ctxOf(hB), { chunkSize: 2 });
    expect(resB2.finished).toBe(true);
    expect(resB2.failed).toEqual([]);

    const dumpA = await dumpProjections(hA);
    const dumpB = await dumpProjections(hB);
    expect(dumpB).toEqual(dumpA);
  });

  it('reconciles a sale recorded after countedAt (asOf) against imported stock, while ignoring sales before countedAt', async () => {
    const h = await setupHarness();
    await addProduct(h, 'p1', { brandName: 'Zentamol 500mg' });
    await h.bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId: 'shift-1',
          userId: 'usr-clerk',
          openingFloatUgx: 0,
          openedAt: '2026-12-01T08:00:00.000Z',
        },
      },
      ctxOf(h),
    );

    const recordNoStockSale = async (id: string, qty: number, createdAt: string) => {
      await h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: `sale-${id}`,
            number: `RCP-T1-${id}`,
            channel: 'retail',
            cashierId: 'usr-clerk',
            shiftId: 'shift-1',
            subtotalUgx: qty * 400,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: qty * 400,
            roundingUgx: 0,
            createdAt,
            lines: [
              {
                lineId: `ln-${id}`,
                productId: 'p1',
                batchId: null,
                movementId: `mov-sale-${id}`,
                unitLevel: 'tablet',
                qty,
                qtyBase: qty,
                unitPriceUgx: 400,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: `pay-${id}`, method: 'cash', amountUgx: qty * 400 }],
          },
        },
        ctxOf(h),
      );
    };

    // Sale BEFORE asOf (14:00Z < 15:30Z): already gone from the old system's count
    await recordNoStockSale('before', 4, '2026-12-01T14:00:00.000Z');
    // Sale AFTER asOf (16:00Z > 15:30Z): must be deducted from the imported 20 units -> 17 remaining!
    await recordNoStockSale('after', 3, '2026-12-01T16:00:00.000Z');

    const input: MoveInPlanInput = {
      fileSha256: 'b'.repeat(64),
      asOf: AS_OF,
      products: [
        {
          productId: 'p1',
          brandName: 'Zentamol 500mg',
          kind: 'medicine',
          sellingUnit: 'Tablet',
          sellPriceUgx: 400,
          alreadyInDawaTill: true,
          existingProductId: 'p1',
        },
      ],
      lots: [
        {
          lotKey: 'lot-p1',
          productId: 'p1',
          batchNo: 'B-REC-1',
          expiryDate: '2027-12-31',
          quantity: 20,
          costPerBaseUnitUgx: 200,
        },
      ],
      suppliers: [],
    };

    const plan = await planMoveIn(input, makeDecisions(h), h.db);
    const res = await runMoveIn(plan, h.bus, ctxOf(h));
    expect(res.finished).toBe(true);
    expect(res.failed).toEqual([]);

    const stock = await h.db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('product_id', '=', 'p1')
      .execute();
    const totalOnHand = stock.reduce((s, r) => s + r.qty_base, 0);
    expect(totalOnHand).toBe(17);
  });

  it('skips lots for products that already have stock in DawaTill and does not overwrite existing product prices unless opted in', async () => {
    const h = await setupHarness();
    await addProduct(h, 'p1', { brandName: 'Existing Amox' });
    await h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: 'batch-existing',
          productId: 'p1',
          batchNo: 'EX-1',
          expiryDate: '2028-06-30',
          costPerBaseUnit: 200,
          receivedAt: '2026-11-01T10:00:00.000Z',
          qtyBase: 50,
          movementId: 'mov-existing',
        },
      },
      ctxOf(h),
    );

    const existingCtx = await loadMoveInExistingContext(h.db);
    expect(existingCtx.products.find((p) => p.id === 'p1')?.stockOnHandBase).toBe(50);

    const input: MoveInPlanInput = {
      fileSha256: 'c'.repeat(64),
      asOf: AS_OF,
      products: [
        {
          productId: 'p1',
          brandName: 'Existing Amox',
          kind: 'medicine',
          sellingUnit: 'Tablet',
          sellPriceUgx: 999,
          alreadyInDawaTill: true,
          existingProductId: 'p1',
          updatePriceFromFile: false,
        },
      ],
      lots: [
        {
          lotKey: 'lot-skip',
          productId: 'p1',
          batchNo: 'NEW-1',
          expiryDate: '2028-06-30',
          quantity: 100,
          costPerBaseUnitUgx: 200,
        },
      ],
      suppliers: [],
    };

    const plan = await planMoveIn(input, makeDecisions(h), h.db);
    expect(plan.counts.products).toBe(0);
    expect(plan.counts.units).toBe(0);
    expect(plan.counts.openingCounts).toBe(0);
    expect(plan.skipped).toEqual([
      expect.objectContaining({
        step: 'opening_stock',
        refKey: 'lot-skip',
        reason: 'Already has stock in DawaTill — not changed.',
      }),
    ]);

    const res = await runMoveIn(plan, h.bus, ctxOf(h));
    expect(res.writtenOps).toBe(0);

    // Existing stock stays 50, existing unit price stays 400 (from addProduct)
    const levels = await h.db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('product_id', '=', 'p1')
      .execute();
    expect(levels.reduce((s, r) => s + r.qty_base, 0)).toBe(50);
  });

  it('surfaces guard refusals in result.failed without crashing, keeps valid rows, and dry-run writes nothing to the real DB', async () => {
    const h = await setupHarness();
    // Switch OFF automatic batch IDs so the blank-batch lot triggers guardOpeningStockCounted!
    await h.bus.dispatch(
      {
        type: 'setting.changed',
        payload: { key: 'receiving.autoBatchId', value: false },
      },
      ctxOf(h),
    );

    const input = makeSampleInput({ fileSha256: 'd'.repeat(64) });

    // Dry run on a separate scratch harness with the same setting
    const scratch = await setupHarness();
    await scratch.bus.dispatch(
      {
        type: 'setting.changed',
        payload: { key: 'receiving.autoBatchId', value: false },
      },
      ctxOf(scratch),
    );
    const opsBeforeDryRun = (await h.db.selectFrom('ops').select('id').execute()).length;
    const dry = await checkMoveInDryRun(
      input,
      makeDecisions(scratch),
      scratch.db,
      scratch.bus,
      ctxOf(scratch),
    );
    expect(dry.ok).toBe(false);
    expect(dry.result.failed).toHaveLength(1);
    expect(dry.result.failed[0]).toMatchObject({
      step: 'opening_stock',
      refKey: 'lot-2',
    });
    expect(dry.result.failed[0]?.message).toContain('Automatic batch ids are switched off');
    // Real DB was untouched by dry run
    expect((await h.db.selectFrom('ops').select('id').execute()).length).toBe(opsBeforeDryRun);

    // Real run: falls back from chunk to per-command, commits valid rows, refuses lot-2, does NOT finish section
    const plan = await planMoveIn(input, makeDecisions(h), h.db);
    const res = await runMoveIn(plan, h.bus, ctxOf(h), { chunkSize: 200 });
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]?.refKey).toBe('lot-2');
    expect(res.finished).toBe(false);
    // Valid lots (lot-1 and lot-3) WERE written
    const entries = await h.db.selectFrom('opening_count_entries').select('id').execute();
    expect(entries).toHaveLength(2);
  });

  it('rejects float money or quantity values before creating any op', async () => {
    const h = await setupHarness();
    const base = makeSampleInput();
    const firstProd = base.products[0];
    const firstLot = base.lots[0];
    if (!firstProd || !firstLot) throw new Error('missing sample');

    const badPrice = makeSampleInput({
      products: [{ ...firstProd, sellPriceUgx: 316.5 }],
      lots: [],
      suppliers: [],
    });
    await expect(planMoveIn(badPrice, makeDecisions(h), h.db)).rejects.toThrow(/whole integer/);

    const badQty = makeSampleInput({
      lots: [{ ...firstLot, quantity: 2.5 }],
    });
    await expect(planMoveIn(badQty, makeDecisions(h), h.db)).rejects.toThrow(/whole integer/);
  });

  it('re-running a 0-lot import writes zero new ops, and supports existing wholesale price lists and updatePriceFromFile', async () => {
    const h = await setupHarness();
    await addProduct(h, 'p-exist', { brandName: 'Old Name' });
    await h.bus.dispatch(
      {
        type: 'price_list.upserted',
        payload: {
          priceListId: 'pl-existing-ws',
          fields: { name: 'Main Wholesale', kind: 'wholesale', active: true },
        },
      },
      ctxOf(h),
    );

    const input: MoveInPlanInput = {
      fileSha256: 'f'.repeat(64),
      asOf: AS_OF,
      products: [
        {
          productId: 'p-exist',
          brandName: 'Old Name',
          kind: 'medicine',
          sellingUnit: 'Tablet',
          sellPriceUgx: 550,
          wholesalePriceUgx: 450,
          alreadyInDawaTill: true,
          existingProductId: 'p-exist',
          updatePriceFromFile: true,
        },
      ],
      lots: [],
      suppliers: [{ supplierId: 'sup_mv_zero_lot', name: 'Zero Lot Supplier' }],
    };

    const decisions = makeDecisions(h, { wholesalePriceListId: 'pl-existing-ws' });
    const plan1 = await planMoveIn(input, decisions, h.db);
    expect(plan1.counts.priceLists).toBe(0);
    expect(plan1.counts.priceListItems).toBe(1);
    expect(plan1.counts.units).toBe(1);
    expect(plan1.counts.suppliers).toBe(1);
    const res1 = await runMoveIn(plan1, h.bus, ctxOf(h));
    expect(res1.finished).toBe(true);
    expect(res1.writtenOps).toBe(3);

    const plan2 = await planMoveIn(input, decisions, h.db);
    expect(plan2.commands).toHaveLength(0);
    const res2 = await runMoveIn(plan2, h.bus, ctxOf(h));
    expect(res2.writtenOps).toBe(0);
  });

  it('enforces CommandBus permissions (non-owner cashier cannot run move-in writes)', async () => {
    const h = await setupHarness();
    const { hashSecret } = await import('./credentials.js');
    const pinHash = await hashSecret('1234');
    const ownerCtx = h.ctx({ actorUserId: 'usr-owner', nowMs: NOW });
    await h.bus.dispatch(
      {
        type: 'user.created',
        payload: {
          userId: 'usr-owner',
          displayName: 'Owner',
          role: 'owner',
          pinHash,
          passwordHash: pinHash,
          createdAt: new Date(NOW).toISOString(),
        },
      },
      ownerCtx,
    );
    await h.bus.dispatch(
      {
        type: 'user.created',
        payload: {
          userId: 'usr-cashier',
          displayName: 'Cashier',
          role: 'cashier',
          pinHash,
          createdAt: new Date(NOW).toISOString(),
        },
      },
      ownerCtx,
    );
    const input = makeSampleInput({ fileSha256: '1'.repeat(64) });
    const plan = await planMoveIn(input, makeDecisions(h), h.db);
    const cashierCtx = h.ctx({ actorUserId: 'usr-cashier', nowMs: NOW + 1000 });
    const res = await runMoveIn(plan, h.bus, cashierCtx);
    expect(res.writtenOps).toBe(0);
    expect(res.failed.length).toBeGreaterThan(0);
    expect(res.finished).toBe(false);
  });

  it('defaults imported medicines with no class to Unclassified, inherits matched seed generic class, and omits conflicting barcodes from product_units', async () => {
    const h = await setupHarness();
    // Seed gen-amoxicillin (defaultRegClass: ClassB) in generics table
    await h.bus.dispatch(
      {
        type: 'generic.upserted',
        payload: {
          genericId: 'gen-amoxicillin',
          fields: { innName: 'Amoxicillin', synonyms: ['amox'] },
        },
      },
      ctxOf(h),
    );

    const input: MoveInPlanInput = {
      fileSha256: '3'.repeat(64),
      asOf: AS_OF,
      products: [
        {
          productId: 'prd_mv_unclassified',
          brandName: 'Zentaprine 10mg Tabs',
          genericName: 'Zentaprine',
          newGenericId: 'gen_mv_zentaprine',
          kind: 'medicine',
          dosageForm: 'tablet',
          sellingUnit: 'Strip',
          sellPriceUgx: 4000,
          barcode: '6005555555555',
        },
        {
          productId: 'prd_mv_amox_seed',
          brandName: 'Aurexil 500mg Caps',
          matchedGenericId: 'gen-amoxicillin',
          kind: 'medicine',
          dosageForm: 'capsule',
          sellingUnit: 'Strip',
          sellPriceUgx: 5000,
          barcode: '6005555555555', // duplicate barcode -> skipped!
        },
      ],
      lots: [],
      suppliers: [],
    };

    const plan = await planMoveIn(input, makeDecisions(h), h.db);
    const res = await runMoveIn(plan, h.bus, ctxOf(h));
    expect(res.finished).toBe(true);
    expect(res.failed).toEqual([]);

    const prods = await h.db
      .selectFrom('products')
      .select(['id', 'reg_class'])
      .where('id', 'in', ['prd_mv_unclassified', 'prd_mv_amox_seed'])
      .execute();
    expect(prods.find((p) => p.id === 'prd_mv_unclassified')?.reg_class).toBe('Unclassified');
    expect(prods.find((p) => p.id === 'prd_mv_amox_seed')?.reg_class).toBe('ClassB');

    const units = await h.db
      .selectFrom('product_units')
      .select(['product_id', 'barcode'])
      .where('product_id', 'in', ['prd_mv_unclassified', 'prd_mv_amox_seed'])
      .execute();
    expect(units.find((u) => u.product_id === 'prd_mv_unclassified')?.barcode).toBe(
      '6005555555555',
    );
    expect(units.find((u) => u.product_id === 'prd_mv_amox_seed')?.barcode).toBeNull();
  });
});

/**
 * Limits about 3x the measured time (R1-T4; T27 measured 2.5-3.8 s and 11.6-17.3 s on a 4-core
 * cloud machine), so a real slowdown fails the bench instead of hiding under minutes of headroom.
 */
const BENCH_700_LIMIT_MS = 10_000;
const BENCH_6500_LIMIT_MS = 50_000;
/**
 * Planning against a ledger that already holds 300,000 stock movements (R1-P10, PR #193 review):
 * T27 measured 83-103 ms with one SUM per product, and 506-687 ms reading every movement.
 */
const BENCH_PLAN_300K_LIMIT_MS = 300;

describe.skipIf(!process.env.MOVE_IN_BENCH)('move-in performance benchmark', () => {
  it(
    'imports 700 products + 700 lots in under 10 seconds',
    async () => {
      const h = await setupHarness();
      const products: MoveInPlanInput['products'] = Array.from({ length: 700 }, (_, i) => ({
        productId: `prd_mv_bench_${String(i).padStart(6, '0')}`,
        brandName: `Zentamol Bench ${String(i)}`,
        kind: 'medicine' as const,
        dosageForm: 'tablet',
        sellingUnit: 'Strip',
        sellPriceUgx: 1000 + (i % 50) * 100,
        wholesalePriceUgx: 800 + (i % 50) * 100,
      }));
      const lots: MoveInPlanInput['lots'] = products.map((p, i) => ({
        lotKey: `lot-bench-${String(i)}`,
        productId: p.productId,
        batchNo: `B-${String(i)}`,
        expiryDate: '2028-06-30',
        quantity: 10 + (i % 20),
        costPerBaseUnitUgx: 500,
      }));
      const t0 = performance.now();
      const plan = await planMoveIn(
        { fileSha256: 'e'.repeat(64), asOf: AS_OF, products, lots, suppliers: [] },
        makeDecisions(h),
        h.db,
      );
      const res = await runMoveIn(plan, h.bus, ctxOf(h), { chunkSize: 200 });
      const elapsedMs = Math.round(performance.now() - t0);
      expect(res.finished).toBe(true);
      expect(res.failed).toEqual([]);
      console.log(
        `[MOVE_IN_BENCH 700+700] ops=${String(res.writtenOps)} elapsedMs=${String(elapsedMs)}`,
      );
      expect(elapsedMs).toBeLessThan(BENCH_700_LIMIT_MS);
    },
    3 * BENCH_700_LIMIT_MS,
  );

  it(
    'imports 6,500 products + 700 lots in under 50 seconds',
    async () => {
      const h = await setupHarness();
      const products: MoveInPlanInput['products'] = Array.from({ length: 6500 }, (_, i) => ({
        productId: `prd_mv_all_${String(i).padStart(6, '0')}`,
        brandName: `Zentamol All ${String(i)}`,
        kind: 'medicine' as const,
        dosageForm: 'tablet',
        sellingUnit: 'Strip',
        sellPriceUgx: 1000 + (i % 50) * 100,
        wholesalePriceUgx: i % 2 === 0 ? 800 + (i % 50) * 100 : null,
      }));
      const lots: MoveInPlanInput['lots'] = products.slice(0, 700).map((p, i) => ({
        lotKey: `lot-all-${String(i)}`,
        productId: p.productId,
        batchNo: `BA-${String(i)}`,
        expiryDate: '2028-06-30',
        quantity: 10 + (i % 20),
        costPerBaseUnitUgx: 500,
      }));
      const t0 = performance.now();
      const plan = await planMoveIn(
        { fileSha256: '2'.repeat(64), asOf: AS_OF, products, lots, suppliers: [] },
        makeDecisions(h),
        h.db,
      );
      const res = await runMoveIn(plan, h.bus, ctxOf(h), { chunkSize: 200 });
      const elapsedMs = Math.round(performance.now() - t0);
      expect(res.finished).toBe(true);
      expect(res.failed).toEqual([]);
      console.log(
        `[MOVE_IN_BENCH 6500+700] ops=${String(res.writtenOps)} elapsedMs=${String(elapsedMs)}`,
      );
      expect(elapsedMs).toBeLessThan(BENCH_6500_LIMIT_MS);
    },
    3 * BENCH_6500_LIMIT_MS,
  );

  it('plans 700 lots against 300,000 stock movements in under 300 ms', async () => {
    const h = await setupHarness();
    // Synthetic movements, written straight to the table (as move-in-preexisting.test.ts does).
    await sql`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 299999)
      INSERT INTO stock_movements (id, op_id, batch_id, product_id, qty_base, type, ref_type, ref_id)
      SELECT 'mv-' || i, 'op-' || i, 'b-' || (i % 1000), 'prd_mv_plan_' || (i % 1000), 1, 'adjust',
        'grn', 'g-' || i
      FROM n
    `.execute(h.db);
    const lots: MoveInPlanInput['lots'] = Array.from({ length: 700 }, (_, i) => ({
      lotKey: `lot-plan-${String(i)}`,
      productId: `prd_mv_plan_${String(i * 2)}`,
      batchNo: `BP-${String(i)}`,
      expiryDate: '2028-06-30',
      quantity: 10,
      costPerBaseUnitUgx: 500,
    }));
    const runs: number[] = [];
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      const plan = await planMoveIn(
        { fileSha256: '3'.repeat(64), asOf: AS_OF, products: [], lots, suppliers: [] },
        makeDecisions(h),
        h.db,
      );
      runs.push(Math.round(performance.now() - t0));
      // Products 0-999 all have stock already, so every lot whose product exists is skipped.
      expect(plan.skipped.filter((s) => s.step === 'opening_stock').length).toBeGreaterThan(0);
    }
    const best = Math.min(...runs);
    console.log(`[MOVE_IN_BENCH plan 300k] runsMs=${runs.join(',')} bestMs=${String(best)}`);
    expect(best).toBeLessThan(BENCH_PLAN_300K_LIMIT_MS);
  }, 120_000);
});

describe('runMoveIn when every row would fail the same way (R1-S4)', () => {
  it('stops once on a full disk instead of trying each row and listing them all as failed', async () => {
    const h = await setupHarness();
    const plan = await planMoveIn(makeSampleInput(), makeDecisions(h), h.db);
    expect(plan.commands.length).toBeGreaterThan(3);

    // A real full disk: the database may not grow by a single page, and its spare pages are used up.
    await sql`CREATE TABLE filler (x BLOB)`.execute(h.db);
    const pages = await sql<{ page_count: number }>`PRAGMA page_count`.execute(h.db);
    await sql.raw(`PRAGMA max_page_count = ${pages.rows[0]?.page_count ?? 0}`).execute(h.db);
    await expect(
      (async () => {
        for (;;) await sql`INSERT INTO filler VALUES (zeroblob(1024))`.execute(h.db);
      })(),
    ).rejects.toThrow(/database or disk is full/);
    const opsBefore = (await h.db.selectFrom('ops').select('id').execute()).length;

    const single = vi.spyOn(h.bus, 'dispatch');
    await expect(runMoveIn(plan, h.bus, ctxOf(h), { chunkSize: 200 })).rejects.toThrow(
      /database or disk is full/,
    );
    expect(single).not.toHaveBeenCalled();
    expect((await h.db.selectFrom('ops').select('id').execute()).length).toBe(opsBefore);
  });

  it('stops once on a licence block', async () => {
    const h = await setupHarness();
    const plan = await planMoveIn(makeSampleInput(), makeDecisions(h), h.db);
    const status = evaluateLicence({ verification: null, nowMs: NOW });
    const block = new LicenceBlockedError(status.state, status.message, status);
    let single = 0;
    const bus = {
      dispatchBatch: () => Promise.reject(block),
      dispatch: () => {
        single += 1;
        return Promise.reject(block);
      },
    } as unknown as CommandBus;

    await expect(runMoveIn(plan, bus, ctxOf(h), { chunkSize: 200 })).rejects.toBe(block);
    expect(single).toBe(0);
  });

  it('stops when the disk fills during the row-by-row retry, keeping the rows already saved', async () => {
    const h = await setupHarness();
    const plan = await planMoveIn(makeSampleInput(), makeDecisions(h), h.db);
    const full = Object.assign(new Error('database or disk is full'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 13,
    });
    let single = 0;
    const bus = {
      // A guard refuses one row, so the chunk falls back to one row at a time…
      dispatchBatch: () => Promise.reject(new Error('Batch number is required.')),
      // …and the disk fills on the second row.
      dispatch: (
        command: Parameters<CommandBus['dispatch']>[0],
        ctx: Parameters<CommandBus['dispatch']>[1],
      ) => {
        single += 1;
        return single === 1 ? h.bus.dispatch(command, ctx) : Promise.reject(full);
      },
    } as unknown as CommandBus;

    const opsBefore = (await h.db.selectFrom('ops').select('id').execute()).length;
    await expect(runMoveIn(plan, bus, ctxOf(h), { chunkSize: 200 })).rejects.toBe(full);
    expect(single).toBe(2);
    expect((await h.db.selectFrom('ops').select('id').execute()).length).toBe(opsBefore + 1);
  });

  it('tells a whole-run failure from a row refusal', () => {
    const status = evaluateLicence({ verification: null, nowMs: NOW });
    // Whole run: storage, by SQLite's words or its result code (extended codes too), or the licence.
    expect(stopsWholeMoveIn(new Error('database or disk is full'))).toBe(true);
    expect(stopsWholeMoveIn(new Error('disk I/O error'))).toBe(true);
    expect(stopsWholeMoveIn(new Error('SQLITE_IOERR: write failed'))).toBe(true);
    expect(stopsWholeMoveIn(Object.assign(new Error('write failed'), { errcode: 13 }))).toBe(true);
    expect(
      stopsWholeMoveIn(Object.assign(new Error('write failed'), { code: 10 | (4 << 8) })),
    ).toBe(true);
    expect(stopsWholeMoveIn(new LicenceBlockedError(status.state, status.message, status))).toBe(
      true,
    );
    // One row: a guard's refusal, a permission for one kind of change, a duplicate barcode.
    expect(stopsWholeMoveIn(new Error('Automatic batch ids are switched off'))).toBe(false);
    expect(
      stopsWholeMoveIn(new PermissionDeniedError('denied', 'Only the owner can change prices.')),
    ).toBe(false);
    expect(stopsWholeMoveIn(new Error('UNIQUE constraint failed: barcodes.code'))).toBe(false);
    expect(
      stopsWholeMoveIn(
        Object.assign(new Error('constraint failed'), { code: 'ERR_SQLITE_ERROR', errcode: 19 }),
      ),
    ).toBe(false);
    expect(stopsWholeMoveIn('database or disk is full')).toBe(false);
  });
});

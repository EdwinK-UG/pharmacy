import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { describe, expect, it } from 'vitest';
import {
  DOSAGE_FORMS,
  parseEmhsluCsv,
  parseNdaRegisterCsv,
  quickAddProduct,
  SEED_GENERICS,
  SEED_LOCATIONS,
  seedBaseCatalogue,
} from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { generateDemoCatalogueAndSales } from './demo-generator.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

async function createTestLedger() {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  return { db, executor };
}

describe('@dawa/core M04 Catalogue, Seeds, Importers & 2k/2yr Demo Generator', () => {
  const ctx: CommandContext = {
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId: 'dev-cat-1',
    actorUserId: 'usr-pharmacist',
    nowMs: 1_764_268_800_000,
  };

  it('seeds WHO INN generics and default locations through CommandBus with rebuild parity', async () => {
    const { db } = await createTestLedger();
    try {
      const bus = await CommandBus.open(db, 'dev-cat-1', 'unenforced');
      const seeded = await seedBaseCatalogue(bus, ctx);

      expect(seeded.genericsCount).toBe(SEED_GENERICS.length);
      expect(seeded.locationsCount).toBe(SEED_LOCATIONS.length);
      expect(DOSAGE_FORMS.length).toBeGreaterThanOrEqual(10);

      const generics = await db.selectFrom('generics').selectAll().orderBy('id', 'asc').execute();
      const locations = await db.selectFrom('locations').selectAll().orderBy('id', 'asc').execute();
      expect(generics.length).toBe(SEED_GENERICS.length);
      expect(locations.length).toBe(SEED_LOCATIONS.length);

      const pcm = generics.find((g) => g.id === 'gen-paracetamol');
      expect(pcm?.inn_name).toBe('Paracetamol');
      expect(JSON.parse(pcm?.synonyms ?? '[]')).toContain('pcm');

      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);

      await rebuildProjections(db);
      expect(await db.selectFrom('generics').selectAll().orderBy('id', 'asc').execute()).toEqual(
        generics,
      );
      expect(await db.selectFrom('locations').selectAll().orderBy('id', 'asc').execute()).toEqual(
        locations,
      );
    } finally {
      await db.destroy();
    }
  });

  it('quick-adds a product with multi-level units, barcodes, and suppliers (TIN optional)', async () => {
    const { db } = await createTestLedger();
    try {
      const bus = await CommandBus.open(db, 'dev-cat-1', 'unenforced');
      await bus.dispatch(
        {
          type: 'supplier.upserted',
          payload: {
            supplierId: 'sup-1',
            fields: {
              name: 'Kampala Wholesale Demo Ltd',
              tin: null, // TIN intentionally optional
              phone: '+256-414-000111',
              returnPolicyMonths: 6,
            },
          },
        },
        ctx,
      );

      const added = await quickAddProduct(
        bus,
        {
          productId: 'prod-panadol-extra',
          brandName: 'Panadol Extra',
          genericId: 'gen-paracetamol',
          strengthValue: '500',
          strengthUnit: 'mg',
          dosageForm: 'tablet',
          manufacturer: 'GSK',
          regClass: 'OTC',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
            {
              level: 'strip',
              name: 'Strip (10)',
              baseQty: 10,
              sellPriceUgx: 2500,
              splittable: true,
            },
            {
              level: 'box',
              name: 'Box (10x10)',
              baseQty: 100,
              sellPriceUgx: 23000,
              barcode: '6161100123456',
              splittable: true,
            },
          ],
          barcodes: [{ code: '6161100123456', symbology: 'EAN13', unitLevel: 'box' }],
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 100 },
      );

      expect(added.productId).toBe('prod-panadol-extra');
      expect(added.opsCount).toBe(5);

      const product = await db
        .selectFrom('products')
        .selectAll()
        .where('id', '=', 'prod-panadol-extra')
        .executeTakeFirstOrThrow();
      const units = await db
        .selectFrom('product_units')
        .selectAll()
        .where('product_id', '=', 'prod-panadol-extra')
        .orderBy('base_qty', 'asc')
        .execute();
      const barcodes = await db
        .selectFrom('product_barcodes')
        .selectAll()
        .where('product_id', '=', 'prod-panadol-extra')
        .execute();
      const supplier = await db
        .selectFrom('suppliers')
        .selectAll()
        .where('id', '=', 'sup-1')
        .executeTakeFirstOrThrow();

      expect(product.brand_name).toBe('Panadol Extra');
      expect(units.map((u) => [u.level, u.base_qty, u.sell_price])).toEqual([
        ['tablet', 1, 300],
        ['strip', 10, 2500],
        ['box', 100, 23000],
      ]);
      expect(barcodes[0]?.code).toBe('6161100123456');
      expect(supplier.tin).toBeNull();

      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
      await rebuildProjections(db);
      expect(
        await db
          .selectFrom('product_units')
          .selectAll()
          .where('product_id', '=', 'prod-panadol-extra')
          .orderBy('base_qty', 'asc')
          .execute(),
      ).toEqual(units);
    } finally {
      await db.destroy();
    }
  });

  it('parses EMHSLU and NDA register CSV stubs with flexible headers and warnings', () => {
    const emhsluCsv = [
      'INN Name,Formulation,Strength,Level of Care,Class',
      'Paracetamol,Tablet,500 mg,HC2,OTC',
      '"Amoxicillin, Clavulanic Acid",Tablet,625 mg,HC3,Class B',
      ',Syrup,100 mg/5ml,HC2,OTC',
    ].join('\n');

    const emhslu = parseEmhsluCsv(emhsluCsv);
    expect(emhslu.rows).toHaveLength(2);
    expect(emhslu.warnings).toHaveLength(1);
    expect(emhslu.rows[0]).toMatchObject({
      innName: 'Paracetamol',
      dosageForm: 'Tablet',
      strength: '500 mg',
      levelOfCare: 'HC2',
      regClass: 'OTC',
    });
    expect(emhslu.rows[1]).toMatchObject({
      innName: 'Amoxicillin, Clavulanic Acid',
      regClass: 'ClassB',
    });

    const ndaCsv = [
      'Registration No,Trade Name,Generic Name,Strength,Form,Manufacturer,Classification',
      'NDA/MAL/HDP/0001,Coartem 20/120,Artemether + Lumefantrine,20mg/120mg,Tablet,"Novartis Pharma, AG",Class C',
      'NDA/MAL/HDP/0002,Tramal 50,Tramadol,50mg,Capsule,Grunenthal,Controlled',
    ].join('\n');

    const nda = parseNdaRegisterCsv(ndaCsv);
    expect(nda.rows).toHaveLength(2);
    expect(nda.warnings).toHaveLength(0);
    expect(nda.rows[0]).toMatchObject({
      ndaRegNo: 'NDA/MAL/HDP/0001',
      brandName: 'Coartem 20/120',
      manufacturer: 'Novartis Pharma, AG',
      regClass: 'ClassC',
    });
    expect(nda.rows[1]?.regClass).toBe('Controlled');
  });

  it('can add sold-out older deliveries per product, as a pharmacy trading for years has (R3 T2)', async () => {
    const { db } = await createTestLedger();
    try {
      const summary = await generateDemoCatalogueAndSales(db, {
        productCount: 20,
        daysOfSales: 10,
        salesPerDay: 2,
        soldOutBatchesPerProduct: 3,
      });
      expect(summary.batches).toBe(80);
      const rows = await db
        .selectFrom('batches as b')
        .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
        .select(['b.id', 's.qty_base'])
        .execute();
      expect(rows).toHaveLength(80);
      const history = rows.filter((r) => /-h\d$/.test(r.id));
      expect(history).toHaveLength(60);
      expect(history.every((r) => (r.qty_base ?? 0) === 0)).toBe(true);
      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it('generates a deterministic 2,000-product and 2-year sales demo ledger that passes full integrity checks', async () => {
    const { db } = await createTestLedger();
    try {
      const summary = await generateDemoCatalogueAndSales(db, {
        productCount: 2000,
        daysOfSales: 730,
        salesPerDay: 5,
        seed: 20260418,
      });

      expect(summary.products).toBe(2000);
      expect(summary.batches).toBe(2000);
      expect(summary.barcodes).toBe(2000);
      expect(summary.sales).toBeGreaterThanOrEqual(3000);

      const prodCount = await db
        .selectFrom('products')
        .select(({ fn }) => fn.countAll<number>().as('c'))
        .executeTakeFirstOrThrow();
      const salesCount = await db
        .selectFrom('sales')
        .select(({ fn }) => fn.countAll<number>().as('c'))
        .executeTakeFirstOrThrow();
      expect(Number(prodCount.c)).toBe(2000);
      expect(Number(salesCount.c)).toBe(summary.sales);

      const integrity = await verifyLedgerIntegrity(db);
      expect(integrity.valid).toBe(true);
      expect(integrity.hashChainErrors).toEqual([]);
      expect(integrity.stockMismatches).toEqual([]);
      expect(integrity.checkedOps).toBe(summary.totalOps);
    } finally {
      await db.destroy();
    }
  }, 60_000);
});

import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  demoBarcode,
  selectAllDemoProducts,
  selectDemoProducts,
  type DemoProductSpec,
} from './demo-catalogue.js';
import { generateDemoCatalogueAndSales } from './demo-generator.js';
import { decodeNdaDictionary, type NdaDictionaryFile, type NdaEntry } from './nda-dictionary.js';
import { NO_EXPIRY_DATE } from './product-kind.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

const here = dirname(fileURLToPath(import.meta.url));
const path = join(here, '../../../apps/web/src/reference/nda-dictionary.json');
const have = existsSync(path);
const entries: NdaEntry[] = have
  ? decodeNdaDictionary(JSON.parse(readFileSync(path, 'utf8')) as NdaDictionaryFile)
  : [];

const nda = (s: DemoProductSpec): NdaEntry | null => (s.kind === 'nda' ? s.entry : null);

describe.skipIf(!have)('demo data from real NDA identities', () => {
  it('picks deterministically, essentials first, only current human + a few herbal + a few non-drug items', () => {
    const a = selectDemoProducts(entries, 500, { seed: 1 });
    const b = selectDemoProducts(entries, 500, { seed: 1 });
    expect(a.map((s) => (s.kind === 'nda' ? s.entry.nda : s.item.id))).toEqual(
      b.map((s) => (s.kind === 'nda' ? s.entry.nda : s.item.id)),
    );
    expect(a).toHaveLength(500);
    const picked = a.map(nda).filter((e): e is NdaEntry => e !== null);
    const ids = picked.map((e) => e.nda);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of picked) {
      expect(e.inCurrentRegister, e.nda).toBe(true);
      expect(['nda_human', 'nda_herbal']).toContain(e.source);
      expect(e.packs.length, e.nda).toBeGreaterThan(0);
    }
    const herbal = picked.filter((e) => e.source === 'nda_herbal').length;
    const nonDrug = a.filter((s) => s.kind === 'non_drug').length;
    expect(herbal).toBeGreaterThan(0);
    expect(herbal).toBeLessThanOrEqual(15);
    expect(nonDrug).toBeGreaterThanOrEqual(5);
    expect(nonDrug).toBeLessThanOrEqual(12);
    // The first ones are the essentials the app knows, each generic in turn.
    const head = picked.slice(0, 40).map((e) => e.genericId);
    for (const g of [
      'gen-paracetamol',
      'gen-amoxicillin',
      'gen-artemether-lumefantrine',
      'gen-metformin',
    ]) {
      expect(head, g).toContain(g);
    }
    // A different seed picks differently.
    const c = selectDemoProducts(entries, 500, { seed: 2 });
    expect(c.map((s) => (s.kind === 'nda' ? s.entry.nda : s.item.id))).not.toEqual(
      a.map((s) => (s.kind === 'nda' ? s.entry.nda : s.item.id)),
    );
  });

  it('gives the full count for both sample sizes', () => {
    expect(selectDemoProducts(entries, 500)).toHaveLength(500);
    expect(selectDemoProducts(entries, 2000)).toHaveLength(2000);
  });

  it('is shorter, never padded, unless a scale test asks to repeat', () => {
    const all = selectDemoProducts(entries, 50_000);
    expect(all.length).toBeLessThan(3000);
    const scale = selectDemoProducts(entries, 5000, { repeat: true });
    expect(scale).toHaveLength(5000);
    expect(scale.some((s) => s.variant > 0)).toBe(true);
  });

  it('in-store barcodes are in the 20 to 29 range, valid and unique', () => {
    const codes = new Set<string>();
    for (let i = 1; i <= 2000; i++) {
      const c = demoBarcode(i);
      expect(c).toMatch(/^29\d{11}$/);
      let sum = 0;
      for (let k = 0; k < 12; k++) sum += (k % 2 === 0 ? 1 : 3) * Number(c[k]);
      expect(Number(c[12])).toBe((10 - (sum % 10)) % 10);
      codes.add(c);
    }
    expect(codes.size).toBe(2000);
  });

  it('generates a valid ledger whose products are the register products, with demo numbers', async () => {
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    await runLedgerMigrations(db);
    const catalogue = selectDemoProducts(entries, 300, { seed: 9 });
    const summary = await generateDemoCatalogueAndSales(db, {
      catalogue,
      daysOfSales: 14,
      salesPerDay: 6,
      seed: 9,
    });
    expect(summary.products).toBe(300);
    expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
    await rebuildProjections(db);
    expect((await verifyLedgerIntegrity(db)).valid).toBe(true);

    const products = await db.selectFrom('products').selectAll().execute();
    expect(products).toHaveLength(300);
    const real = new Map(entries.map((e) => [e.nda, e]));
    for (const p of products) {
      if (p.kind === 'medicine') {
        const e = real.get(p.nda_reg_no ?? '');
        expect(e, p.id).toBeDefined();
        expect(p.brand_name).toBe(e?.brand);
        expect(p.manufacturer).toBe(e?.manufacturer);
        expect(p.dosage_form).toBe(e?.form);
      } else {
        expect(p.reg_class).toBe('Unclassified');
        expect(p.generic_id).toBeNull();
        expect(p.strength_value).toBeNull();
      }
      // No invented brand, as the old generator wrote them.
      expect(p.brand_name).not.toMatch(/^(Kampa|Med|Vita|Bio|Afri|Nile)[A-Z][a-z]+ \d+$/);
    }

    // Batches are obviously demo, expiry-less only for non-medicines, never a manufacturer GTIN.
    const batches = await db.selectFrom('batches').selectAll().execute();
    const kindOf = new Map(products.map((p) => [p.id, p.kind]));
    for (const b of batches) {
      expect(b.batch_no).toMatch(/^DEMO-\d{5}-A$/);
      expect(b.gtin).toBeNull();
      if (b.expiry_date === NO_EXPIRY_DATE) expect(kindOf.get(b.product_id)).not.toBe('medicine');
      else expect(kindOf.get(b.product_id)).toBe('medicine');
    }

    // Barcodes: in-store range only; a unit price is the base price times its quantity; sells above cost.
    const barcodes = await db.selectFrom('product_barcodes').select('code').execute();
    expect(barcodes.length).toBeGreaterThan(250);
    for (const b of barcodes) expect(b.code).toMatch(/^29\d{11}$/);
    expect(new Set(barcodes.map((b) => b.code)).size).toBe(barcodes.length);
    const units = await db.selectFrom('product_units').selectAll().execute();
    const costs = new Map(batches.map((b) => [b.product_id, b.cost_per_base_unit]));
    const byProduct = new Map<string, typeof units>();
    for (const u of units) byProduct.set(u.product_id, [...(byProduct.get(u.product_id) ?? []), u]);
    for (const [id, us] of byProduct) {
      const baseUnit = us.find((u) => u.base_qty === 1);
      expect(baseUnit, id).toBeDefined();
      for (const u of us)
        expect(u.sell_price, `${id} ${u.level}`).toBe((baseUnit?.sell_price ?? 0) * u.base_qty);
      expect(baseUnit?.sell_price ?? 0, id).toBeGreaterThan(costs.get(id) ?? 0);
    }
    expect(summary.sales).toBeGreaterThan(30);
  }, 30_000);
});

describe.skipIf(!have)('the whole-dictionary sample set (P1c)', () => {
  const key = (s: DemoProductSpec) => (s.kind === 'nda' ? s.entry.nda : s.item.id);

  it('holds every usable entry once (2024-only and herbal included), deterministically, best-sellers first', () => {
    const { specs, bestSellers } = selectAllDemoProducts(entries);
    expect(selectAllDemoProducts(entries).specs.map(key)).toEqual(specs.map(key));
    const ndas = specs.map(nda).filter((e): e is NdaEntry => e !== null);
    const usable = entries.filter((e) => e.packs.length > 0 && e.brand);
    expect(ndas).toHaveLength(usable.length);
    expect(new Set(ndas.map((e) => e.nda)).size).toBe(ndas.length);
    expect(ndas.some((e) => !e.inCurrentRegister)).toBe(true);
    expect(ndas.some((e) => e.source === 'nda_herbal')).toBe(true);
    expect(ndas.some((e) => e.source === 'nda_local_herbal')).toBe(true);
    expect(specs.some((s) => s.kind === 'non_drug')).toBe(true);
    // The product owner's example: Panadol Extra exists only in the 2024 register, and is first in line.
    const headBrands = specs
      .slice(0, bestSellers)
      .map(nda)
      .filter((e): e is NdaEntry => e !== null)
      .map((e) => e.brand);
    expect(headBrands.some((b) => /^panadol extra/i.test(b))).toBe(true);
    expect(headBrands.some((b) => /^coartem/i.test(b))).toBe(true);
  });

  it('loads as a valid ledger, sells only from the pool, and rebuilds identically', async () => {
    const { specs } = selectAllDemoProducts(entries);
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    await runLedgerMigrations(db);
    const sample = specs.slice(0, 120);
    let last = 0;
    const s = await generateDemoCatalogueAndSales(db, {
      catalogue: sample,
      daysOfSales: 10,
      salesPerDay: 5,
      salesPoolSize: 20,
      onProgress: (d) => (last = d),
    });
    expect(last).toBe(120);
    expect(s.products).toBe(120);
    const sold = await db.selectFrom('sale_lines').select('product_id').distinct().execute();
    expect(sold.length).toBeGreaterThan(0);
    expect(sold.length).toBeLessThanOrEqual(20);
    expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
    const before = await db.selectFrom('stock_levels').selectAll().orderBy('batch_id').execute();
    await rebuildProjections(db);
    expect(await db.selectFrom('stock_levels').selectAll().orderBy('batch_id').execute()).toEqual(
      before,
    );
    await db.destroy();
  });
});

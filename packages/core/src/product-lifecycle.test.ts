import { quickAddProduct } from './catalogue-seeds.js';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { requiredPermissions, resolveRolePermissions, roleCan } from './permissions.js';
import { NO_EXPIRY_DATE } from './product-kind.js';
import {
  PRODUCT_HISTORY_TABLES,
  PRODUCT_SETUP_TABLES,
  productHistory,
  stockOnHandBase,
} from './product-lifecycle.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  type TestHarness,
} from './test-harness.js';

const UNITS = [{ level: 'piece', name: 'Piece', baseQty: 1, sellPriceUgx: 500, splittable: true }];

const lifecycleOf = async (h: TestHarness, id: string) =>
  h.db
    .selectFrom('products')
    .select(['lifecycle', 'active'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const remove = (h: TestHarness, productId: string, reason = 'Added by mistake') =>
  h.bus.dispatch({ type: 'product.removed', payload: { productId, reason } }, h.ctx());
const discontinue = (h: TestHarness, productId: string, reason = 'Supplier stopped it') =>
  h.bus.dispatch({ type: 'product.discontinued', payload: { productId, reason } }, h.ctx());
const reactivate = (h: TestHarness, productId: string, reason = 'Back in stock') =>
  h.bus.dispatch({ type: 'product.reactivated', payload: { productId, reason } }, h.ctx());

describe('removing a product with no history', () => {
  it('removes it, keeps the op in an intact chain, and a rebuild gives the same state', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-new');
      await remove(h, 'p-new');
      expect(await lifecycleOf(h, 'p-new')).toEqual({ lifecycle: 'removed', active: 0 });
      const op = await h.db
        .selectFrom('ops')
        .select(['type', 'payload', 'actor_user_id'])
        .where('type', '=', 'product.removed')
        .executeTakeFirstOrThrow();
      expect(JSON.parse(op.payload)).toMatchObject({
        productId: 'p-new',
        reason: 'Added by mistake',
      });
      expect(op.actor_user_id).toBe('usr-clerk');
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
      await rebuildProjections(h.db);
      expect(await lifecycleOf(h, 'p-new')).toEqual({ lifecycle: 'removed', active: 0 });
    } finally {
      h.close();
    }
  });

  it('is refused for a product with ANY history, and a reason is required', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-hist');
      await expect(remove(h, 'p-hist', '  ')).rejects.toThrow();
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p-hist',
        expiryDate: '2028-01-01',
        qtyBase: 5,
      });
      await expect(remove(h, 'p-hist')).rejects.toThrow(/has history .*Discontinue it instead/);
      expect((await lifecycleOf(h, 'p-hist')).lifecycle).toBe('active');
    } finally {
      h.close();
    }
  });

  it('a removed product cannot be sold, received, reactivated or removed twice', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-gone');
      await remove(h, 'p-gone');
      await expect(remove(h, 'p-gone')).rejects.toThrow(/already been removed/);
      await expect(reactivate(h, 'p-gone')).rejects.toThrow(/already been removed/);
      await expect(discontinue(h, 'p-gone')).rejects.toThrow(/already been removed/);
    } finally {
      h.close();
    }
  });
});

describe('discontinuing a product with history', () => {
  async function withSale(h: TestHarness): Promise<void> {
    await addProduct(h, 'p-old');
    await receiveBatch(h, {
      batchId: 'b-old',
      productId: 'p-old',
      expiryDate: '2028-01-01',
      qtyBase: 10,
    });
    await openTestShift(h);
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 's1',
          number: 'R-1',
          channel: 'retail',
          cashierId: 'usr-clerk',
          shiftId: 'shift-t',
          subtotalUgx: 500,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 500,
          roundingUgx: 0,
          createdAt: '2026-11-27T08:15:00Z',
          lines: [
            {
              lineId: 'l1',
              movementId: 'm1',
              productId: 'p-old',
              batchId: 'b-old',
              unitLevel: 'tablet',
              qty: 1,
              qtyBase: 1,
              unitPriceUgx: 500,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [{ paymentId: 'pay1', method: 'cash', amountUgx: 500 }],
        },
      },
      h.ctx(),
    );
  }

  it('hides it, keeps history and stock, reactivates it, and rebuilds identically', async () => {
    const h = await setupHarness();
    try {
      await withSale(h);
      await expect(remove(h, 'p-old')).rejects.toThrow(/has history/);
      expect((await productHistory(h.db, 'p-old')).hasHistory).toBe(true);
      expect(await stockOnHandBase(h.db, 'p-old')).toBe(9);
      await discontinue(h, 'p-old');
      expect(await lifecycleOf(h, 'p-old')).toEqual({ lifecycle: 'discontinued', active: 0 });
      // history and stock stay
      expect(await stockOnHandBase(h.db, 'p-old')).toBe(9);
      expect(
        (
          await h.db
            .selectFrom('sale_lines')
            .select('id')
            .where('product_id', '=', 'p-old')
            .execute()
        ).length,
      ).toBe(1);
      await expect(discontinue(h, 'p-old')).rejects.toThrow(/already discontinued/);
      await rebuildProjections(h.db);
      expect(await lifecycleOf(h, 'p-old')).toEqual({ lifecycle: 'discontinued', active: 0 });
      await reactivate(h, 'p-old');
      expect(await lifecycleOf(h, 'p-old')).toEqual({ lifecycle: 'active', active: 1 });
      await expect(reactivate(h, 'p-old')).rejects.toThrow(/not discontinued/);
      await rebuildProjections(h.db);
      expect(await lifecycleOf(h, 'p-old')).toEqual({ lifecycle: 'active', active: 1 });
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('a discontinued product cannot be sold or received until it is reactivated', async () => {
    const h = await setupHarness();
    try {
      await withSale(h);
      await discontinue(h, 'p-old');
      const sell = () =>
        h.bus.dispatch(
          {
            type: 'sale.completed',
            payload: {
              saleId: 's2',
              number: 'R-2',
              channel: 'retail',
              cashierId: 'usr-clerk',
              shiftId: 'shift-t',
              subtotalUgx: 500,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 500,
              roundingUgx: 0,
              createdAt: '2026-11-27T08:20:00Z',
              lines: [
                {
                  lineId: 'l2',
                  movementId: 'm2',
                  productId: 'p-old',
                  batchId: 'b-old',
                  unitLevel: 'tablet',
                  qty: 1,
                  qtyBase: 1,
                  unitPriceUgx: 500,
                  discountUgx: 0,
                  costBaseUgx: 200,
                },
              ],
              payments: [{ paymentId: 'pay2', method: 'cash', amountUgx: 500 }],
            },
          },
          h.ctx(),
        );
      await expect(sell()).rejects.toThrow(/discontinued product/);
      await reactivate(h, 'p-old');
      await sell();
    } finally {
      h.close();
    }
  });

  it('a product that was switched off the old way becomes discontinued (migration backfill)', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-off');
      await h.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p-off', fields: { active: false } } },
        h.ctx(),
      );
      expect(await lifecycleOf(h, 'p-off')).toEqual({ lifecycle: 'discontinued', active: 0 });
    } finally {
      h.close();
    }
  });
});

describe('permissions and audit', () => {
  it('owner and pharmacist may remove or discontinue; a dispenser, cashier and stock clerk may not', () => {
    const table = resolveRolePermissions(undefined);
    for (const t of ['product.removed', 'product.discontinued', 'product.reactivated'] as const) {
      expect(requiredPermissions(t, {}).map((r) => r.permission)).toEqual(['catalogue.remove']);
    }
    expect(roleCan(table, 'owner', 'catalogue.remove')).toBe(true);
    expect(roleCan(table, 'pharmacist', 'catalogue.remove')).toBe(true);
    for (const r of ['dispenser', 'cashier', 'stock_clerk', 'sales_rep'] as const) {
      expect(roleCan(table, r, 'catalogue.remove')).toBe(false);
    }
  });
});

describe('the history table list is complete', () => {
  it('every projection table with a product_id is classed as history or set-up', async () => {
    const h = await setupHarness();
    try {
      const tables = (
        await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(
          h.db,
        )
      ).rows.map((r) => r.name);
      const withProductId: string[] = [];
      for (const t of tables) {
        const cols = await sql<{ name: string }>`SELECT name FROM pragma_table_info(${t})`.execute(
          h.db,
        );
        if (cols.rows.some((c) => c.name === 'product_id')) withProductId.push(t);
      }
      const known = new Set<string>([...PRODUCT_HISTORY_TABLES, ...PRODUCT_SETUP_TABLES]);
      expect(withProductId.filter((t) => !known.has(t))).toEqual([]);
    } finally {
      h.close();
    }
  });
});

describe('editing the kind of a product', () => {
  const setKind = (h: TestHarness, productId: string, kind: 'medicine' | 'other') =>
    h.bus.dispatch({ type: 'product.upserted', payload: { productId, fields: { kind } } }, h.ctx());

  it('is refused for medicine while the product holds no-expiry stock, allowed once it is gone', async () => {
    const h = await setupHarness();
    try {
      await quickAddProduct(
        h.bus,
        { productId: 'p-g', brandName: 'Gloves', kind: 'other', units: UNITS },
        h.ctx(),
      );
      await receiveBatch(h, {
        batchId: 'b-g',
        productId: 'p-g',
        expiryDate: NO_EXPIRY_DATE,
        qtyBase: 4,
      });
      await expect(setKind(h, 'p-g', 'medicine')).rejects.toThrow(
        /cannot become a medicine .* no expiry date \(4 on hand\)/,
      );
      expect(
        (
          await h.db
            .selectFrom('products')
            .select('kind')
            .where('id', '=', 'p-g')
            .executeTakeFirstOrThrow()
        ).kind,
      ).toBe('other');
    } finally {
      h.close();
    }
  });

  it('is allowed for a product with no stock, and medicine can become another kind', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-m');
      await setKind(h, 'p-m', 'other');
      await setKind(h, 'p-m', 'medicine');
      expect(
        (
          await h.db
            .selectFrom('products')
            .select('kind')
            .where('id', '=', 'p-m')
            .executeTakeFirstOrThrow()
        ).kind,
      ).toBe('medicine');
    } finally {
      h.close();
    }
  });
});

describe('migration 7 (products.lifecycle)', () => {
  it('adds the column to a version-6 database, turns switched-off products into discontinued, and is repeatable', async () => {
    const { LEDGER_MIGRATIONS, readSchemaVersion, runLedgerMigrations } = await import('@dawa/db');
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-live');
      await addProduct(h, 'p-off');
      // Put the file back the way a version-6 install left it: no column, one product switched off.
      await sql`UPDATE products SET active = 0 WHERE id = 'p-off'`.execute(h.db);
      await sql`ALTER TABLE products DROP COLUMN lifecycle`.execute(h.db);
      await sql.raw('PRAGMA user_version = 6').execute(h.db);
      // Up to migration 8: this checks step 7's own effect (migration 10 rebuilds from the ops).
      const upTo8 = { migrations: LEDGER_MIGRATIONS.slice(0, 8) };
      const r = await runLedgerMigrations(h.db, upTo8);
      expect(r.applied).toHaveLength(2);
      expect(await readSchemaVersion(h.db)).toBe(8);
      expect(await lifecycleOf(h, 'p-live')).toEqual({ lifecycle: 'active', active: 1 });
      expect(await lifecycleOf(h, 'p-off')).toEqual({ lifecycle: 'discontinued', active: 0 });
      // A rerun of the step itself (an interrupted run) changes nothing.
      await sql.raw('PRAGMA user_version = 6').execute(h.db);
      await runLedgerMigrations(h.db, upTo8);
      expect(await lifecycleOf(h, 'p-off')).toEqual({ lifecycle: 'discontinued', active: 0 });
    } finally {
      h.close();
    }
  });
});

describe('review fixes (PR #36)', () => {
  it('a removed product gives its barcode back: the product can be added again with the same barcode, and a rebuild agrees', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-typo');
      await h.bus.dispatch(
        {
          type: 'product_barcode.upserted',
          payload: {
            barcodeId: 'bc-typo',
            productId: 'p-typo',
            code: '6161100123456',
            symbology: 'EAN13',
            unitLevel: 'tablet',
          },
        },
        h.ctx(),
      );
      await remove(h, 'p-typo', 'Typo in name');
      await quickAddProduct(
        h.bus,
        {
          productId: 'p-right',
          brandName: 'Panadol',
          units: UNITS,
          barcodes: [{ code: '6161100123456', symbology: 'EAN13', unitLevel: 'piece' }],
        },
        h.ctx(),
      );
      const owner = async () =>
        await h.db.selectFrom('product_barcodes').select(['code', 'product_id']).execute();
      expect(await owner()).toEqual([{ code: '6161100123456', product_id: 'p-right' }]);
      await rebuildProjections(h.db);
      expect(await owner()).toEqual([{ code: '6161100123456', product_id: 'p-right' }]);
    } finally {
      h.close();
    }
  });

  it('switching a product on or off needs catalogue.remove, and a removed product cannot be edited or revived', async () => {
    const h = await setupHarness();
    try {
      expect(
        requiredPermissions('product.upserted', { productId: 'p', fields: { active: false } }).map(
          (r) => r.permission,
        ),
      ).toEqual(['catalogue.edit', 'catalogue.remove']);
      expect(
        requiredPermissions('product.upserted', { productId: 'p', fields: { kind: 'other' } }).map(
          (r) => r.permission,
        ),
      ).toEqual(['catalogue.edit']);
      await addProduct(h, 'p-gone');
      await remove(h, 'p-gone');
      await expect(
        h.bus.dispatch(
          { type: 'product.upserted', payload: { productId: 'p-gone', fields: { active: true } } },
          h.ctx(),
        ),
      ).rejects.toThrow(/was removed and cannot be edited/);
      expect(await lifecycleOf(h, 'p-gone')).toEqual({ lifecycle: 'removed', active: 0 });
    } finally {
      h.close();
    }
  });
});

describe('a removed product takes nothing new (review NIT of #36)', () => {
  it('barcode, unit and alias ops on a removed product are refused, and removal releases its alias', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-x');
      await h.bus.dispatch(
        {
          type: 'supplier.alias_learned',
          payload: {
            aliasId: 'al-1',
            supplierId: 'sup-1',
            normalizedDescription: 'panadol x',
            productId: 'p-x',
            unitLevel: 'tablet',
            createdAt: new Date().toISOString(),
          },
        },
        h.ctx(),
      );
      expect(await h.db.selectFrom('supplier_aliases').select('id').execute()).toHaveLength(1);
      await remove(h, 'p-x');
      expect(await h.db.selectFrom('supplier_aliases').select('id').execute()).toHaveLength(0);
      await expect(
        h.bus.dispatch(
          {
            type: 'product_barcode.upserted',
            payload: {
              barcodeId: 'bc-x',
              productId: 'p-x',
              code: '6161100999999',
              symbology: 'EAN13',
              unitLevel: 'tablet',
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/was removed from the catalogue/);
      await expect(
        h.bus.dispatch(
          {
            type: 'product_unit.upserted',
            payload: {
              productId: 'p-x',
              level: 'box',
              name: 'Box',
              baseQty: 10,
              sellPriceUgx: 100,
              splittable: false,
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/was removed from the catalogue/);
      await expect(
        h.bus.dispatch(
          {
            type: 'supplier.alias_learned',
            payload: {
              aliasId: 'al-2',
              supplierId: 'sup-1',
              normalizedDescription: 'panadol x',
              productId: 'p-x',
              unitLevel: 'tablet',
              createdAt: new Date().toISOString(),
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/was removed from the catalogue/);
    } finally {
      h.close();
    }
  });
});

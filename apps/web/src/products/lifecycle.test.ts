/**
 * R1-S3: a medicine that came in with no class can be given one in Edit product, and a set class
 * can be changed (by an owner or a pharmacist: the command bus checks). Made-up data.
 */
import { CommandBus, quickAddProduct } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ledger: null as null | { db: unknown; bus: unknown; deviceId: string },
}));
vi.mock('../db/client.js', () => ({ getAppLedger: () => Promise.resolve(h.ledger) }));
vi.mock('../auth/session.js', () => ({ actorId: () => 'usr-owner' }));

const { loadProductEditInfo, setProductClass } = await import('./lifecycle.js');

beforeEach(async () => {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-class', 'unenforced');
  h.ledger = { db, bus, deviceId: 'dev-class' };
  await quickAddProduct(
    bus,
    {
      productId: 'prod-unclassified',
      brandName: 'Zentamol 500mg',
      regClass: 'Unclassified',
      units: [{ level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true }],
    },
    { tenantId: 'ten-local', branchId: 'br-main', deviceId: 'dev-class', actorUserId: 'usr-owner' },
  );
});

describe('Edit product: medicine class', () => {
  it('gives a medicine with no class its class, marking a Controlled Drug as controlled', async () => {
    expect(await loadProductEditInfo('prod-unclassified')).toMatchObject({
      regClass: 'Unclassified',
    });
    await setProductClass('prod-unclassified', 'Controlled');
    const db = h.ledger?.db as ReturnType<typeof createDawaDb<LedgerDatabase>>;
    expect(
      await db
        .selectFrom('products')
        .select(['reg_class', 'is_controlled', 'brand_name'])
        .where('id', '=', 'prod-unclassified')
        .executeTakeFirstOrThrow(),
    ).toEqual({ reg_class: 'Controlled', is_controlled: 1, brand_name: 'Zentamol 500mg' });
    expect(await loadProductEditInfo('prod-unclassified')).toMatchObject({
      regClass: 'Controlled',
    });
  });

  it('changes a class that is already set (who may is checked by the command bus)', async () => {
    await setProductClass('prod-unclassified', 'Controlled');
    await setProductClass('prod-unclassified', 'ClassB');
    // The same class again writes nothing.
    await setProductClass('prod-unclassified', 'ClassB');
    const db = h.ledger?.db as ReturnType<typeof createDawaDb<LedgerDatabase>>;
    expect(
      await db
        .selectFrom('products')
        .select(['reg_class', 'is_controlled'])
        .where('id', '=', 'prod-unclassified')
        .executeTakeFirstOrThrow(),
    ).toEqual({ reg_class: 'ClassB', is_controlled: 0 });
    const classOps = await db
      .selectFrom('ops')
      .select('payload')
      .where('type', '=', 'product.upserted')
      .execute();
    expect(classOps.filter((o) => o.payload.includes('"regClass":"ClassB"'))).toHaveLength(1);
  });
});

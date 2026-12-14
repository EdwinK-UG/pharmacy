import { afterEach, describe, expect, it } from 'vitest';
import type { LedgerCommand } from './command-bus.js';
import { listAuditEntries } from './audit.js';
import { buildUserCreatedPayload } from './auth.js';
import { LOCKED_CREDENTIAL_HASH } from './credentials.js';
import { buildStartOverSnapshot } from './start-over.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  type TestHarness,
} from './test-harness.js';

const ledgers: TestHarness[] = [];
afterEach(() => {
  for (const h of ledgers.splice(0)) h.close();
});
const deviceId = 'till-reset-fixture';
const owner = 'owner-reset-fixture';
const pin = '4782';
const at = '2026-12-07T08:00:00.000Z';
const audit = {
  resetId: 'reset-fixture',
  ownerName: 'Test Owner',
  at,
  backupChecksum: 'none (test)',
};

async function ledger() {
  const h = await setupHarness(deviceId);
  ledgers.push(h);
  return h;
}

async function seeded() {
  const h = await ledger();
  async function run(cmd: LedgerCommand) {
    await h.bus.dispatch(cmd, h.ctx({ actorUserId: owner }));
  }
  await run({
    type: 'licence.installed',
    payload: {
      licenceJson: JSON.stringify({ licenceId: 'lic-fixture', revision: 2 }),
      installedAt: at,
    },
  });
  await run({
    type: 'eula.accepted',
    payload: {
      eulaVersion: 'fixture',
      textHash: `sha256:${'a'.repeat(64)}`,
      licenceId: 'lic-fixture',
      acceptedAt: at,
      acceptedByName: 'Test Owner',
    },
  });
  const cheap = { N: 1024, r: 8, p: 1 };
  const own = await buildUserCreatedPayload(
    {
      userId: owner,
      displayName: 'Test Owner',
      role: 'owner',
      pin,
      password: 'fixture-only-password',
      createdAt: at,
    },
    { pin: cheap, password: cheap },
  );
  const staff = await buildUserCreatedPayload(
    {
      userId: 'fixture-clerk',
      displayName: 'Test Clerk',
      role: 'stock_clerk',
      pin: '5681',
      createdAt: at,
    },
    { pin: cheap },
  );
  await run({ type: 'user.created', payload: own });
  await run({ type: 'user.created', payload: staff });
  await run({
    type: 'role.permissions_set',
    payload: { role: 'stock_clerk', allow: ['stock.adjust'], request: [] },
  });
  const ownHarness = { ...h, ctx: () => h.ctx({ actorUserId: owner }) };
  await addProduct(ownHarness, 'p-stock', { brandName: 'Juniper Test Tablets' });
  await addProduct(ownHarness, 'p-discontinued', { brandName: 'Juniper Test Cream' });
  await run({
    type: 'generic.upserted',
    payload: {
      genericId: 'g-fixture',
      fields: { innName: 'Test generic', synonyms: ['Test alias'] },
    },
  });
  await run({
    type: 'product.upserted',
    payload: { productId: 'p-stock', fields: { genericId: 'g-fixture', coldChain: true } },
  });
  await run({
    type: 'product_barcode.upserted',
    payload: {
      barcodeId: 'bc-fixture',
      code: '123-TEST',
      symbology: 'CUSTOM',
      productId: 'p-stock',
      unitLevel: 'tablet',
    },
  });
  await receiveBatch(ownHarness, {
    batchId: 'b-sell',
    productId: 'p-stock',
    expiryDate: '2029-01-31',
    qtyBase: 12,
  });
  await receiveBatch(ownHarness, {
    batchId: 'b-keep',
    productId: 'p-discontinued',
    expiryDate: '2029-01-31',
    qtyBase: 12,
  });
  await run({
    type: 'product.discontinued',
    payload: { productId: 'p-discontinued', reason: 'Fixture discontinued' },
  });
  await run({
    type: 'supplier.upserted',
    payload: { supplierId: 'supplier-fixture', fields: { name: 'Juniper Test Supplier' } },
  });
  await run({
    type: 'location.upserted',
    payload: {
      locationId: 'loc-fixture',
      fields: { branchId: 'br-main', code: 'S1', name: 'Test shelf', kind: 'shelf' },
    },
  });
  await run({
    type: 'supplier.alias_learned',
    payload: {
      aliasId: 'alias-fixture',
      supplierId: 'supplier-fixture',
      normalizedDescription: 'fixture product',
      productId: 'p-stock',
      unitLevel: 'tablet',
      createdAt: at,
    },
  });
  await run({
    type: 'supplier.template_saved',
    payload: {
      templateId: 'template-fixture',
      supplierId: 'supplier-fixture',
      name: 'Test template',
      sourceKind: 'csv',
      columnMapJson: '{}',
      updatedAt: at,
    },
  });
  await run({ type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 20 } });
  await run({
    type: 'price_list.upserted',
    payload: { priceListId: 'price-fixture', fields: { name: 'Test prices', kind: 'contract' } },
  });
  await run({
    type: 'price_list_item.set',
    payload: {
      priceListId: 'price-fixture',
      productId: 'p-stock',
      unitLevel: 'tablet',
      minQty: 2,
      priceUgx: 325,
    },
  });
  await run({
    type: 'customer.upserted',
    payload: {
      customerId: 'customer-fixture',
      createdAt: at,
      fields: { name: 'Test customer', creditLimitUgx: 40000, priceListId: 'price-fixture' },
    },
  });
  await run({
    type: 'alert_rule.set',
    payload: {
      kind: 'stock',
      scopeType: 'product',
      active: true,
      scopeId: 'p-stock',
      params: { minQty: 3, unitLevel: 'tablet' },
    },
  });
  await run({
    type: 'notification_pref.set',
    payload: {
      userId: owner,
      alertType: '*',
      prefs: {
        channels: ['in_app'],
        delivery: 'immediate',
        digestTime: '06:00',
        digestWeekday: 1,
        quietStart: null,
        quietEnd: null,
        quietAllowCritical: true,
        minSeverity: 'warning',
        emailAddress: null,
      },
    },
  });
  await run({
    type: 'patient.upserted',
    payload: { patientId: 'patient-fixture', createdAt: at, fields: { name: 'Test patient' } },
  });
  await openTestShift(ownHarness, 'shift-fixture', 0, owner);
  await run({
    type: 'sale.completed',
    payload: {
      saleId: 'sale-fixture',
      number: 'RCPT-FIXTURE',
      channel: 'retail',
      cashierId: owner,
      shiftId: 'shift-fixture',
      subtotalUgx: 400,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: 400,
      roundingUgx: 0,
      createdAt: at,
      lines: [
        {
          lineId: 'line-fixture',
          productId: 'p-stock',
          batchId: 'b-sell',
          movementId: 'm-fixture',
          unitLevel: 'tablet',
          qty: 1,
          qtyBase: 1,
          unitPriceUgx: 400,
          discountUgx: 0,
          costBaseUgx: 200,
        },
      ],
      payments: [{ paymentId: 'pay-fixture', method: 'cash', amountUgx: 400 }],
    },
  });
  return h;
}

describe('start over', () => {
  it('keeps setup projections and the owner, with no old transactions or audit', async () => {
    const source = await seeded();
    const target = await ledger();
    const snapshot = await buildStartOverSnapshot(source.db, deviceId, owner, 'keep');
    await target.bus.seedStartOver(snapshot, audit);
    await target.bus.seedStartOver(snapshot, audit);

    for (const t of [
      'licence_state',
      'users',
      'role_permissions',
      'generics',
      'products',
      'product_units',
      'product_barcodes',
      'suppliers',
      'locations',
      'supplier_aliases',
      'supplier_import_templates',
      'settings',
      'price_lists',
      'price_list_items',
      'customers',
      'alert_rules',
    ] as const) {
      let rows: unknown[] = await source.db.selectFrom(t).selectAll().execute();
      expect(rows.length, t).toBeGreaterThan(0);
      // PINs stay on the device where they were set: each person sets theirs again here.
      if (t === 'users')
        rows = rows.map((r) => ({ ...(r as object), pin_hash: LOCKED_CREDENTIAL_HASH }));
      expect(await target.db.selectFrom(t).selectAll().execute(), t).toEqual(
        expect.arrayContaining(rows),
      );
      expect(await target.db.selectFrom(t).selectAll().execute(), t).toHaveLength(rows.length);
    }
    expect(await target.db.selectFrom('notification_prefs').select('prefs_json').execute()).toEqual(
      await source.db.selectFrom('notification_prefs').select('prefs_json').execute(),
    );
    expect(await target.db.selectFrom('eula_acceptances').select('text_hash').execute()).toEqual(
      await source.db.selectFrom('eula_acceptances').select('text_hash').execute(),
    );
    for (const t of [
      'batches',
      'stock_levels',
      'sales',
      'shifts',
      'grns',
      'supplier_payables',
      'patients',
      'prescriptions',
      'alerts',
      'backup_status',
      'sync_state',
    ] as const)
      expect(await target.db.selectFrom(t).selectAll().execute(), t).toEqual([]);
    const { entries } = await listAuditEntries(target.db);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.summary).toContain('Data erased and started over by Test Owner');
  });

  it('keeps only the licence and start-over record when erasing everything', async () => {
    const source = await seeded();
    const target = await ledger();
    await expect(
      buildStartOverSnapshot(source.db, deviceId, 'fixture-clerk', 'keep'),
    ).rejects.toThrow(/owner/);
    const snapshot = await buildStartOverSnapshot(source.db, deviceId, owner, 'everything');
    await target.bus.seedStartOver(snapshot, audit);
    expect(await target.db.selectFrom('users').selectAll().execute()).toEqual([]);
    expect(await target.db.selectFrom('products').selectAll().execute()).toEqual([]);
    expect(
      await target.db.selectFrom('ops').select(['type', 'schema_version']).orderBy('seq').execute(),
    ).toEqual([
      { type: 'licence.installed', schema_version: 1 },
      { type: 'ledger.started_over', schema_version: 1 },
    ]);
  });

  it('refuses start-over when the ledger contains operations from another device', async () => {
    const source = await seeded();
    const { bus, ctx } = await source.secondDevice('other-fixture');
    await bus.dispatch(
      {
        type: 'generic.upserted',
        payload: { genericId: 'fixture-remote', fields: { innName: 'Test generic' } },
      },
      ctx({ actorUserId: owner }),
    );

    for (const mode of ['keep', 'everything'] as const) {
      await expect(buildStartOverSnapshot(source.db, deviceId, owner, mode)).rejects.toThrow(
        /sync/,
      );
    }
    expect(await source.db.selectFrom('sales').selectAll().execute()).toHaveLength(1);
  });

  it('refuses start-over when the ledger has saved sync positions for this device', async () => {
    const source = await seeded();
    await source.db
      .insertInto('sync_state')
      .values({
        device_id: deviceId,
        relay_id: 'fixture-relay',
        transport: 'cloud',
        pull_cursor: 'fixture-cursor',
        pushed_seq: 1,
        synced_at: null,
      })
      .execute();

    await expect(buildStartOverSnapshot(source.db, deviceId, owner, 'keep')).rejects.toThrow(
      /sync/,
    );
  });

  it('refuses start-over when the ledger records transport state before the first sync', async () => {
    const source = await seeded();
    await source.db
      .insertInto('sync_local')
      .values({ key: 'transport.fixture', value: '{}' })
      .execute();

    await expect(buildStartOverSnapshot(source.db, deviceId, owner, 'keep')).rejects.toThrow(
      /sync/,
    );
  });

  it('rolls back the whole seed if a setup op fails', async () => {
    const source = await seeded();
    const target = await ledger();
    const snapshot = await buildStartOverSnapshot(source.db, deviceId, owner, 'keep');
    await expect(
      source.bus.checkStartOverSeed(
        target.db,
        {
          ...snapshot,
          setup: [...snapshot.setup, { type: 'patient.erased', payload: {} } as LedgerCommand],
        },
        audit,
      ),
    ).rejects.toThrow(/cannot be kept/);
    expect(await target.db.selectFrom('ops').select('type').execute()).toEqual([]);
    expect(await source.db.selectFrom('sales').selectAll().execute()).toHaveLength(1);
    await source.bus.checkStartOverSeed(target.db, snapshot, audit);
    expect(await target.db.selectFrom('users').select('id').execute()).toHaveLength(2);
  });
});

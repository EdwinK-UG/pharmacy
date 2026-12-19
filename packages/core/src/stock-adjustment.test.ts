import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listAuditEntries } from './audit.js';
import { AuthService, buildUserCreatedPayload } from './auth.js';
import { AttemptLimiter, MemoryAttemptStore } from './attempt-limiter.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';
import type { Role } from './permissions.js';
import { STOCK_ADJUSTMENT_APPROVAL_ROLES, type StockAdjustment } from './stock-adjustment.js';

let h: TestHarness;
const owner = 'owner-fixture';
const clerk = 'clerk-fixture';
const cashier = 'cashier-fixture';
const manager = 'manager-fixture';
const productId = 'product-fixture';

beforeEach(async () => {
  h = await setupHarness();
  await addProduct(h, productId, { brandName: 'Cedar Test Tablets' });
  await receiveBatch(h, {
    batchId: 'batch-a',
    productId,
    batchNo: 'A11',
    expiryDate: '2029-02-01',
    qtyBase: 10,
    costPerBaseUnit: 10_000,
  });
  await receiveBatch(h, {
    batchId: 'batch-b',
    productId,
    batchNo: 'B12',
    expiryDate: '2029-04-30',
    qtyBase: 10,
    costPerBaseUnit: 10_000,
  });
  const fast = { N: 2 ** 10, r: 8, p: 1 };
  for (const [id, role] of [
    [owner, 'owner'],
    [clerk, 'stock_clerk'],
    [cashier, 'cashier'],
    [manager, 'pharmacist'],
  ] as const satisfies ReadonlyArray<readonly [string, Role]>) {
    const payload = await buildUserCreatedPayload(
      {
        userId: id,
        displayName: id,
        role,
        pin: '1248',
        password: role === 'owner' || role === 'pharmacist' ? 'fixture-only-password' : null,
        createdAt: new Date(TEST_NOW).toISOString(),
      },
      { pin: fast, password: fast },
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: owner }));
  }
});
afterEach(() => h.close());

const line = (countedQtyBase: number, batchId = 'batch-a', expectedQtyBase = 10) => ({
  batchId,
  expectedQtyBase,
  countedQtyBase,
});

async function adjust(
  input: Partial<StockAdjustment> = {},
  actorUserId = clerk,
  approverUserId?: string,
  asOfDateIso = '2027-01-01',
) {
  return h.bus.adjustStock(
    { productId, reason: 'counted', batches: [line(8)], found: [], ...input },
    h.ctx({ actorUserId, ...(approverUserId ? { approverUserId } : {}), asOfDateIso }),
  );
}

async function qty(batchId = 'batch-a') {
  const row = await h.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', batchId)
    .executeTakeFirstOrThrow();
  return row.qty_base;
}

describe('counted stock adjustments', () => {
  it('writes a delta and keeps the product, batch, reason and note in the audit', async () => {
    const [op] = await adjust({ reason: 'other', note: 'Count checked twice' });
    expect(op?.payload).toMatchObject({ qtyBase: -2, movementType: 'adjust' });
    expect(await qty()).toBe(8);
    const { entries } = await listAuditEntries(h.db, { categories: ['stock'] });
    const entry = entries.find((e) => e.opId === op?.id);
    expect(entry).toMatchObject({
      actorName: clerk,
      atMs: expect.any(Number),
      summary:
        'Adjusted stock: Cedar Test Tablets, batch A11, 10 → 8 (Other) · Count checked twice',
    });
  });

  it('rejects negative and stale counts and leaves the other batch untouched', async () => {
    await expect(adjust({ batches: [line(8), line(-1, 'batch-b')] })).rejects.toThrow(
      /zero or more/,
    );
    await expect(adjust({ batches: [line(8, 'batch-a', 11)] })).rejects.toThrow(
      /Stock has changed/,
    );
    expect(await qty()).toBe(10);
    expect(await qty('batch-b')).toBe(10);
  });

  it('refuses an actor without stock.adjust and requires a note for Other', async () => {
    await expect(adjust({}, cashier, owner)).rejects.toMatchObject({ permission: 'stock.adjust' });
    await expect(adjust({ reason: 'other', note: '   ' })).rejects.toThrow(/note for Other/);
  });

  it('requires approval on the combined absolute cost, including a mixed increase and decrease', async () => {
    const input = { batches: [line(7), line(13, 'batch-b')] };
    await expect(adjust(input)).rejects.toMatchObject({
      code: 'approval_required',
      approvalPermission: 'stock.adjust',
      approvalRoles: ['owner', 'pharmacist'],
    });
    expect(await qty()).toBe(10);
    expect(await qty('batch-b')).toBe(10);
    await expect(adjust(input, clerk, cashier)).rejects.toMatchObject({
      code: 'approval_required',
    });
    await expect(adjust(input, owner, cashier)).rejects.toMatchObject({
      code: 'approval_required',
    });
    const moves = await adjust(input, clerk, manager);
    expect(moves).toMatchObject([
      { payload: { qtyBase: -3 }, approverUserId: manager, schemaVersion: 1 },
      { payload: { qtyBase: 3 }, approverUserId: manager, schemaVersion: 1 },
    ]);
    expect(await qty()).toBe(7);
    expect(await qty('batch-b')).toBe(13);
  });

  it('rechecks stock adjustment access on the picker, PIN and command after revocation', async () => {
    const auth = new AuthService(h.db, new AttemptLimiter(new MemoryAttemptStore()));
    const roles = STOCK_ADJUSTMENT_APPROVAL_ROLES;
    const approving = () => auth.listApprovers('stock.adjust', clerk, roles);
    const verify = () => auth.approve(manager, '1248', 'stock.adjust', clerk, roles);
    expect((await approving()).map((user) => user.id)).toEqual([manager, owner]);
    const verified = await verify();
    expect(verified).toMatchObject({ ok: true, user: { id: manager } });

    const setManagerPermissions = (allowed: boolean) =>
      h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: {
            role: 'pharmacist',
            allow: allowed ? ['stock.adjust'] : ['stock.writeoff'],
            request: allowed ? [] : ['stock.adjust'],
          },
        },
        h.ctx({ actorUserId: owner }),
      );
    const highCost = { batches: [line(4)] };
    await setManagerPermissions(false);
    expect((await approving()).map((user) => user.id)).toEqual([owner]);
    expect(await verify()).toEqual({ ok: false, reason: 'cannot_approve' });
    await expect(adjust(highCost, clerk, manager)).rejects.toMatchObject({
      code: 'approval_required',
    });
    expect(await qty()).toBe(10);

    await setManagerPermissions(true);
    expect((await approving()).map((user) => user.id)).toEqual([manager, owner]);
    expect(await verify()).toMatchObject({ ok: true, user: { id: manager } });
    await expect(adjust(highCost, clerk, manager)).resolves.toMatchObject([
      { approverUserId: manager, schemaVersion: 1 },
    ]);
    expect(await qty()).toBe(4);
  });

  it('allows exactly UGX 50,000 but requires approval to empty a batch at that cost', async () => {
    await adjust({ batches: [line(5)] });
    await expect(adjust({ batches: [line(0, 'batch-a', 5)] })).rejects.toMatchObject({
      code: 'approval_required',
    });
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: { role: 'stock_clerk', allow: ['stock.adjust', 'stock.writeoff'], request: [] },
      },
      h.ctx({ actorUserId: owner }),
    );
    await expect(adjust({ batches: [line(0, 'batch-a', 5)] })).rejects.toMatchObject({
      code: 'approval_required',
    });
    const moves = await adjust({ batches: [line(0, 'batch-a', 5)] }, owner);
    expect(moves).toMatchObject([{ payload: { stockCount: { approvedByActor: true } } }]);
    expect(await qty()).toBe(0);
  });

  it('records a found batch with expiry and its last known cost through one adjustment op', async () => {
    const found = { batchNo: 'F34', expiryDate: '2029-09-30', countedQtyBase: 2 };
    await expect(adjust({ batches: [], found: [{ ...found, expiryDate: null }] })).rejects.toThrow(
      /Expiry is required/,
    );
    const moves = await adjust({ batches: [], found: [found], reason: 'found' });
    expect(moves).toMatchObject([{ type: 'batch.received', schemaVersion: 1 }]);
    const batch = await h.db
      .selectFrom('batches')
      .selectAll()
      .where('batch_no', '=', 'F34')
      .executeTakeFirstOrThrow();
    expect(batch).toMatchObject({ expiry_date: found.expiryDate, cost_per_base_unit: 10_000 });
    expect(await qty(batch.id)).toBe(2);
  });

  it('allows an expired batch to be reduced but never increased', async () => {
    await expect(adjust({ batches: [line(11)] }, owner, undefined, '2029-02-02')).rejects.toThrow(
      /only be adjusted down/,
    );
    await adjust({ batches: [line(8)] }, owner, undefined, '2029-02-02');
    expect(await qty()).toBe(8);
  });
});

/** Who may change a medicine's class once it is set: an owner or a pharmacist. Made-up data. */
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { CLASS_CHANGE_ROLES, mayChangeSetClass, ROLES, type Role } from './permissions.js';
import { addProduct, setupHarness, TEST_NOW, type TestHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const COSTS = { pin: FAST, password: FAST };
const AT = new Date(TEST_NOW).toISOString();
const OWNER = 'usr-owner';
const PHARM = 'usr-pharm';
const DISP = 'usr-disp';
const CLERK = 'usr-clerk';

async function addUser(h: TestHarness, id: string, role: Role, actor: string) {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: id,
      role,
      pin: '1111',
      password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
      createdAt: AT,
    },
    COSTS,
  );
  await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
}

async function staffed(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p-set', { regClass: 'ClassB' });
  await h.bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'p-unset', fields: { brandName: 'Unset', regClass: 'Unclassified' } },
    },
    h.ctx(),
  );
  await addUser(h, OWNER, 'owner', 'bootstrap');
  await addUser(h, PHARM, 'pharmacist', OWNER);
  await addUser(h, DISP, 'dispenser', OWNER);
  await addUser(h, CLERK, 'stock_clerk', OWNER);
  return h;
}

const setClass = (
  h: TestHarness,
  productId: string,
  regClass: 'OTC' | 'ClassA' | 'ClassB' | 'ClassC',
  actor: string,
  approver?: string,
) =>
  h.bus.dispatch(
    { type: 'product.upserted', payload: { productId, fields: { regClass } } },
    h.ctx({ actorUserId: actor, ...(approver ? { approverUserId: approver } : {}) }),
  );

const classOf = async (h: TestHarness, productId: string) =>
  (
    await h.db
      .selectFrom('products')
      .select('reg_class')
      .where('id', '=', productId)
      .executeTakeFirstOrThrow()
  ).reg_class;

describe("changing a medicine's class once it is set", () => {
  it('owner and pharmacist only', () => {
    expect([...CLASS_CHANGE_ROLES].sort()).toEqual(['owner', 'pharmacist']);
    for (const role of ROLES) {
      expect(mayChangeSetClass(role)).toBe(role === 'owner' || role === 'pharmacist');
    }
    expect(mayChangeSetClass(null)).toBe(false);
  });

  it('an owner and a pharmacist can change a set class', async () => {
    const h = await staffed();
    await setClass(h, 'p-set', 'ClassC', OWNER);
    expect(await classOf(h, 'p-set')).toBe('ClassC');
    await setClass(h, 'p-set', 'ClassA', PHARM);
    expect(await classOf(h, 'p-set')).toBe('ClassA');
  });

  it('other staff who edit products cannot change a set class', async () => {
    const h = await staffed();
    for (const actor of [DISP, CLERK]) {
      await expect(setClass(h, 'p-set', 'ClassC', actor)).rejects.toBeInstanceOf(
        PermissionDeniedError,
      );
      await expect(setClass(h, 'p-set', 'ClassC', actor)).rejects.toThrow(
        "Only an owner or a pharmacist can change a medicine's class once it is set",
      );
    }
    expect(await classOf(h, 'p-set')).toBe('ClassB');
  });

  it('other staff can change it with an owner or pharmacist approving', async () => {
    const h = await staffed();
    await setClass(h, 'p-set', 'ClassC', DISP, PHARM);
    expect(await classOf(h, 'p-set')).toBe('ClassC');
  });

  it('anyone who edits products can still give a class to a medicine that has none', async () => {
    const h = await staffed();
    await setClass(h, 'p-unset', 'ClassB', DISP);
    expect(await classOf(h, 'p-unset')).toBe('ClassB');
  });

  it('other edits to a product with a set class are not affected', async () => {
    const h = await staffed();
    await setClass(h, 'p-set', 'ClassB', DISP);
    await h.bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId: 'p-set', fields: { brandName: 'New name' } },
      },
      h.ctx({ actorUserId: CLERK }),
    );
    expect(await classOf(h, 'p-set')).toBe('ClassB');
  });
});

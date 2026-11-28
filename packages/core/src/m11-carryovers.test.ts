import { describe, expect, it } from 'vitest';
import { buildCredentialPayload, buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError, UserRuleError } from './authorization.js';
import {
  DEFAULT_ROLE_PERMISSIONS,
  isSystemPrincipal,
  ROLES,
  roleDecision,
  SYSTEM_PRINCIPAL_ID,
  type Role,
} from './permissions.js';
import { resolveRolePermissions } from './permissions.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const COSTS = { pin: FAST, password: FAST };
const OWNER = 'usr-owner';
const OWNER2 = 'usr-owner-2';
const PHARM = 'usr-pharm';
const CASH = 'usr-cash';
const CLERK = 'usr-clerk-stock';
const AT = new Date(TEST_NOW).toISOString();

async function addUser(h: TestHarness, id: string, role: Role, actor: string, approver?: string) {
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
  return h.bus.dispatch(
    { type: 'user.created', payload },
    h.ctx({ actorUserId: actor, ...(approver ? { approverUserId: approver } : {}) }),
  );
}

async function staffed(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p-1');
  await receiveBatch(h, {
    batchId: 'b-1',
    productId: 'p-1',
    expiryDate: '2030-12-31',
    qtyBase: 100,
  });
  await addUser(h, OWNER, 'owner', 'bootstrap');
  await addUser(h, PHARM, 'pharmacist', OWNER);
  await addUser(h, CASH, 'cashier', OWNER);
  await addUser(h, CLERK, 'stock_clerk', OWNER);
  return h;
}

const setStatus = (h: TestHarness, status: string, actor: string, approver?: string) =>
  h.bus.dispatch(
    {
      type: 'batch.status_changed',
      payload: { batchId: 'b-1', status: status as never, reason: 't' },
    },
    h.ctx({ actorUserId: actor, ...(approver ? { approverUserId: approver } : {}) }),
  );

async function deniedWith(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PermissionDeniedError);
    return e as PermissionDeniedError;
  }
  throw new Error('expected denial');
}

describe('M11 carry-over: stock.release (patient safety)', () => {
  it('defaults: owner and pharmacist outright, stock clerk by approval, everyone else not at all', () => {
    const table = resolveRolePermissions(undefined);
    expect(roleDecision(table, 'owner', 'stock.release')).toBe('allow');
    expect(roleDecision(table, 'pharmacist', 'stock.release')).toBe('allow');
    expect(roleDecision(table, 'stock_clerk', 'stock.release')).toBe('needs_approval');
    for (const r of ROLES.filter((r) => !['owner', 'pharmacist', 'stock_clerk'].includes(r))) {
      expect(roleDecision(table, r, 'stock.release')).toBe('deny');
    }
    expect(DEFAULT_ROLE_PERMISSIONS.stock_clerk.allow).not.toContain('stock.release');
  });

  it.each(['quarantined', 'recalled', 'damaged', 'expired'])(
    'a stock clerk cannot release a %s batch alone; a pharmacist approving, or acting, can',
    async (blocked) => {
      const h = await staffed();
      await setStatus(h, blocked, CLERK); // blocking stock is an ordinary stock.adjust
      const err = await deniedWith(setStatus(h, 'available', CLERK));
      expect(err.code).toBe('approval_required');
      expect(err.approvalPermission).toBe('stock.release');
      expect(
        (await h.db.selectFrom('batches').select('status').executeTakeFirstOrThrow()).status,
      ).toBe(blocked);

      // A cashier cannot approve (no stock.release); a pharmacist can.
      await deniedWith(setStatus(h, 'available', CLERK, CASH));
      await setStatus(h, 'available', CLERK, PHARM);
      expect(
        (await h.db.selectFrom('batches').select('status').executeTakeFirstOrThrow()).status,
      ).toBe('available');

      await setStatus(h, blocked, PHARM);
      await setStatus(h, 'available', PHARM); // pharmacist outright
      await setStatus(h, blocked, OWNER);
      await setStatus(h, 'available', OWNER); // owner outright
      h.close();
    },
  );

  it('a cashier cannot touch batch status at all', async () => {
    const h = await staffed();
    await setStatus(h, 'quarantined', PHARM);
    const err = await deniedWith(setStatus(h, 'available', CASH));
    expect(err.code).toBe('denied');
    h.close();
  });

  it('blocking a batch, or moving between blocked statuses, is not a release', async () => {
    const h = await staffed();
    await setStatus(h, 'quarantined', CLERK);
    await setStatus(h, 'recalled', CLERK); // still blocked: stock.adjust is enough
    await setStatus(h, 'damaged', CLERK);
    h.close();
  });

  it('releasing an already-available batch needs only stock.adjust', async () => {
    const h = await staffed();
    await setStatus(h, 'available', CLERK);
    h.close();
  });
});

describe('M11 carry-over: reserved system principal for alert and outbox upkeep', () => {
  const alert = (key: string) => ({
    alertId: `al-${key}`,
    dedupeKey: key,
    kind: 'expiry' as const,
    change: 'new' as const,
    severity: 'info' as const,
    tier: 1,
    productId: null,
    batchId: null,
    title: 'Expiring soon',
    body: '',
    data: {},
    raisedAt: AT,
  });
  const asSystem = (h: TestHarness, extra: { approverUserId?: string } = {}) =>
    h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID, ...extra });

  it('keeps alerts and the outbox running with nobody signed in', async () => {
    const h = await staffed();
    expect(isSystemPrincipal(SYSTEM_PRINCIPAL_ID)).toBe(true);
    await h.bus.dispatch({ type: 'alert.raised', payload: alert('expiry:b-1') }, asSystem(h));
    await h.bus.dispatch(
      {
        type: 'outbox.queued',
        payload: {
          outboxId: 'ob-1',
          userId: OWNER,
          channel: 'email',
          toAddress: 'owner@example.com',
          kind: 'alert',
          dedupeKey: 'ob-key-1',
          alertIds: ['al-expiry:b-1'],
          notBefore: AT,
          createdAt: AT,
        },
      },
      asSystem(h),
    );
    await h.bus.dispatch(
      {
        type: 'outbox.status_changed',
        payload: { outboxId: 'ob-1', status: 'sent', attempts: 1, error: null, at: AT },
      },
      asSystem(h),
    );
    await h.bus.dispatch(
      { type: 'alert.resolved', payload: { dedupeKey: 'expiry:b-1', resolvedAt: AT } },
      asSystem(h),
    );
    const op = await h.db
      .selectFrom('ops')
      .select('actor_user_id')
      .where('type', '=', 'alert.raised')
      .executeTakeFirstOrThrow();
    expect(op.actor_user_id).toBe(SYSTEM_PRINCIPAL_ID);
    h.close();
  });

  it('can do nothing else: no sign-in, no approval, no sale, no users, no settings', async () => {
    const h = await staffed();
    const attempts: Promise<unknown>[] = [
      h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'security.autoLockMinutes', value: 99, changedAt: AT } as never,
        },
        asSystem(h),
      ),
      h.bus.dispatch(
        { type: 'duty.started', payload: { dutyId: 'd1', userId: PHARM, startedAt: AT } },
        asSystem(h),
      ),
      h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-1', status: 'quarantined' } },
        asSystem(h),
      ),
      h.bus.dispatch(
        { type: 'alert.read', payload: { alertIds: ['x'], userId: OWNER, readAt: AT } },
        asSystem(h),
      ),
      // even an allowed op is refused if it claims an approver
      h.bus.dispatch(
        { type: 'alert.raised', payload: alert('expiry:b-2') },
        asSystem(h, { approverUserId: OWNER }),
      ),
    ];
    for (const a of attempts) await deniedWith(a);
    h.close();
  });

  it('cannot approve for anyone, and cannot be created as a user', async () => {
    const h = await staffed();
    await setStatus(h, 'quarantined', PHARM);
    const err = await deniedWith(setStatus(h, 'available', CLERK, SYSTEM_PRINCIPAL_ID));
    expect(err.code).toBe('invalid_approver');
    await expect(addUser(h, SYSTEM_PRINCIPAL_ID, 'cashier', OWNER)).rejects.toBeInstanceOf(
      UserRuleError,
    );
    h.close();
  });
});

describe('M11 carry-over: only an owner may create, promote or reset an owner', () => {
  async function withManager(): Promise<TestHarness> {
    const h = await staffed();
    // The owner lets pharmacists manage users, which is exactly when the guard matters.
    const base = DEFAULT_ROLE_PERMISSIONS.pharmacist;
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: { role: 'pharmacist', allow: [...base.allow, 'users.manage'], request: [] },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    return h;
  }
  const rule = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(PermissionDeniedError);
      expect((e as Error).message).toMatch(/owner/i);
      return;
    }
    throw new Error('expected an owner-only refusal');
  };

  it('a non-owner user manager cannot add an owner or promote someone to owner', async () => {
    const h = await withManager();
    await rule(addUser(h, OWNER2, 'owner', PHARM));
    await rule(
      h.bus.dispatch(
        { type: 'user.updated', payload: { userId: CASH, fields: { role: 'owner' } } },
        h.ctx({ actorUserId: PHARM }),
      ),
    );
    // A user manager can still add ordinary staff.
    await addUser(h, 'usr-cash-2', 'cashier', PHARM);
    h.close();
  });

  it("a non-owner cannot reset an owner's PIN or password, or change or deactivate an owner", async () => {
    const h = await withManager();
    await addUser(h, OWNER2, 'owner', OWNER);
    for (const kind of ['pin', 'password'] as const) {
      const payload = await buildCredentialPayload(
        OWNER,
        kind,
        kind === 'pin' ? '9999' : 'new-password-1',
        AT,
        COSTS,
      );
      await rule(
        h.bus.dispatch({ type: 'user.credential_set', payload }, h.ctx({ actorUserId: PHARM })),
      );
    }
    await rule(
      h.bus.dispatch(
        { type: 'user.updated', payload: { userId: OWNER2, fields: { active: false } } },
        h.ctx({ actorUserId: PHARM }),
      ),
    );
    await rule(
      h.bus.dispatch(
        { type: 'user.updated', payload: { userId: OWNER2, fields: { role: 'cashier' } } },
        h.ctx({ actorUserId: PHARM }),
      ),
    );
    h.close();
  });

  it('an owner can still do all of it, and an owner may change their own PIN', async () => {
    const h = await withManager();
    await addUser(h, OWNER2, 'owner', OWNER);
    await h.bus.dispatch(
      { type: 'user.updated', payload: { userId: PHARM, fields: { role: 'owner' } } },
      h.ctx({ actorUserId: OWNER }),
    );
    const reset = await buildCredentialPayload(OWNER2, 'pin', '5555', AT, COSTS);
    await h.bus.dispatch(
      { type: 'user.credential_set', payload: reset },
      h.ctx({ actorUserId: OWNER }),
    );
    const own = await buildCredentialPayload(OWNER, 'pin', '6666', AT, COSTS);
    await h.bus.dispatch(
      { type: 'user.credential_set', payload: own },
      h.ctx({ actorUserId: OWNER }),
    );
    // An owner standing next to a user manager can approve it too.
    await addUser(h, 'usr-owner-3', 'owner', PHARM, OWNER);
    h.close();
  });
});

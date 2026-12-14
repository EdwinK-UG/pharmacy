import { describe, expect, it, vi } from 'vitest';
import { AttemptLimiter, MemoryAttemptStore, type AttemptPolicy } from './attempt-limiter.js';
import { DbAttemptStore } from './attempt-store-db.js';
import {
  AuthService,
  buildCredentialPayload,
  buildUserCreatedPayload,
  buildUserCreatedWithDevicePin,
  pinChangedPayload,
  saveDevicePin,
  saveDevicePinHash,
} from './auth.js';
import { listAuditEntries } from './audit.js';
import {
  currentDutySessions,
  PermissionDeniedError,
  PharmacistRequiredError,
  UserRuleError,
} from './authorization.js';
import type { CommandContext } from './command-bus.js';
import {
  hashSecret,
  isLockedCredentialHash,
  isValidPin,
  needsRehash,
  parseCredentialHash,
  PASSWORD_SCRYPT_PARAMS,
  PIN_SCRYPT_PARAMS,
  verifySecret,
} from './credentials.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import type { Role } from './permissions.js';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  requiredPermissions,
  resolveRolePermissions,
  roleDecision,
  ROLES,
} from './permissions.js';
import { quickAddProduct } from './catalogue-seeds.js';
import { loadSettings } from './settings.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

/** Cheap scrypt so the suite stays fast; the stored string records the cost it used. */
const FAST = { N: 2 ** 10, r: 8, p: 1 };
const COSTS = { pin: FAST, password: FAST };

const OWNER = 'usr-owner';
const PHARM = 'usr-pharm';
const CASH = 'usr-cash';
const CLERK = 'usr-clerk-stock';

async function addUser(
  h: TestHarness,
  id: string,
  role: Role,
  pin: string,
  actor: string,
  extra: { password?: string; name?: string } = {},
): Promise<void> {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: extra.name ?? id,
      role,
      pin,
      password:
        extra.password ?? (role === 'owner' || role === 'pharmacist' ? 'password-123' : null),
      createdAt: new Date(TEST_NOW).toISOString(),
    },
    COSTS,
  );
  await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
}

/** A ledger with an owner, a pharmacist, a cashier and a stock clerk, plus stock to sell. */
async function setupStaffed(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p-otc', { regClass: 'OTC' });
  await addProduct(h, 'p-pom', { regClass: 'ClassB' });
  await addProduct(h, 'p-c', { regClass: 'ClassC' });
  await receiveBatch(h, {
    batchId: 'b-c',
    productId: 'p-c',
    expiryDate: '2028-12-31',
    qtyBase: 1000,
  });
  await receiveBatch(h, {
    batchId: 'b-otc',
    productId: 'p-otc',
    expiryDate: '2028-12-31',
    qtyBase: 1000,
  });
  await receiveBatch(h, {
    batchId: 'b-pom',
    productId: 'p-pom',
    expiryDate: '2028-12-31',
    qtyBase: 1000,
  });
  await addUser(h, OWNER, 'owner', '1111', 'anyone-in-bootstrap');
  await addUser(h, PHARM, 'pharmacist', '2222', OWNER);
  await addUser(h, CASH, 'cashier', '3333', OWNER);
  await addUser(h, CLERK, 'stock_clerk', '4444', OWNER);
  // A sale needs an open shift on this till (final review A); the owner opens it.
  await openTestShift(h, 'shift-t', 0, OWNER);
  return h;
}

let saleN = 0;
function salePayload(opts: {
  productId: string;
  batchId: string | null;
  discountUgx?: number;
  extra?: Record<string, unknown>;
}) {
  saleN += 1;
  const price = 400;
  const qty = 10;
  const discount = opts.discountUgx ?? 0;
  const total = price * qty - discount;
  return {
    saleId: `sale-${String(saleN)}`,
    number: `RCP-T1-${String(saleN).padStart(6, '0')}`,
    channel: 'retail' as const,
    shiftId: 'shift-t',
    cashierId: CASH,
    subtotalUgx: price * qty,
    discountUgx: discount,
    taxUgx: 0,
    totalUgx: total,
    roundingUgx: 0,
    createdAt: '2026-11-28T08:00:00.000Z',
    lines: [
      {
        lineId: `ln-${String(saleN)}`,
        productId: opts.productId,
        batchId: opts.batchId,
        movementId: `mov-sale-${String(saleN)}`,
        unitLevel: 'tablet',
        qty,
        qtyBase: qty,
        unitPriceUgx: price,
        discountUgx: discount,
        costBaseUgx: 200,
      },
    ],
    payments: [{ paymentId: `pay-${String(saleN)}`, method: 'cash' as const, amountUgx: total }],
    ...opts.extra,
  };
}

async function denied(p: Promise<unknown>): Promise<PermissionDeniedError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(PermissionDeniedError);
    return err as PermissionDeniedError;
  }
  throw new Error('expected the command to be denied');
}

describe('M10 credentials: slow salted hash for PINs and passwords', () => {
  it('round-trips, salts every hash, and never accepts a wrong or malformed secret', async () => {
    const a = await hashSecret('4821', FAST);
    const b = await hashSecret('4821', FAST);
    expect(a).not.toBe(b); // random salt
    expect(a.startsWith('scrypt$1024$8$1$')).toBe(true);
    expect(a).not.toContain('4821');
    expect(await verifySecret('4821', a)).toBe(true);
    expect(await verifySecret('4822', a)).toBe(false);
    expect(await verifySecret('', a)).toBe(false);
    expect(await verifySecret('4821', 'scrypt$garbage')).toBe(false);
    expect(await verifySecret('4821', '4821')).toBe(false); // a plain PIN stored by mistake
    expect(parseCredentialHash(a)?.N).toBe(1024);
    // Too weak to trust (N = 2): rejected as junk.
    expect(parseCredentialHash(`scrypt$2$8$1$${'A'.repeat(22)}$${'A'.repeat(43)}`)).toBeNull();
  });

  it('uses memory-hard production costs and flags weaker stored hashes for an upgrade', async () => {
    expect(PIN_SCRYPT_PARAMS.N).toBeGreaterThanOrEqual(2 ** 14);
    expect(PASSWORD_SCRYPT_PARAMS.N).toBeGreaterThan(PIN_SCRYPT_PARAMS.N);
    const weak = await hashSecret('1234', FAST);
    expect(needsRehash(weak, PIN_SCRYPT_PARAMS)).toBe(true);
    expect(needsRehash(weak, FAST)).toBe(false);
  });

  it('accepts only 4 to 6 digit PINs', () => {
    for (const ok of ['1234', '12345', '123456']) expect(isValidPin(ok)).toBe(true);
    for (const bad of ['123', '1234567', '12a4', '', '12 34']) expect(isValidPin(bad)).toBe(false);
  });
});

describe('M10 attempt limiter: failed PIN tries are rate limited', () => {
  const policy: AttemptPolicy = { freeAttempts: 3, baseLockMs: 1000, maxLockMs: 4000 };

  it('locks after the free tries, doubles up to the cap, and a right PIN resets it', async () => {
    let now = 0;
    const lim = new AttemptLimiter(new MemoryAttemptStore(), () => now, policy);
    expect((await lim.check('u')).attemptsLeft).toBe(3);
    await lim.recordFailure('u');
    await lim.recordFailure('u');
    expect((await lim.check('u')).allowed).toBe(true);
    expect(await lim.recordFailure('u')).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    now += 1000;
    expect((await lim.check('u')).allowed).toBe(true);
    expect((await lim.recordFailure('u')).retryAfterMs).toBe(2000); // 4th wrong try
    now += 2000;
    expect((await lim.recordFailure('u')).retryAfterMs).toBe(4000); // 5th: at the cap
    now += 4000;
    expect((await lim.recordFailure('u')).retryAfterMs).toBe(4000); // stays capped
    now += 4000;
    await lim.recordSuccess('u');
    expect(await lim.check('u')).toMatchObject({ allowed: true, attemptsLeft: 3 });
  });

  it('turning the clock back does not end a lockout early', async () => {
    let now = 1_000_000;
    const lim = new AttemptLimiter(new MemoryAttemptStore(), () => now, policy);
    for (let i = 0; i < 3; i += 1) await lim.recordFailure('u');
    expect(await lim.check('u')).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    now -= 60 * 60_000; // an hour back
    expect(await lim.check('u')).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    now += 999;
    expect((await lim.check('u')).allowed).toBe(false);
    now += 1;
    expect((await lim.check('u')).allowed).toBe(true);
    // the count of wrong tries is kept, so the next one locks for longer
    expect((await lim.recordFailure('u')).retryAfterMs).toBe(2000);
  });

  it('tracks each user separately', async () => {
    const lim = new AttemptLimiter(new MemoryAttemptStore(), () => 0, policy);
    for (let i = 0; i < 3; i += 1) await lim.recordFailure('a');
    expect((await lim.check('a')).allowed).toBe(false);
    expect((await lim.check('b')).allowed).toBe(true);
  });

  it('counts a lock down by running time, not by the date and time', async () => {
    const lim = new AttemptLimiter(new MemoryAttemptStore(), undefined, policy);
    for (let i = 0; i < 3; i += 1) await lim.recordFailure('u');
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000);
    try {
      expect((await lim.check('u')).allowed).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the tries in the database, so a new screen or a reload starts from them', async () => {
    const h = await setupStaffed();
    try {
      let now = 0;
      const store = new DbAttemptStore(() => h.db);
      const first = new AttemptLimiter(store, () => now, policy);
      for (let i = 0; i < 3; i += 1) await first.recordFailure('u');
      // A new limiter (a reload) sees the lock; time it was not running is not counted.
      now += 10_000;
      const second = new AttemptLimiter(store, () => now, policy);
      expect(await second.check('u')).toMatchObject({ allowed: false, retryAfterMs: 1000 });
      now += 1000;
      expect((await second.check('u')).allowed).toBe(true);
      expect((await second.recordFailure('u')).retryAfterMs).toBe(2000);
      const row = await h.db
        .selectFrom('local_sign_in_attempts')
        .selectAll()
        .where('key', '=', 'u')
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({ failures: 4, lock_remaining_ms: 2000 });
      await second.recordSuccess('u');
      expect(await store.get('u')).toBeNull();
    } finally {
      h.close();
    }
  });
});

describe('M10 permission table (PLAN §2.1)', () => {
  it('decides every op type, and a role never both allows and approval-gates a permission', () => {
    for (const role of ROLES) {
      const set = DEFAULT_ROLE_PERMISSIONS[role];
      expect(set.allow.filter((p) => set.request.includes(p))).toEqual([]);
    }
    // Owner holds everything; only the owner manages users, roles and settings.
    for (const p of PERMISSIONS)
      expect(roleDecision(resolveRolePermissions(undefined), 'owner', p)).toBe('allow');
    const t = resolveRolePermissions(undefined);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      for (const p of ['users.manage', 'roles.manage', 'settings.manage'] as const) {
        expect(roleDecision(t, role, p)).toBe('deny');
      }
    }
    // The cashier: sales and tender only; voids, refunds, discounts and negative stock need approval.
    expect(roleDecision(t, 'cashier', 'sale.create')).toBe('allow');
    for (const p of [
      'sale.void',
      'sale.refund',
      'sale.discount',
      'stock.negative_override',
    ] as const) {
      expect(roleDecision(t, 'cashier', p)).toBe('needs_approval');
    }
    expect(roleDecision(t, 'cashier', 'stock.receive')).toBe('deny');
    expect(roleDecision(t, 'cashier', 'costs.view')).toBe('deny');
    // The stock clerk receives and counts only.
    expect(roleDecision(t, 'stock_clerk', 'stock.receive')).toBe('allow');
    expect(roleDecision(t, 'stock_clerk', 'sale.create')).toBe('deny');
  });

  it('derives requirements from the payload (discount, negative stock, write-off)', () => {
    const base = salePayload({ productId: 'p-otc', batchId: 'b-otc' });
    expect(requiredPermissions('sale.completed', base).map((r) => r.permission)).toEqual([
      'sale.create',
    ]);
    const disc = salePayload({ productId: 'p-otc', batchId: 'b-otc', discountUgx: 100 });
    expect(requiredPermissions('sale.completed', disc).map((r) => r.permission)).toContain(
      'sale.discount',
    );
    const neg = salePayload({ productId: 'p-otc', batchId: null });
    expect(requiredPermissions('sale.completed', neg).map((r) => r.permission)).toContain(
      'stock.negative_override',
    );
    expect(
      requiredPermissions('stock.moved', { movementType: 'dispose' }).map((r) => r.permission),
    ).toEqual(['stock.writeoff']);
    expect(
      requiredPermissions('stock.moved', { movementType: 'adjust' }).map((r) => r.permission),
    ).toEqual(['stock.adjust']);
  });
});

describe('M10 command-layer enforcement', () => {
  it('lets a brand-new ledger bootstrap, but only into an owner, and then closes', async () => {
    const h = await setupHarness();
    try {
      // First-run: no users yet, so anyone can set up. The first user must be the owner.
      const cashierFirst = await buildUserCreatedPayload(
        { userId: 'u1', displayName: 'Cara', role: 'cashier', pin: '1234', createdAt: 'x' },
        COSTS,
      );
      await expect(
        h.bus.dispatch({ type: 'user.created', payload: cashierFirst }, h.ctx()),
      ).rejects.toBeInstanceOf(UserRuleError);
      await addUser(h, OWNER, 'owner', '1111', 'whoever');
      // Now the ledger is closed: an unknown actor is refused, even for harmless ops.
      const err = await denied(
        h.bus.dispatch(
          { type: 'setting.changed', payload: { key: 'compliance.logOverrides', value: true } },
          h.ctx({ actorUserId: 'usr-clerk' }),
        ),
      );
      expect(err.code).toBe('unknown_actor');
    } finally {
      h.close();
    }
  });

  it('requires a password for the owner and pharmacist, a PIN for everyone', async () => {
    const h = await setupHarness();
    try {
      await expect(
        buildUserCreatedPayload(
          { userId: 'o', displayName: 'O', role: 'owner', pin: '1111', createdAt: 'x' },
          COSTS,
        ),
      ).rejects.toThrow(/password/);
      const noPw = await buildUserCreatedPayload(
        { userId: 'o', displayName: 'O', role: 'cashier', pin: '1111', createdAt: 'x' },
        COSTS,
      );
      await expect(
        h.bus.dispatch({ type: 'user.created', payload: { ...noPw, role: 'owner' } }, h.ctx()),
      ).rejects.toThrow(/password/);
    } finally {
      h.close();
    }
  });

  it('denies a cashier outright what the role may not do, and writes nothing', async () => {
    const h = await setupStaffed();
    try {
      const opsBefore = (await h.db.selectFrom('ops').select('id').execute()).length;
      const e1 = await denied(
        h.bus.dispatch(
          {
            type: 'setting.changed',
            payload: { key: 'compliance.logOverrides', value: true },
          },
          h.ctx({ actorUserId: CASH }),
        ),
      );
      expect(e1).toMatchObject({ code: 'denied', permission: 'settings.manage' });
      const e2 = await denied(
        h.bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: 'b-x',
              productId: 'p-otc',
              batchNo: 'X',
              expiryDate: '2028-01-01',
              costPerBaseUnit: 1,
              receivedAt: new Date(TEST_NOW).toISOString(),
              qtyBase: 5,
              movementId: 'mv-x',
            },
          },
          h.ctx({ actorUserId: CASH }),
        ),
      );
      expect(e2.permission).toBe('stock.receive');
      // A cashier cannot change a selling price either.
      await denied(
        h.bus.dispatch(
          {
            type: 'product_unit.upserted',
            payload: {
              productId: 'p-otc',
              level: 'tablet',
              name: 'Tablet',
              baseQty: 1,
              sellPriceUgx: 1,
              splittable: true,
            },
          },
          h.ctx({ actorUserId: CASH }),
        ),
      );
      expect((await h.db.selectFrom('ops').select('id').execute()).length).toBe(opsBefore);
      expect((await loadSettings(h.db)).compliance.logOverrides).toBe(false);
    } finally {
      h.close();
    }
  });

  it('needs an approver for a cashier discount; the approver is recorded on the op', async () => {
    const h = await setupStaffed();
    try {
      const sale = salePayload({ productId: 'p-otc', batchId: 'b-otc', discountUgx: 200 });
      // No approver: told that approval is needed (the UI asks for the manager PIN).
      const need = await denied(
        h.bus.dispatch({ type: 'sale.completed', payload: sale }, h.ctx({ actorUserId: CASH })),
      );
      expect(need).toMatchObject({
        code: 'approval_required',
        approvalPermission: 'sale.discount',
      });
      expect(await h.db.selectFrom('sales').select('id').execute()).toHaveLength(0);

      // A stock clerk cannot approve a discount; neither can the cashier approve themselves.
      for (const who of [CLERK, CASH]) {
        await denied(
          h.bus.dispatch(
            { type: 'sale.completed', payload: sale },
            h.ctx({ actorUserId: CASH, approverUserId: who }),
          ),
        );
      }
      // An unknown approver is refused.
      expect(
        (
          await denied(
            h.bus.dispatch(
              { type: 'sale.completed', payload: sale },
              h.ctx({ actorUserId: CASH, approverUserId: 'usr-ghost' }),
            ),
          )
        ).code,
      ).toBe('invalid_approver');

      const op = await h.bus.dispatch(
        { type: 'sale.completed', payload: sale },
        h.ctx({ actorUserId: CASH, approverUserId: PHARM }),
      );
      expect(op).toMatchObject({ actorUserId: CASH, approverUserId: PHARM });
      const row = await h.db
        .selectFrom('ops')
        .select('approver_user_id')
        .where('id', '=', op.id)
        .executeTakeFirstOrThrow();
      expect(row.approver_user_id).toBe(PHARM);

      // An owner needs no approver at all.
      const own = salePayload({ productId: 'p-otc', batchId: 'b-otc', discountUgx: 100 });
      await h.bus.dispatch({ type: 'sale.completed', payload: own }, h.ctx({ actorUserId: OWNER }));
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('unifies voids, refunds and negative stock on the same approval rule', async () => {
    const h = await setupStaffed();
    try {
      const plain = salePayload({ productId: 'p-otc', batchId: 'b-otc' });
      await h.bus.dispatch(
        { type: 'sale.completed', payload: plain },
        h.ctx({ actorUserId: CASH }),
      );
      const voidCmd = {
        type: 'sale.voided' as const,
        payload: {
          voidId: 'void-1',
          originalSaleId: plain.saleId,
          reason: 'wrong item',
          voidedAt: '2026-11-28T09:00:00.000Z',
          lines: [{ movementId: 'mv-void-1', batchId: 'b-otc', productId: 'p-otc', qtyBase: 10 }],
        },
      };
      expect(
        (await denied(h.bus.dispatch(voidCmd, h.ctx({ actorUserId: CASH })))).approvalPermission,
      ).toBe('sale.void');
      await h.bus.dispatch(voidCmd, h.ctx({ actorUserId: CASH, approverUserId: OWNER }));
      expect(
        (
          await h.db
            .selectFrom('sales')
            .select('status')
            .where('id', '=', plain.saleId)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe('voided');

      // Selling into negative stock (no batch) is the same kind of approval.
      const neg = salePayload({ productId: 'p-otc', batchId: null });
      expect(
        (
          await denied(
            h.bus.dispatch({ type: 'sale.completed', payload: neg }, h.ctx({ actorUserId: CASH })),
          )
        ).approvalPermission,
      ).toBe('stock.negative_override');
      await h.bus.dispatch(
        { type: 'sale.completed', payload: neg },
        h.ctx({ actorUserId: CASH, approverUserId: PHARM }),
      );
    } finally {
      h.close();
    }
  });

  it('only a user who holds the permission outright can approve a credit-limit override', async () => {
    const h = await setupStaffed();
    try {
      await h.bus.dispatch(
        {
          type: 'customer.upserted',
          payload: {
            customerId: 'c1',
            createdAt: new Date(TEST_NOW).toISOString(),
            fields: { name: 'Clinic', type: 'clinic', creditLimitUgx: 1000, termsDays: 14 },
          },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      await addUser(h, 'usr-disp', 'dispenser', '5555', OWNER);
      const invoice = {
        documentId: 'doc-1',
        saleId: 'sale-w1',
        number: 'INV-T1-000001',
        deliveryNoteNo: 'DN-T1-000001',
        customerId: 'c1',
        customerName: 'Clinic',
        cashierId: 'usr-disp',
        subtotalUgx: 4000,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 4000,
        createdAt: '2026-11-28T08:00:00.000Z',
        dueDate: '2026-12-12',
        lines: [
          {
            lineId: 'wl-1',
            productId: 'p-otc',
            batchId: 'b-otc',
            batchNo: 'B-OTC',
            expiryDate: '2028-12-31',
            movementId: 'mv-w1',
            unitLevel: 'tablet',
            qty: 10,
            qtyBase: 10,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 200,
          },
        ],
        payments: [],
        creditUgx: 4000,
      };
      // The dispenser may issue invoices, but credit over the limit needs credit_override.
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.invoice_issued', payload: invoice },
          h.ctx({ actorUserId: 'usr-disp' }),
        ),
      ).rejects.toThrow(/Credit limit exceeded/);
      // A cashier-level approver is refused; a pharmacist (request-only by default) too.
      for (const who of [CASH, PHARM]) {
        await expect(
          h.bus.dispatch(
            { type: 'wholesale.invoice_issued', payload: invoice },
            h.ctx({ actorUserId: 'usr-disp', approverUserId: who }),
          ),
        ).rejects.toThrow();
      }
      const op = await h.bus.dispatch(
        { type: 'wholesale.invoice_issued', payload: invoice },
        h.ctx({ actorUserId: 'usr-disp', approverUserId: OWNER }),
      );
      expect(op.approverUserId).toBe(OWNER);
    } finally {
      h.close();
    }
  });

  it('a first price is not a price change: a stock clerk can add a product, but not re-price an existing one', async () => {
    const h = await setupStaffed();
    try {
      const unit = (price: number) => ({
        type: 'product_unit.upserted' as const,
        payload: {
          productId: 'p-otc',
          level: 'tablet',
          name: 'Tablet',
          baseQty: 1,
          sellPriceUgx: price,
          splittable: true,
        },
      });
      // A brand-new product with its first prices (the quick-add path): catalogue.edit is enough.
      await quickAddProduct(
        h.bus,
        {
          productId: 'p-new',
          brandName: 'New item',
          regClass: 'OTC',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
          ],
        },
        h.ctx({ actorUserId: CLERK }),
      );
      // Re-sending the SAME price is not a change either.
      await h.bus.dispatch(unit(400), h.ctx({ actorUserId: CLERK }));
      // A different price is: the clerk is denied, the owner is not.
      expect(
        (await denied(h.bus.dispatch(unit(450), h.ctx({ actorUserId: CLERK })))).permission,
      ).toBe('catalogue.price');
      await h.bus.dispatch(unit(450), h.ctx({ actorUserId: OWNER }));
      const row = await h.db
        .selectFrom('product_units')
        .select('sell_price')
        .where('product_id', '=', 'p-otc')
        .where('level', '=', 'tablet')
        .executeTakeFirstOrThrow();
      expect(row.sell_price).toBe(450);
    } finally {
      h.close();
    }
  });

  it('lets the owner reconfigure a role; the owner role itself cannot be reduced', async () => {
    const h = await setupStaffed();
    try {
      const priceCmd = {
        type: 'price_list.upserted' as const,
        payload: { priceListId: 'pl-1', fields: { name: 'Retail', kind: 'retail' as const } },
      };
      await denied(h.bus.dispatch(priceCmd, h.ctx({ actorUserId: CASH })));
      // Only the owner may edit roles.
      await denied(
        h.bus.dispatch(
          {
            type: 'role.permissions_set',
            payload: { role: 'cashier', allow: ['catalogue.price'], request: [] },
          },
          h.ctx({ actorUserId: PHARM }),
        ),
      );
      await h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: {
            role: 'cashier',
            allow: ['sale.create', 'catalogue.price'],
            request: ['sale.void'],
          },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      await h.bus.dispatch(priceCmd, h.ctx({ actorUserId: CASH }));
      // The cashier lost "request a discount": now flatly denied.
      expect(
        (
          await denied(
            h.bus.dispatch(
              {
                type: 'sale.completed',
                payload: salePayload({ productId: 'p-otc', batchId: 'b-otc', discountUgx: 100 }),
              },
              h.ctx({ actorUserId: CASH, approverUserId: OWNER }),
            ),
          )
        ).code,
      ).toBe('denied');
      // The owner role cannot be edited (rejected by the payload schema).
      await expect(
        h.bus.dispatch(
          {
            type: 'role.permissions_set',
            payload: { role: 'owner', allow: [], request: [] } as never,
          },
          h.ctx({ actorUserId: OWNER }),
        ),
      ).rejects.toThrow();
    } finally {
      h.close();
    }
  });

  it('protects the user list: no lock-out, no duplicates, own PIN only', async () => {
    const h = await setupStaffed();
    try {
      // Only the owner manages users.
      await denied(
        h.bus.dispatch(
          { type: 'user.updated', payload: { userId: CASH, fields: { role: 'owner' } } },
          h.ctx({ actorUserId: PHARM }),
        ),
      );
      // The last active owner can be neither deactivated nor demoted; nobody deactivates themself.
      await expect(
        h.bus.dispatch(
          { type: 'user.updated', payload: { userId: OWNER, fields: { active: false } } },
          h.ctx({ actorUserId: OWNER }),
        ),
      ).rejects.toThrow(/at least one active owner|own account/);
      await expect(
        h.bus.dispatch(
          { type: 'user.updated', payload: { userId: OWNER, fields: { role: 'cashier' } } },
          h.ctx({ actorUserId: OWNER }),
        ),
      ).rejects.toThrow(/at least one active owner/);
      // Duplicate display names are refused.
      await expect(
        addUser(h, 'usr-dup', 'cashier', '6666', OWNER, { name: usrName(CASH) }),
      ).rejects.toThrow(/already a user named/);

      // A cashier may change their own PIN, not somebody else's.
      const own = await buildCredentialPayload(
        CASH,
        'pin',
        '9999',
        new Date(TEST_NOW).toISOString(),
        COSTS,
      );
      await h.bus.dispatch(
        { type: 'user.credential_set', payload: own },
        h.ctx({ actorUserId: CASH }),
      );
      const other = await buildCredentialPayload(
        PHARM,
        'pin',
        '9999',
        new Date(TEST_NOW).toISOString(),
        COSTS,
      );
      await denied(
        h.bus.dispatch(
          { type: 'user.credential_set', payload: other },
          h.ctx({ actorUserId: CASH }),
        ),
      );

      // A deactivated user is shut out at once.
      await h.bus.dispatch(
        { type: 'user.updated', payload: { userId: CASH, fields: { active: false } } },
        h.ctx({ actorUserId: OWNER }),
      );
      expect(
        (
          await denied(
            h.bus.dispatch(
              {
                type: 'sale.completed',
                payload: salePayload({ productId: 'p-otc', batchId: 'b-otc' }),
              },
              h.ctx({ actorUserId: CASH }),
            ),
          )
        ).code,
      ).toBe('inactive_actor');
    } finally {
      h.close();
    }
  });

  it('never stores a PIN or password in the ledger, only the salted hash', async () => {
    const h = await setupStaffed();
    try {
      const rows = await h.db
        .selectFrom('ops')
        .select(['payload'])
        .where('type', '=', 'user.created')
        .execute();
      expect(rows).toHaveLength(4);
      for (const r of rows) {
        expect(r.payload).not.toMatch(/"pin":|"password":|1111|2222|3333|4444|password-123/);
        expect(r.payload).toContain('scrypt$');
      }
      const audit = await listAuditEntries(h.db, { categories: ['users'], limit: 50 });
      expect(audit.entries.length).toBeGreaterThan(0);
      for (const e of audit.entries) expect(e.summary).not.toContain('scrypt$');
    } finally {
      h.close();
    }
  });
});

function usrName(id: string): string {
  return id; // addUser uses the id as the display name unless given
}

describe('M10 pharmacist on duty (owner setting, default off)', () => {
  const dutyStart = (userId: string) => ({
    type: 'duty.started' as const,
    payload: { dutyId: `duty-${userId}`, userId, startedAt: '2026-11-28T08:00:00.000Z' },
  });

  it('is off by default: POM sales go through with no prompt and nothing is recorded', async () => {
    const h = await setupStaffed();
    try {
      expect((await loadSettings(h.db)).compliance.pharmacistOnDuty).toBe('off');
      const sale = salePayload({
        productId: 'p-pom',
        batchId: 'b-pom',
        extra: { complianceOverrides: [{ ruleId: 'pharmacist_on_duty', reason: 'busy' }] },
      });
      const op = await h.bus.dispatch(
        { type: 'sale.completed', payload: sale },
        h.ctx({ actorUserId: CASH }),
      );
      expect(op.payload.complianceOverrides).toBeUndefined();
      expect(await h.db.selectFrom('compliance_overrides').selectAll().execute()).toHaveLength(0);
      // Duty tracking cannot even be started while the owner has not switched the rule on.
      await expect(
        h.bus.dispatch(dutyStart(PHARM), h.ctx({ actorUserId: PHARM })),
      ).rejects.toBeInstanceOf(UserRuleError);
      expect(await h.db.selectFrom('duty_sessions').selectAll().execute()).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('block: a POM sale needs a pharmacist acting, approving, or signed in on duty at this till', async () => {
    const h = await setupStaffed();
    try {
      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'compliance.pharmacistOnDuty', value: 'block' },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      const pom = () => salePayload({ productId: 'p-pom', batchId: 'b-pom' });
      const otc = () => salePayload({ productId: 'p-otc', batchId: 'b-otc' });

      // Cashier alone: refused for POM, fine for OTC.
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: pom() }, h.ctx({ actorUserId: CASH })),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);
      await h.bus.dispatch(
        { type: 'sale.completed', payload: otc() },
        h.ctx({ actorUserId: CASH }),
      );

      // The owner is not a pharmacist unless they are one: still refused.
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: pom() }, h.ctx({ actorUserId: OWNER })),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);

      // A pharmacist selling, or approving at the counter, satisfies the rule.
      await h.bus.dispatch(
        { type: 'sale.completed', payload: pom() },
        h.ctx({ actorUserId: PHARM }),
      );
      await h.bus.dispatch(
        { type: 'sale.completed', payload: pom() },
        h.ctx({ actorUserId: CASH, approverUserId: PHARM }),
      );

      // A pharmacist signed in on duty covers the cashier. Only a pharmacist can sign in, as themself.
      await denied(h.bus.dispatch(dutyStart(PHARM), h.ctx({ actorUserId: CASH })));
      await expect(h.bus.dispatch(dutyStart(OWNER), h.ctx({ actorUserId: OWNER }))).rejects.toThrow(
        /Only an active pharmacist/,
      );
      await h.bus.dispatch(dutyStart(PHARM), h.ctx({ actorUserId: PHARM }));
      await h.bus.dispatch(
        { type: 'sale.completed', payload: pom() },
        h.ctx({ actorUserId: CASH }),
      );

      // When the pharmacist signs out, POM sales are refused again.
      await h.bus.dispatch(
        {
          type: 'duty.ended',
          payload: { dutyId: `duty-${PHARM}`, endedAt: '2026-11-28T17:00:00.000Z' },
        },
        h.ctx({ actorUserId: PHARM }),
      );
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: pom() }, h.ctx({ actorUserId: CASH })),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);
      // A pharmacist cannot be left signed in once ended: ending twice is an error.
      await expect(
        h.bus.dispatch(
          {
            type: 'duty.ended',
            payload: { dutyId: `duty-${PHARM}`, endedAt: '2026-11-28T18:00:00.000Z' },
          },
          h.ctx({ actorUserId: PHARM }),
        ),
      ).rejects.toThrow(/already ended/);
    } finally {
      h.close();
    }
  });

  it('duty lasts until shift close on this till, and at most 12 hours', async () => {
    const h = await setupStaffed();
    const iso = (ms: number) => new Date(ms).toISOString();
    const hour = 60 * 60 * 1000;
    const startAt = (dutyId: string, atMs: number) => ({
      type: 'duty.started' as const,
      payload: { dutyId, userId: PHARM, startedAt: iso(atMs) },
    });
    let shiftId = 'shift-t';
    const pomSale = () =>
      h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: salePayload({ productId: 'p-pom', batchId: 'b-pom', extra: { shiftId } }),
        },
        h.ctx({ actorUserId: CASH }),
      );
    try {
      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'compliance.pharmacistOnDuty', value: 'block' },
        },
        h.ctx({ actorUserId: OWNER }),
      );

      // Signed in on duty 13 hours ago and never signed out: no longer covers the cashier.
      await h.bus.dispatch(
        startAt('duty-old', TEST_NOW - 13 * hour),
        h.ctx({ actorUserId: PHARM }),
      );
      await expect(pomSale()).rejects.toBeInstanceOf(PharmacistRequiredError);
      expect(await currentDutySessions(h.db, 'dev-t-1', TEST_NOW)).toEqual([]);

      // Signed in an hour ago: covers it.
      await h.bus.dispatch(startAt('duty-new', TEST_NOW - hour), h.ctx({ actorUserId: PHARM }));
      await pomSale();
      expect((await currentDutySessions(h.db, 'dev-t-1', TEST_NOW)).map((d) => d.id)).toEqual([
        'duty-new',
      ]);
      expect(
        await new AuthService(h.db, new AttemptLimiter(new MemoryAttemptStore())).pharmacistPresent(
          'dev-t-1',
          null,
          TEST_NOW,
        ),
      ).toBe(true);

      // The shift closes on this till: that duty ends with it, even in the next shift.
      await h.bus.dispatch(
        {
          type: 'shift.closed',
          payload: {
            shiftId: 'shift-t',
            closedAt: iso(TEST_NOW + 1000),
            countedCashUgx: 0,
            expectedCashUgx: 0,
          },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      shiftId = await openTestShift(h, 'shift-2', 0, OWNER);
      await expect(pomSale()).rejects.toBeInstanceOf(PharmacistRequiredError);
      expect(
        await new AuthService(h.db, new AttemptLimiter(new MemoryAttemptStore())).pharmacistPresent(
          'dev-t-1',
          null,
          TEST_NOW + 2000,
        ),
      ).toBe(false);

      // Signing in on duty again after the close covers the new shift.
      await h.bus.dispatch(startAt('duty-next', TEST_NOW + 2000), h.ctx({ actorUserId: PHARM }));
      await pomSale();
    } finally {
      h.close();
    }
  });

  it('a duty sign-in on one till does not cover another till', async () => {
    const h = await setupStaffed();
    try {
      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'compliance.pharmacistOnDuty', value: 'block' },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      await h.bus.dispatch(dutyStart(PHARM), h.ctx({ actorUserId: PHARM }));
      const otherTill = await (
        await import('./command-bus.js')
      ).CommandBus.open(h.db, 'dev-other', 'unenforced');
      const ctx: CommandContext = { ...h.ctx({ actorUserId: CASH }), deviceId: 'dev-other' };
      // The other till needs its own open shift (a shift belongs to one device).
      await otherTill.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-other',
            userId: OWNER,
            openingFloatUgx: 0,
            openedAt: new Date(TEST_NOW).toISOString(),
          },
        },
        { ...ctx, actorUserId: OWNER },
      );
      await expect(
        otherTill.dispatch(
          {
            type: 'sale.completed',
            payload: salePayload({
              productId: 'p-pom',
              batchId: 'b-pom',
              extra: { shiftId: 'shift-other' },
            }),
          },
          ctx,
        ),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);
    } finally {
      h.close();
    }
  });

  it('warn allows the sale; the override is recorded only when logOverrides is also on', async () => {
    const h = await setupStaffed();
    try {
      const set = (
        key: 'compliance.pharmacistOnDuty' | 'compliance.logOverrides',
        value: string | boolean,
      ) =>
        h.bus.dispatch(
          { type: 'setting.changed', payload: { key, value } },
          h.ctx({ actorUserId: OWNER }),
        );
      await set('compliance.pharmacistOnDuty', 'warn');
      const withOverride = () =>
        salePayload({
          productId: 'p-pom',
          batchId: 'b-pom',
          extra: { complianceOverrides: [{ ruleId: 'pharmacist_on_duty', reason: 'queue' }] },
        });
      const quiet = await h.bus.dispatch(
        { type: 'sale.completed', payload: withOverride() },
        h.ctx({ actorUserId: CASH }),
      );
      expect(quiet.payload.complianceOverrides).toBeUndefined();
      expect(await h.db.selectFrom('compliance_overrides').selectAll().execute()).toHaveLength(0);

      await set('compliance.logOverrides', true);
      const logged = await h.bus.dispatch(
        { type: 'sale.completed', payload: withOverride() },
        h.ctx({ actorUserId: CASH }),
      );
      expect(logged.payload.complianceOverrides).toHaveLength(1);
      const rows = await h.db.selectFrom('compliance_overrides').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        document_id: logged.payload.saleId,
        rule_id: 'pharmacist_on_duty',
      });
    } finally {
      h.close();
    }
  });
});

describe('M14 Q41: the pharmacist-on-duty scope (owner setting)', () => {
  const setting = (h: TestHarness, key: string, value: string) =>
    h.bus.dispatch(
      { type: 'setting.changed', payload: { key, value } as never },
      h.ctx({ actorUserId: OWNER }),
    );

  it('defaults to Class A and B, and the rule itself stays off', async () => {
    const h = await setupStaffed();
    try {
      const st = await loadSettings(h.db);
      expect(st.compliance.pharmacistOnDuty).toBe('off');
      expect(st.compliance.pharmacistOnDutyScope).toBe('classes_a_b');
    } finally {
      h.close();
    }
  });

  it('Class C needs a pharmacist only when the owner widens the scope to A, B and C', async () => {
    const h = await setupStaffed();
    try {
      await setting(h, 'compliance.pharmacistOnDuty', 'block');
      const classC = () => salePayload({ productId: 'p-c', batchId: 'b-c' });
      const classB = () => salePayload({ productId: 'p-pom', batchId: 'b-pom' });

      // default scope: Class B is covered, Class C is not
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: classB() }, h.ctx({ actorUserId: CASH })),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);
      await h.bus.dispatch(
        { type: 'sale.completed', payload: classC() },
        h.ctx({ actorUserId: CASH }),
      );

      // widened scope: Class C now needs a pharmacist too
      await setting(h, 'compliance.pharmacistOnDutyScope', 'classes_a_b_c');
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: classC() }, h.ctx({ actorUserId: CASH })),
      ).rejects.toBeInstanceOf(PharmacistRequiredError);
      await h.bus.dispatch(
        { type: 'sale.completed', payload: classC() },
        h.ctx({ actorUserId: CASH, approverUserId: PHARM }),
      );

      // narrowed again
      await setting(h, 'compliance.pharmacistOnDutyScope', 'classes_a_b');
      await h.bus.dispatch(
        { type: 'sale.completed', payload: classC() },
        h.ctx({ actorUserId: CASH }),
      );
    } finally {
      h.close();
    }
  });

  it('with the rule off the scope changes nothing: no block, no prompt, nothing recorded', async () => {
    const h = await setupStaffed();
    try {
      await setting(h, 'compliance.pharmacistOnDutyScope', 'classes_a_b_c');
      await h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: salePayload({ productId: 'p-pom', batchId: 'b-pom' }),
        },
        h.ctx({ actorUserId: CASH }),
      );
      expect(await h.db.selectFrom('compliance_overrides').selectAll().execute()).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('rejects a scope value that is not one of the two', async () => {
    const h = await setupStaffed();
    try {
      await expect(setting(h, 'compliance.pharmacistOnDutyScope', 'everything')).rejects.toThrow();
    } finally {
      h.close();
    }
  });
});

describe('M10 sign-in service (PIN switching, lockout, approvals)', () => {
  async function service(h: TestHarness, policy?: AttemptPolicy) {
    let now = 1_000_000;
    const limiter = new AttemptLimiter(new MemoryAttemptStore(), () => now, policy);
    return { auth: new AuthService(h.db, limiter), advance: (ms: number) => (now += ms) };
  }

  it('verifies PINs, lists sign-in users, and locks a user out after repeated wrong PINs', async () => {
    const h = await setupStaffed();
    try {
      const { auth, advance } = await service(h, {
        freeAttempts: 3,
        baseLockMs: 30_000,
        maxLockMs: 60_000,
      });
      expect(await auth.hasUsers()).toBe(true);
      expect((await auth.listUsers({ activeOnly: true })).map((u) => u.id).sort()).toEqual(
        [CASH, CLERK, OWNER, PHARM].sort(),
      );
      const ok = await auth.verifyPin(CASH, '3333');
      expect(ok.ok && ok.user.role).toBe('cashier');

      expect(await auth.verifyPin(CASH, '0000')).toMatchObject({
        ok: false,
        reason: 'wrong',
        attemptsLeft: 2,
      });
      expect(await auth.verifyPin(CASH, '0001')).toMatchObject({
        ok: false,
        reason: 'wrong',
        attemptsLeft: 1,
      });
      const locked = await auth.verifyPin(CASH, '0002');
      expect(locked).toMatchObject({ ok: false, reason: 'locked', retryAfterMs: 30_000 });
      // Even the RIGHT PIN is refused while locked.
      expect(await auth.verifyPin(CASH, '3333')).toMatchObject({ ok: false, reason: 'locked' });
      // Another user is unaffected.
      expect((await auth.verifyPin(PHARM, '2222')).ok).toBe(true);
      advance(30_001);
      expect((await auth.verifyPin(CASH, '3333')).ok).toBe(true);

      expect(await auth.verifyPin('usr-ghost', '1234')).toMatchObject({
        ok: false,
        reason: 'unknown',
      });
      // Passwords have their own counter and hash.
      expect((await auth.verifyPassword(OWNER, 'password-123')).ok).toBe(true);
      expect((await auth.verifyPassword(OWNER, 'nope')).ok).toBe(false);
      expect(await auth.verifyPassword(CASH, 'anything')).toMatchObject({
        ok: false,
        reason: 'no_credential',
      });
    } finally {
      h.close();
    }
  });

  it('offers only eligible approvers and refuses an approver who lacks the permission', async () => {
    const h = await setupStaffed();
    try {
      const { auth } = await service(h);
      const voidApprovers = (await auth.listApprovers('sale.void', CASH)).map((u) => u.id).sort();
      expect(voidApprovers).toEqual([OWNER, PHARM].sort());
      expect(await auth.approve(CLERK, '4444', 'sale.void')).toMatchObject({
        ok: false,
        reason: 'cannot_approve',
      });
      expect(await auth.approve(CASH, '3333', 'sale.void', CASH)).toMatchObject({
        ok: false,
        reason: 'cannot_approve',
      });
      const ok = await auth.approve(PHARM, '2222', 'sale.void', CASH);
      expect(ok.ok).toBe(true);
      expect((await auth.approve(OWNER, '9999', 'sale.void', CASH)).ok).toBe(false);
      // A deactivated user can no longer sign in or approve.
      await h.bus.dispatch(
        { type: 'user.updated', payload: { userId: PHARM, fields: { active: false } } },
        h.ctx({ actorUserId: OWNER }),
      );
      expect(await auth.verifyPin(PHARM, '2222')).toMatchObject({ ok: false, reason: 'inactive' });
      expect((await auth.listApprovers('sale.void', CASH)).map((u) => u.id)).toEqual([OWNER]);
    } finally {
      h.close();
    }
  });

  it('a changed PIN works at once and the old one stops', async () => {
    const h = await setupStaffed();
    try {
      const { auth } = await service(h);
      const payload = await buildCredentialPayload(
        CASH,
        'pin',
        '8080',
        new Date(TEST_NOW).toISOString(),
        COSTS,
      );
      await h.bus.dispatch({ type: 'user.credential_set', payload }, h.ctx({ actorUserId: CASH }));
      expect((await auth.verifyPin(CASH, '8080')).ok).toBe(true);
      expect((await auth.verifyPin(CASH, '3333')).ok).toBe(false);
    } finally {
      h.close();
    }
  });
});

describe('M10 audit viewer is generated from ops', () => {
  it('lists who did what and who approved, filters, and survives a projection rebuild', async () => {
    const h = await setupStaffed();
    try {
      const sale = salePayload({ productId: 'p-otc', batchId: 'b-otc', discountUgx: 200 });
      await h.bus.dispatch(
        { type: 'sale.completed', payload: sale },
        h.ctx({ actorUserId: CASH, approverUserId: PHARM }),
      );
      await h.bus.dispatch(
        { type: 'sale.completed', payload: salePayload({ productId: 'p-otc', batchId: 'b-otc' }) },
        h.ctx({ actorUserId: CASH }),
      );
      await h.bus.dispatch(
        { type: 'setting.changed', payload: { key: 'compliance.logOverrides', value: false } },
        h.ctx({ actorUserId: OWNER }),
      );

      const all = await listAuditEntries(h.db, { limit: 200 });
      expect(all.entries.length).toBeGreaterThan(8);
      expect(all.entries[0]?.atMs).toBeGreaterThanOrEqual(all.entries[1]?.atMs ?? 0); // newest first

      const approved = await listAuditEntries(h.db, { approvedOnly: true });
      expect(approved.entries).toHaveLength(1);
      expect(approved.entries[0]).toMatchObject({
        actorUserId: CASH,
        approverUserId: PHARM,
        type: 'sale.completed',
        category: 'sales',
      });
      expect(approved.entries[0]?.summary).toMatch(/discount UGX 200/);

      const bySettings = await listAuditEntries(h.db, { categories: ['settings'] });
      expect(bySettings.entries.map((e) => e.actorUserId)).toEqual([OWNER]);
      const byCashier = await listAuditEntries(h.db, { actorUserId: CASH, categories: ['sales'] });
      expect(byCashier.entries).toHaveLength(2);
      const byText = await listAuditEntries(h.db, { text: 'discount' });
      expect(byText.entries).toHaveLength(1);
      // Paging: a page of 3 carries on from where it stopped.
      const p1 = await listAuditEntries(h.db, { limit: 3 });
      const p2 = await listAuditEntries(h.db, { limit: 3, before: p1.nextBefore });
      expect(p1.entries).toHaveLength(3);
      expect(new Set([...p1.entries, ...p2.entries].map((e) => e.opId)).size).toBe(6);

      // The projections rebuild to the same users, and the hash chain verifies.
      const before = await h.db.selectFrom('users').selectAll().orderBy('id').execute();
      await rebuildProjections(h.db);
      expect(await h.db.selectFrom('users').selectAll().orderBy('id').execute()).toEqual(before);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });
});

describe('PINs kept on each device', () => {
  const auth = (h: TestHarness) =>
    new AuthService(h.db, new AttemptLimiter(new MemoryAttemptStore()));
  const at = new Date(TEST_NOW).toISOString();

  async function addHere(h: TestHarness, id: string, role: Role, pin: string) {
    const { payload, pinHash } = await buildUserCreatedWithDevicePin(
      {
        userId: id,
        displayName: id,
        role,
        pin,
        password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
        createdAt: at,
      },
      COSTS,
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: OWNER }));
    await saveDevicePinHash(h.db, id, pinHash, at);
    return payload;
  }

  it('a new person: the op holds no PIN, the PIN works on this device only', async () => {
    const h = await setupStaffed();
    try {
      const payload = await addHere(h, 'usr-new', 'cashier', '5555');
      expect(isLockedCredentialHash(payload.pinHash)).toBe(true);
      const op = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'user.created')
        .orderBy('seq', 'desc')
        .executeTakeFirstOrThrow();
      expect(op.payload).toContain(payload.pinHash);
      const a = auth(h);
      expect(await a.verifyPin('usr-new', '5555')).toMatchObject({
        ok: true,
        pinOnThisDevice: true,
      });
      // Another till has the same ops but not this device's table.
      await h.db.deleteFrom('local_pins').execute();
      expect((await a.getUser('usr-new'))?.hasPin).toBe(false);
      expect(await a.verifyPin('usr-new', '5555')).toMatchObject({
        ok: false,
        reason: 'no_credential',
      });
    } finally {
      h.close();
    }
  });

  it('an older shared PIN works until a PIN is set here, then only the new one does', async () => {
    const h = await setupStaffed();
    try {
      const a = auth(h);
      expect(await a.verifyPin(CASH, '3333')).toMatchObject({ ok: true, pinOnThisDevice: false });
      await saveDevicePin(h.db, CASH, '6789', at, COSTS);
      expect((await a.verifyPin(CASH, '3333')).ok).toBe(false);
      expect(await a.verifyPin(CASH, '6789')).toMatchObject({ ok: true, pinOnThisDevice: true });
    } finally {
      h.close();
    }
  });

  it('a recorded PIN change ends the shared PIN everywhere and keeps the one here', async () => {
    const h = await setupStaffed();
    try {
      await saveDevicePin(h.db, CASH, '6789', at, COSTS);
      await h.bus.dispatch(
        { type: 'user.credential_set', payload: pinChangedPayload(CASH, at) },
        h.ctx({ actorUserId: CASH }),
      );
      const row = await h.db
        .selectFrom('users')
        .select('pin_hash')
        .where('id', '=', CASH)
        .executeTakeFirstOrThrow();
      expect(isLockedCredentialHash(row.pin_hash)).toBe(true);
      expect((await auth(h).verifyPin(CASH, '6789')).ok).toBe(true);
      // The audit trail still shows the change.
      const audit = await listAuditEntries(h.db, { categories: ['users'], limit: 50 });
      expect(audit.entries.some((e) => e.summary.startsWith('PIN changed'))).toBe(true);
    } finally {
      h.close();
    }
  });

  it('sets a PIN here with the person’s own password, or a user manager’s', async () => {
    const h = await setupStaffed();
    try {
      await addHere(h, 'usr-p2', 'pharmacist', '135790');
      await addHere(h, 'usr-c2', 'cashier', '2468');
      await h.db.deleteFrom('local_pins').execute();
      const a = auth(h);
      const base = { password: 'password-123', setAt: at, costs: COSTS };
      // Their own password; a short PIN for a pharmacist is refused first.
      expect(
        await a.setPinHere(h.db, { ...base, userId: 'usr-p2', helperId: 'usr-p2', pin: '1234' }),
      ).toMatchObject({ ok: false, reason: 'bad_pin' });
      expect(
        await a.setPinHere(h.db, { ...base, userId: 'usr-p2', helperId: 'usr-p2', pin: '975310' }),
      ).toMatchObject({ ok: true, pinOnThisDevice: true });
      expect((await a.verifyPin('usr-p2', '975310')).ok).toBe(true);
      // Someone without a password needs a user manager; a cashier cannot help.
      expect(
        await a.setPinHere(h.db, { ...base, userId: 'usr-c2', helperId: CASH, pin: '8080' }),
      ).toMatchObject({ ok: false, reason: 'cannot_approve' });
      expect(
        await a.setPinHere(h.db, {
          ...base,
          userId: 'usr-c2',
          helperId: OWNER,
          password: 'wrong-pass',
          pin: '8080',
        }),
      ).toMatchObject({ ok: false, reason: 'wrong' });
      expect(
        await a.setPinHere(h.db, { ...base, userId: 'usr-c2', helperId: OWNER, pin: '8080' }),
      ).toMatchObject({ ok: true });
      expect((await a.verifyPin('usr-c2', '8080')).ok).toBe(true);
      // Once there is a PIN here, this is not the way to change it.
      expect(
        await a.setPinHere(h.db, { ...base, userId: 'usr-c2', helperId: OWNER, pin: '9090' }),
      ).toMatchObject({ ok: false, reason: 'has_pin' });
      // An owner's PIN needs an owner: a pharmacist cannot set it.
      await h.db.deleteFrom('local_pins').execute();
      await h.bus.dispatch(
        { type: 'user.credential_set', payload: pinChangedPayload(OWNER, at) },
        h.ctx({ actorUserId: OWNER }),
      );
      expect(
        await a.setPinHere(h.db, { ...base, userId: OWNER, helperId: PHARM, pin: '112233' }),
      ).toMatchObject({ ok: false, reason: 'cannot_approve' });
    } finally {
      h.close();
    }
  });
});

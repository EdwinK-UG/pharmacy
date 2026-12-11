/**
 * R1-P3: after an ordinary sale the alerts cycle looks only at what the sale moved and stops
 * there, with no e-mail work and no re-count; anything that changes alerts still runs the whole
 * cycle. Made-up data only.
 */
import { CommandBus, quickAddProduct, type CommandContext } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteExecutor,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ledger: null as null | { db: unknown; bus: unknown; deviceId: string },
  user: null as null | { id: string },
  calls: { queue: 0, digests: 0, deliver: 0, centre: 0 },
  failQueueOnce: false,
}));

vi.mock('../db/client.js', () => ({ getAppLedger: () => Promise.resolve(h.ledger) }));
vi.mock('../auth/session.js', () => ({ getCurrentUser: () => h.user }));
vi.mock('../tenant.js', () => ({
  getActiveTenantIdentity: () => ({ tradingName: 'Test Pharmacy' }),
}));
vi.mock('./transport.js', () => ({
  getEmailTransport: () => ({
    id: 'test',
    status: () => Promise.resolve({ available: false, reason: 'test' }),
    send: () => Promise.reject(new Error('not used')),
  }),
}));
vi.mock('@dawa/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@dawa/core')>();
  return {
    ...core,
    queueImmediateNotifications: (...a: Parameters<typeof core.queueImmediateNotifications>) => {
      h.calls.queue += 1;
      if (h.failQueueOnce) {
        h.failQueueOnce = false;
        return Promise.reject(new Error('queue failed'));
      }
      return core.queueImmediateNotifications(...a);
    },
    queueDueDigests: (...a: Parameters<typeof core.queueDueDigests>) => {
      h.calls.digests += 1;
      return core.queueDueDigests(...a);
    },
    deliverDueOutbox: (...a: Parameters<typeof core.deliverDueOutbox>) => {
      h.calls.deliver += 1;
      return core.deliverDueOutbox(...a);
    },
    loadNotificationCentre: (...a: Parameters<typeof core.loadNotificationCentre>) => {
      h.calls.centre += 1;
      return core.loadNotificationCentre(...a);
    },
  };
});

const DEVICE = 'dev-web-1';
const T0 = Date.UTC(2026, 10, 28, 9, 0);

/** Counts what is sent to SQLite. */
class CountingExecutor implements SqliteExecutor {
  readonly dialectKind: SqliteExecutor['dialectKind'];
  statements = 0;
  constructor(readonly inner: SqliteExecutor) {
    this.dialectKind = inner.dialectKind;
  }
  execute: SqliteExecutor['execute'] = (q, p) => {
    this.statements += 1;
    return this.inner.execute(q, p);
  };
  beginTransaction = () => this.inner.beginTransaction();
  commitTransaction = () => this.inner.commitTransaction();
  rollbackTransaction = () => this.inner.rollbackTransaction();
  getPragmaStatus = () => this.inner.getPragmaStatus();
  close = () => this.inner.close();
}

let db: ReturnType<typeof createDawaDb<LedgerDatabase>>;
let bus: CommandBus;
let exec: CountingExecutor;
let tick = 0;
const ctx = (): CommandContext => ({
  tenantId: 'ten-local',
  branchId: 'br-main',
  deviceId: DEVICE,
  actorUserId: 'usr-clerk',
  nowMs: T0 + (tick += 10),
});

async function stocked(productId: string, qtyBase: number): Promise<void> {
  await quickAddProduct(
    bus,
    {
      productId,
      brandName: `Test ${productId}`,
      regClass: 'OTC',
      units: [
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true },
        { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30000, splittable: true },
      ],
    },
    ctx(),
  );
  await bus.dispatch(
    {
      type: 'batch.received',
      payload: {
        batchId: `b-${productId}`,
        productId,
        batchNo: `B-${productId}`,
        expiryDate: '2028-06-01',
        costPerBaseUnit: 200,
        receivedAt: new Date(T0).toISOString(),
        qtyBase,
        movementId: `mov-${productId}`,
      },
    },
    ctx(),
  );
}

let saleNo = 0;
async function sell(productId: string, qtyBase: number): Promise<void> {
  saleNo += 1;
  const saleId = `sale-${String(saleNo)}`;
  await bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId,
        number: `RCP-TEST-${String(saleNo).padStart(6, '0')}`,
        channel: 'retail',
        cashierId: 'usr-clerk',
        shiftId: 'shift-1',
        subtotalUgx: qtyBase * 400,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qtyBase * 400,
        roundingUgx: 0,
        createdAt: new Date(T0).toISOString(),
        lines: [
          {
            lineId: `${saleId}-l1`,
            productId,
            batchId: `b-${productId}`,
            movementId: `${saleId}-m1`,
            unitLevel: 'tablet',
            qty: qtyBase,
            qtyBase,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 200,
          },
        ],
        payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: qtyBase * 400 }],
      },
    },
    ctx(),
  );
}

async function engine() {
  vi.resetModules();
  return import('./engine.js');
}

beforeEach(async () => {
  exec = new CountingExecutor(new NodeSqliteExecutor(':memory:'));
  db = createDawaDb<LedgerDatabase>(exec);
  await runLedgerMigrations(db);
  bus = await CommandBus.open(db, DEVICE, 'unenforced');
  h.ledger = { db, bus, deviceId: DEVICE };
  h.user = { id: 'usr-owner' };
  await bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-1',
        userId: 'usr-clerk',
        openingFloatUgx: 0,
        openedAt: new Date(T0).toISOString(),
      },
    },
    ctx(),
  );
  for (const p of ['p1', 'p2', 'p3']) await stocked(p, 500);
  await stocked('p-low', 150);
  await bus.dispatch(
    {
      type: 'alert_rule.set',
      payload: {
        kind: 'stock',
        scopeType: 'global',
        scopeId: null,
        active: true,
        params: { minQty: 1, unitLevel: 'box' },
      },
    },
    ctx(),
  );
});

afterEach(async () => {
  await db.destroy();
});

const resetCalls = () => {
  h.calls = { queue: 0, digests: 0, deliver: 0, centre: 0 };
  exec.statements = 0;
};

describe('alerts cycle after a sale (R1-P3)', () => {
  it('stops after a few statements when the sale changed no alert, and runs fully when it did', async () => {
    const { runAlertsCycle } = await engine();
    // The first pass, after start-up, is a full one even when asked for changes only.
    const first = await runAlertsCycle('since-last');
    expect(first.changed).toBe(true);

    await sell('p1', 10);
    resetCalls();
    const quiet = await runAlertsCycle('since-last');
    expect(quiet.changed).toBe(false);
    expect(quiet.unread).toBe(first.unread);
    expect(h.calls).toEqual({ queue: 0, digests: 0, deliver: 0, centre: 0 });
    expect(exec.statements).toBeLessThanOrEqual(12);

    // Under the minimum: the alert is raised, mail is queued and the count is redone.
    await sell('p-low', 60);
    resetCalls();
    const low = await runAlertsCycle('since-last');
    expect(low.changed).toBe(true);
    expect(low.raised).toBe(1);
    expect(h.calls).toEqual({ queue: 1, digests: 1, deliver: 1, centre: 1 });
  });

  it('re-counts for a different person, and a full pass always does everything', async () => {
    const { runAlertsCycle } = await engine();
    await runAlertsCycle('full');
    await sell('p1', 10);
    await runAlertsCycle('since-last');

    h.user = { id: 'usr-other' };
    resetCalls();
    const other = await runAlertsCycle('since-last');
    expect(other.changed).toBe(true);
    expect(h.calls.centre).toBe(1);

    resetCalls();
    const full = await runAlertsCycle('full');
    expect(full.changed).toBe(true);
    expect(h.calls).toEqual({ queue: 1, digests: 1, deliver: 1, centre: 1 });
  });
});

describe('mail owed after a failed cycle (PR #172 review)', () => {
  it('a cycle that failed after raising alerts is finished by the next pass, not 10 minutes later', async () => {
    const { runAlertsCycle } = await engine();
    await runAlertsCycle('full');
    await sell('p-low', 60);
    h.failQueueOnce = true;
    await expect(runAlertsCycle('since-last')).rejects.toThrow('queue failed');

    // Nothing new but this device's own alert ops: still, the mail work is owed, so it runs.
    resetCalls();
    const next = await runAlertsCycle('since-last');
    expect(next.changed).toBe(true);
    expect(h.calls).toEqual({ queue: 1, digests: 1, deliver: 1, centre: 1 });

    // Once done, an ordinary quiet pass stops early again.
    await sell('p1', 1);
    resetCalls();
    const quiet = await runAlertsCycle('since-last');
    expect(quiet.changed).toBe(false);
    expect(h.calls).toEqual({ queue: 0, digests: 0, deliver: 0, centre: 0 });
  });
});

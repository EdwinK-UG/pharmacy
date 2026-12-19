/**
 * A receipt printed again is written down (ADR-034): who, which receipt, when, and whether its
 * labels went with it. It shows in the audit view under sales. Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { listAuditEntries } from './audit.js';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { rebuildProjections } from './projections.js';
import { setupHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

async function staffed() {
  const h = await setupHarness();
  for (const [userId, role, actor] of [
    ['usr-owner', 'owner', 'bootstrap'],
    ['usr-cash', 'cashier', 'usr-owner'],
    ['usr-stock', 'stock_clerk', 'usr-owner'],
  ] as const) {
    const payload = await buildUserCreatedPayload(
      {
        userId,
        displayName: userId,
        role,
        pin: '1234',
        password: role === 'owner' ? 'password-123' : null,
        createdAt: '2026-12-13T08:00:00.000Z',
      },
      { pin: FAST, password: FAST },
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
  }
  return h;
}

const reprint = (labels: boolean) =>
  ({
    type: 'receipt.reprinted',
    payload: {
      saleId: 'sale-1',
      receiptNumber: 'RCP-0001-000007',
      at: '2026-12-13T09:15:00.000Z',
      labels,
    },
  }) as const;

describe('receipt reprint record (ADR-034)', () => {
  it('a cashier reprint is written down and shows in the audit view', async () => {
    const h = await staffed();
    try {
      await h.bus.dispatch(reprint(true), h.ctx({ actorUserId: 'usr-cash' }));
      await h.bus.dispatch(reprint(false), h.ctx({ actorUserId: 'usr-cash' }));
      const page = await listAuditEntries(h.db, { categories: ['sales'] });
      const entries = page.entries.filter((e) => e.type === 'receipt.reprinted');
      expect(entries.map((e) => e.summary).sort()).toEqual([
        'Printed receipt RCP-0001-000007 again',
        'Printed receipt RCP-0001-000007 again, with its labels',
      ]);
      expect(entries.every((e) => e.actorName === 'usr-cash')).toBe(true);
      await rebuildProjections(h.db);
    } finally {
      h.close();
    }
  });

  it('only someone who may sell can reprint', async () => {
    const h = await staffed();
    try {
      await expect(
        h.bus.dispatch(reprint(false), h.ctx({ actorUserId: 'usr-stock' })),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
    } finally {
      h.close();
    }
  });
});

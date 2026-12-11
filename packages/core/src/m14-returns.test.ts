import { describe, expect, it } from 'vitest';
import { computeShiftZReport } from './pos-rules.js';
import { rebuildProjections } from './projections.js';
import { loadSettings } from './settings.js';
import { WholesaleValidationError } from './wholesale.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

/**
 * M14, Q23 (answered 2026-11-28): a wholesale return PAYS BACK the part of its value that the
 * invoice no longer owes (cash from the till, or the original non-cash method). Keeping that
 * excess as account credit is a choice per return, and the owner can make it the default.
 */

const BOX = 28_000;

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1');
  await receiveBatch(h, {
    batchId: 'b1',
    productId: 'p1',
    expiryDate: '2028-12-31',
    qtyBase: 10_000,
  });
  await h.bus.dispatch(
    {
      type: 'customer.upserted',
      payload: { customerId: 'c1', fields: { name: 'Acme', type: 'pharmacy' } },
    },
    h.ctx(),
  );
  return h;
}

async function openShift(h: TestHarness, id = 'shift-1'): Promise<void> {
  const open = await h.db.selectFrom('shifts').select('id').where('id', '=', id).executeTakeFirst();
  if (open) return;
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: id,
        userId: 'usr-clerk',
        openingFloatUgx: 50_000,
        openedAt: '2026-11-28T06:00:00.000Z',
      },
    },
    h.ctx(),
  );
}

/**
 * An invoice of `qty` boxes: `paid` UGX settled at the desk in cash, the rest on credit. Cash goes
 * into this till's open shift (review R4-M3), so it is on that shift's Z-report.
 */
async function issue(
  h: TestHarness,
  id: string,
  opts: { customerId: string | null; qty: number; paid: number },
): Promise<void> {
  const total = opts.qty * BOX;
  if (opts.paid > 0) await openShift(h);
  await h.bus.dispatch(
    {
      type: 'wholesale.invoice_issued',
      payload: {
        documentId: `doc-${id}`,
        saleId: `sale-${id}`,
        number: `INV-T1-${id}`,
        deliveryNoteNo: `DN-T1-${id}`,
        customerId: opts.customerId,
        customerName: opts.customerId ? 'Acme' : 'Walk-in',
        cashierId: 'usr-clerk',
        shiftId: opts.paid > 0 ? 'shift-1' : null,
        subtotalUgx: total,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: total,
        createdAt: '2026-11-28T08:00:00.000Z',
        dueDate: opts.paid < total ? '2026-12-28' : null,
        lines: [
          {
            lineId: `ln-${id}`,
            productId: 'p1',
            batchId: 'b1',
            batchNo: 'B1',
            expiryDate: '2028-12-31',
            movementId: `mov-${id}`,
            unitLevel: 'box',
            qty: opts.qty,
            qtyBase: opts.qty * 100,
            unitPriceUgx: BOX,
            discountUgx: 0,
            costBaseUgx: 200,
          },
        ],
        payments:
          opts.paid > 0
            ? [{ paymentId: `pay-${id}`, method: 'cash' as const, amountUgx: opts.paid }]
            : [],
        creditUgx: total - opts.paid,
      },
    },
    h.ctx(),
  );
}

function returnOf(
  id: string,
  inv: string,
  customerId: string | null,
  qty: number,
  extra: Record<string, unknown> = {},
) {
  return {
    creditNoteId: `cn-${id}`,
    number: `CN-T1-${id}`,
    originalDocumentId: `doc-${inv}`,
    customerId,
    reason: 'Wrong item',
    createdAt: '2026-11-28T10:00:00.000Z',
    cashRefundUgx: 0,
    lines: [
      {
        lineId: `rl-${id}`,
        originalLineId: `ln-${inv}`,
        quarantineBatchId: `qb-${id}`,
        movementId: `mov-ret-${id}`,
        unitLevel: 'box',
        qty,
        qtyBase: qty * 100,
        creditUgx: qty * BOX,
      },
    ],
    ...extra,
  };
}

const post = (h: TestHarness, payload: ReturnType<typeof returnOf>) =>
  h.bus.dispatch({ type: 'wholesale.return_posted', payload }, h.ctx());

const setSetting = (h: TestHarness, key: string, value: string) =>
  h.bus.dispatch({ type: 'setting.changed', payload: { key, value } as never }, h.ctx());

const ledgerOf = (h: TestHarness) =>
  h.db
    .selectFrom('customer_ledger')
    .select(['kind', 'debit', 'credit'])
    .where('customer_id', '=', 'c1')
    .where('kind', 'in', ['credit_note', 'refund'])
    .orderBy('id')
    .execute();

describe('M14 Q23: wholesale return excess is paid back by default', () => {
  it('the default setting is pay back', async () => {
    const h = await setup();
    try {
      expect((await loadSettings(h.db)).wholesale.returnExcess).toBe('pay_back');
    } finally {
      h.close();
    }
  });

  it('a paid invoice: the whole credit is excess, so it must be paid back (cash from an open shift)', async () => {
    const h = await setup();
    try {
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 2 * BOX });
      // keeping it as credit is the old behaviour: refused unless chosen
      await expect(post(h, returnOf('1', '1', 'c1', 1))).rejects.toThrow(
        /Pay the customer back UGX 28000/,
      );
      // paying back needs the cash to come out of an open shift
      await expect(post(h, returnOf('1', '1', 'c1', 1, { cashRefundUgx: BOX }))).rejects.toThrow(
        /open shift/,
      );
      await openShift(h);
      const op = await post(
        h,
        returnOf('1', '1', 'c1', 1, { cashRefundUgx: BOX, shiftId: 'shift-1' }),
      );
      expect(op.payload).toMatchObject({
        excessHandling: 'pay_back',
        refundMethod: 'cash',
        appliedToInvoiceUgx: 0,
        cashRefundUgx: BOX,
      });
      // the till took the invoice's cash and paid the refund out: the Z-report nets both
      const z = await computeShiftZReport(h.db, 'shift-1');
      expect(z.expectedCashUgx).toBe(50_000 + 2 * BOX - BOX);
      // account balance: credit note and the refund cancel out
      expect(await ledgerOf(h)).toEqual(
        expect.arrayContaining([
          { kind: 'credit_note', debit: 0, credit: BOX },
          { kind: 'refund', debit: BOX, credit: 0 },
        ]),
      );
      const before = JSON.stringify(await ledgerOf(h));
      await rebuildProjections(h.db);
      expect(JSON.stringify(await ledgerOf(h))).toBe(before);
      expect((await computeShiftZReport(h.db, 'shift-1')).expectedCashUgx).toBe(
        50_000 + 2 * BOX - BOX,
      );
    } finally {
      h.close();
    }
  });

  it('pay back must equal the excess: not less, not more', async () => {
    const h = await setup();
    try {
      await openShift(h);
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 2 * BOX });
      for (const wrong of [BOX - 1_000, BOX + 1_000]) {
        await expect(
          post(h, returnOf('1', '1', 'c1', 1, { cashRefundUgx: wrong, shiftId: 'shift-1' })),
        ).rejects.toBeInstanceOf(WholesaleValidationError);
      }
    } finally {
      h.close();
    }
  });

  it('a per-return choice keeps the excess as account credit: nothing is paid out', async () => {
    const h = await setup();
    try {
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 2 * BOX });
      const op = await post(h, returnOf('1', '1', 'c1', 1, { excessHandling: 'account_credit' }));
      expect(op.payload).toMatchObject({ excessHandling: 'account_credit', cashRefundUgx: 0 });
      expect(await ledgerOf(h)).toEqual([{ kind: 'credit_note', debit: 0, credit: BOX }]);
      expect(await h.db.selectFrom('wholesale_cash_refunds').selectAll().execute()).toHaveLength(0);
      // and money cannot be paid out at the same time
      await expect(
        post(
          h,
          returnOf('2', '1', 'c1', 1, { excessHandling: 'account_credit', cashRefundUgx: 1_000 }),
        ),
      ).rejects.toThrow(/nothing is paid back/);
    } finally {
      h.close();
    }
  });

  it('the owner can make account credit the default; a return can still choose to pay back', async () => {
    const h = await setup();
    try {
      await setSetting(h, 'wholesale.returnExcess', 'account_credit');
      expect((await loadSettings(h.db)).wholesale.returnExcess).toBe('account_credit');
      await issue(h, '1', { customerId: 'c1', qty: 3, paid: 3 * BOX });
      const kept = await post(h, returnOf('1', '1', 'c1', 1));
      expect(kept.payload).toMatchObject({ excessHandling: 'account_credit', cashRefundUgx: 0 });

      await openShift(h);
      const back = await post(
        h,
        returnOf('2', '1', 'c1', 1, {
          excessHandling: 'pay_back',
          cashRefundUgx: BOX,
          shiftId: 'shift-1',
        }),
      );
      expect(back.payload).toMatchObject({ excessHandling: 'pay_back', cashRefundUgx: BOX });
    } finally {
      h.close();
    }
  });

  it('pays back by the original non-cash method with no shift, and the drawer is untouched', async () => {
    const h = await setup();
    try {
      await openShift(h);
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 2 * BOX });
      const op = await post(
        h,
        returnOf('1', '1', 'c1', 1, { cashRefundUgx: BOX, refundMethod: 'momo_mtn' }),
      );
      expect(op.payload).toMatchObject({ excessHandling: 'pay_back', refundMethod: 'momo_mtn' });
      expect(await h.db.selectFrom('wholesale_cash_refunds').selectAll().execute()).toHaveLength(0);
      // the drawer holds the float and the invoice's cash; the mobile-money refund took nothing
      expect((await computeShiftZReport(h.db, 'shift-1')).expectedCashUgx).toBe(50_000 + 2 * BOX);
      expect(await ledgerOf(h)).toEqual(
        expect.arrayContaining([{ kind: 'refund', debit: BOX, credit: 0 }]),
      );
    } finally {
      h.close();
    }
  });

  it('an invoice still owing money: the credit cancels the debt first, so there is nothing to pay back', async () => {
    const h = await setup();
    try {
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 0 });
      const op = await post(h, returnOf('1', '1', 'c1', 1));
      expect(op.payload).toMatchObject({ appliedToInvoiceUgx: BOX, cashRefundUgx: 0 });
      await expect(
        post(h, returnOf('2', '1', 'c1', 1, { cashRefundUgx: BOX, refundMethod: 'momo_mtn' })),
      ).rejects.toThrow(/Nothing to pay back/);
    } finally {
      h.close();
    }
  });

  it('part owed, part paid: only the part the invoice no longer owes is paid back', async () => {
    const h = await setup();
    try {
      await openShift(h);
      // 2 boxes = 56,000; 20,000 paid, 36,000 owed. Returning both: 36,000 cancels the debt,
      // the 20,000 already paid is the excess.
      await issue(h, '1', { customerId: 'c1', qty: 2, paid: 20_000 });
      const both = returnOf('1', '1', 'c1', 2, { cashRefundUgx: 20_000, shiftId: 'shift-1' });
      const op = await post(h, both);
      expect(op.payload).toMatchObject({ appliedToInvoiceUgx: 36_000, cashRefundUgx: 20_000 });
      const inv = await h.db
        .selectFrom('sales_documents')
        .select(['credited_ugx', 'status'])
        .where('id', '=', 'doc-1')
        .executeTakeFirstOrThrow();
      expect(inv.credited_ugx).toBe(36_000);
    } finally {
      h.close();
    }
  });

  it('a walk-in has no account: always paid back, never kept as credit', async () => {
    const h = await setup();
    try {
      await openShift(h);
      await issue(h, '1', { customerId: null, qty: 1, paid: BOX });
      await expect(
        post(h, returnOf('1', '1', null, 1, { excessHandling: 'account_credit' })),
      ).rejects.toThrow(/walk-in/i);
      // the owner's account-credit default does not apply to a walk-in: it is paid back
      await setSetting(h, 'wholesale.returnExcess', 'account_credit');
      await expect(post(h, returnOf('1', '1', null, 1))).rejects.toThrow(/Pay the customer back/);
      const op = await post(
        h,
        returnOf('1', '1', null, 1, { cashRefundUgx: BOX, shiftId: 'shift-1' }),
      );
      expect(op.payload.excessHandling).toBe('pay_back');
    } finally {
      h.close();
    }
  });

  it('rejects a bad setting value or a bad handling value', async () => {
    const h = await setup();
    try {
      await expect(setSetting(h, 'wholesale.returnExcess', 'maybe')).rejects.toThrow();
      await issue(h, '1', { customerId: 'c1', qty: 1, paid: BOX });
      await expect(
        post(h, returnOf('1', '1', 'c1', 1, { excessHandling: 'maybe' })),
      ).rejects.toThrow();
    } finally {
      h.close();
    }
  });
});

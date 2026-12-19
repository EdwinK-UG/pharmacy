import { describe, expect, it } from 'vitest';
import { computeShiftZReport } from './pos-rules.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import { deriveWholesaleOrder, type OrderProductInput } from './wholesale-order.js';
import { WholesaleValidationError } from './wholesale.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_ASOF,
  type TestHarness,
} from './test-harness.js';

async function openShift(h: TestHarness, id = 'shift-1'): Promise<void> {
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

function invoice(
  id: string,
  opts: {
    customerId: string | null;
    batchId: string;
    batchNo: string;
    expiry: string;
    reason?: string | null;
    qty?: number;
    shiftId?: string | null;
  },
) {
  const qty = opts.qty ?? 2;
  const total = qty * 28_000;
  return {
    documentId: `doc-${id}`,
    saleId: `sale-${id}`,
    number: `INV-T1-${id}`,
    deliveryNoteNo: `DN-T1-${id}`,
    customerId: opts.customerId,
    customerName: opts.customerId ? 'Acme' : 'Walk-in',
    cashierId: 'usr-clerk',
    shiftId: opts.shiftId ?? null,
    subtotalUgx: total,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: total,
    createdAt: '2026-11-28T08:00:00.000Z',
    dueDate: null,
    lines: [
      {
        lineId: `ln-${id}`,
        productId: 'p1',
        batchId: opts.batchId,
        batchNo: opts.batchNo,
        expiryDate: opts.expiry,
        movementId: `mov-${id}`,
        unitLevel: 'box',
        qty,
        qtyBase: qty * 100,
        unitPriceUgx: 28_000,
        discountUgx: 0,
        costBaseUgx: 200,
        ...(opts.reason !== undefined ? { shelfLifeOverrideReason: opts.reason } : {}),
      },
    ],
    payments: [{ paymentId: `pay-${id}`, method: 'cash' as const, amountUgx: total }],
    creditUgx: 0,
  };
}

function ret(
  id: string,
  opts: {
    customerId: string | null;
    docId: string;
    lineId: string;
    credit: number;
    cash: number;
    shiftId?: string | null;
  },
) {
  return {
    creditNoteId: `cn-${id}`,
    number: `CN-T1-${id}`,
    originalDocumentId: opts.docId,
    customerId: opts.customerId,
    reason: 'Wrong item',
    createdAt: '2026-11-28T10:00:00.000Z',
    cashRefundUgx: opts.cash,
    ...(opts.shiftId !== undefined ? { shiftId: opts.shiftId } : {}),
    lines: [
      {
        lineId: `rl-${id}`,
        originalLineId: opts.lineId,
        quarantineBatchId: `qb-${id}`,
        movementId: `mov-ret-${id}`,
        unitLevel: 'box',
        qty: 1,
        qtyBase: 100,
        creditUgx: opts.credit,
      },
    ],
  };
}

describe('M07 carry-over: cash refunds in the shift Z-report', () => {
  it('nets a walk-in cash refund from expected cash and survives a rebuild', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1');
      await receiveBatch(h, {
        batchId: 'b-long',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await openShift(h);
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoice('1', {
            customerId: null,
            batchId: 'b-long',
            batchNo: 'B-LONG',
            expiry: '2028-12-31',
            shiftId: 'shift-1',
          }),
        },
        h.ctx(),
      );
      const before = await computeShiftZReport(h.db, 'shift-1');
      expect(before.expectedCashUgx).toBe(50_000 + 56_000);

      // walk-in partial credit must be refunded in full (no account to hold it)
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.return_posted',
            payload: ret('1', {
              customerId: null,
              docId: 'doc-1',
              lineId: 'ln-1',
              credit: 28_000,
              cash: 10_000,
              shiftId: 'shift-1',
            }),
          },
          h.ctx(),
        ),
      ).rejects.toThrow(WholesaleValidationError);
      // unknown shift is rejected
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.return_posted',
            payload: ret('1', {
              customerId: null,
              docId: 'doc-1',
              lineId: 'ln-1',
              credit: 28_000,
              cash: 28_000,
              shiftId: 'nope',
            }),
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/Unknown shift/);

      // a cash refund needs an open shift: none given, or one that is closed, is refused
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.return_posted',
            payload: ret('1', {
              customerId: null,
              docId: 'doc-1',
              lineId: 'ln-1',
              credit: 28_000,
              cash: 28_000,
            }),
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/open shift/);
      // a shift of the other till, opened and closed yesterday (this till keeps its own open one)
      const other = await h.secondDevice();
      await other.bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-closed',
            userId: 'usr-clerk',
            openingFloatUgx: 0,
            openedAt: '2026-11-27T06:00:00.000Z',
          },
        },
        other.ctx(),
      );
      await other.bus.dispatch(
        {
          type: 'shift.closed',
          payload: {
            shiftId: 'shift-closed',
            closedAt: '2026-11-27T20:00:00.000Z',
            countedCashUgx: 0,
            expectedCashUgx: 0,
          },
        },
        other.ctx(),
      );
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.return_posted',
            payload: ret('1', {
              customerId: null,
              docId: 'doc-1',
              lineId: 'ln-1',
              credit: 28_000,
              cash: 28_000,
              shiftId: 'shift-closed',
            }),
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/open on this device/);
      await h.bus.dispatch(
        {
          type: 'wholesale.return_posted',
          payload: ret('1', {
            customerId: null,
            docId: 'doc-1',
            lineId: 'ln-1',
            credit: 28_000,
            cash: 28_000,
            shiftId: 'shift-1',
          }),
        },
        h.ctx(),
      );
      const after = await computeShiftZReport(h.db, 'shift-1');
      expect(after.cashRefundsUgx).toBe(28_000);
      expect(after.expectedCashUgx).toBe(50_000 + 56_000 - 28_000);

      await rebuildProjections(h.db);
      expect((await computeShiftZReport(h.db, 'shift-1')).expectedCashUgx).toBe(78_000);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('carries the applied invoice credit in the payload (order independent)', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1');
      await receiveBatch(h, {
        batchId: 'b-long',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await h.bus.dispatch(
        {
          type: 'customer.upserted',
          payload: { customerId: 'c1', fields: { name: 'Acme', type: 'pharmacy' } },
        },
        h.ctx(),
      );
      // cash on the invoice goes into this till's open shift
      await openShift(h);
      const inv = invoice('1', {
        customerId: 'c1',
        batchId: 'b-long',
        batchNo: 'B-LONG',
        expiry: '2028-12-31',
        shiftId: 'shift-1',
      });
      await h.bus.dispatch({ type: 'wholesale.invoice_issued', payload: inv }, h.ctx());
      // paid in full, so nothing is outstanding on the invoice: the owner-chosen "keep as account
      // credit" leaves the whole credit on the account (the default, pay back, is tested in M14)
      const op = await h.bus.dispatch(
        {
          type: 'wholesale.return_posted',
          payload: {
            ...ret('1', {
              customerId: 'c1',
              docId: 'doc-1',
              lineId: 'ln-1',
              credit: 28_000,
              cash: 0,
            }),
            excessHandling: 'account_credit' as const,
          },
        },
        h.ctx(),
      );
      expect(op.payload.appliedToInvoiceUgx).toBe(0);
    } finally {
      h.close();
    }
  });
});

describe('M07 carry-over: minimum shelf life is enforced by the command layer', () => {
  it('rejects a short-dated line without a reason, accepts it with one', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1');
      // asOf 2026-11-28, default minimum 6 months -> 2027-02-28 is short-dated
      await receiveBatch(h, {
        batchId: 'b-short',
        productId: 'p1',
        expiryDate: '2027-02-28',
        qtyBase: 1000,
      });
      await openShift(h);
      const base = {
        customerId: null,
        batchId: 'b-short',
        batchNo: 'B-SHORT',
        expiry: '2027-02-28',
        shiftId: 'shift-1',
      };
      await expect(
        h.bus.dispatch({ type: 'wholesale.invoice_issued', payload: invoice('1', base) }, h.ctx()),
      ).rejects.toThrow(/minimum shelf life/);
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.invoice_issued', payload: invoice('1', { ...base, reason: '   ' }) },
          h.ctx(),
        ),
      ).rejects.toThrow(/reason is required/);
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoice('1', { ...base, reason: 'Customer will use within 2 months' }),
        },
        h.ctx(),
      );
    } finally {
      h.close();
    }
  });

  it('honours the customer minimum and the setting at zero', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1');
      await receiveBatch(h, {
        batchId: 'b-mid',
        productId: 'p1',
        expiryDate: '2027-02-28',
        qtyBase: 1000,
      });
      await openShift(h);
      const base = { batchId: 'b-mid', batchNo: 'B-MID', expiry: '2027-02-28', shiftId: 'shift-1' };
      // customer accepts 2 months: fine without a reason
      await h.bus.dispatch(
        {
          type: 'customer.upserted',
          payload: {
            customerId: 'c1',
            fields: { name: 'Acme', type: 'pharmacy', minShelfLifeMonths: 2 },
          },
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoice('1', { ...base, customerId: 'c1', qty: 1 }),
        },
        h.ctx(),
      );
      // the guard is off when the owner sets the minimum to 0
      await h.bus.dispatch(
        { type: 'setting.changed', payload: { key: 'wholesale.minShelfLifeMonths', value: 0 } },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoice('2', { ...base, customerId: null, qty: 1 }),
        },
        h.ctx(),
      );
    } finally {
      h.close();
    }
  });
});

describe('M07 carry-over: pack split at a batch boundary', () => {
  it('refuses to split a non-splittable pack across two batches', () => {
    const product: OrderProductInput = {
      id: 'p1',
      brandName: 'Cough Syrup',
      regClass: 'OTC',
      units: [
        { level: 'bottle', name: 'Bottle', baseQty: 1, sellPriceUgx: 5000, splittable: false },
        {
          level: 'carton',
          name: 'Carton (12)',
          baseQty: 12,
          sellPriceUgx: 50000,
          splittable: false,
        },
      ],
      priceBreaks: [],
      batches: [
        {
          batchId: 'a',
          batchNo: 'A',
          expiryDate: '2028-01-31',
          qtyBase: 30,
          costPerBaseUnit: 100,
          status: 'available',
        },
        {
          batchId: 'b',
          batchNo: 'B',
          expiryDate: '2028-06-30',
          qtyBase: 100,
          costPerBaseUnit: 100,
          status: 'available',
        },
      ],
    } as unknown as OrderProductInput;
    const res = deriveWholesaleOrder({
      items: [{ key: 'k1', productId: 'p1', unitLevel: 'carton', qty: 4, discountUgx: 0 }],
      products: new Map([['p1', product]]),
      asOfDateIso: TEST_ASOF,
      minShelfLifeMonths: 0,
      minMarginPercent: 0,
    });
    // 4 cartons = 48 bottles; batch A holds 30 -> 2 cartons + 6 loose bottles from A
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors[0]?.message).toMatch(/non-splittable/);
  });
});

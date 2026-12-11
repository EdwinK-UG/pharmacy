import { afterEach, describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { quickAddProduct } from './catalogue-seeds.js';
import type { CommandContext } from './command-bus.js';
import { ugx } from './money.js';
import type { Role } from './permissions.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';
import { baseQty } from './units.js';
import { deriveWholesaleOrder, type OrderItemInput } from './wholesale-order.js';

/**
 * Review R4-M1 and R4-M3 (wholesale desk):
 *  - a unit price typed below the price the app itself would charge is a discount, so it needs
 *    `sale.discount` (a PIN from someone who holds it), as a discount on the line would; and so
 *    does a price below the owner's minimum margin;
 *  - cash taken on an invoice goes into a drawer: the shift must be open on THIS device.
 * Both are rules for new local dispatches only: a ledger already holding such invoices replays.
 */

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const OWNER = 'usr-owner';
const PHARM = 'usr-pharm';
const REP = 'usr-rep';
const DISP = 'usr-disp';

const UNITS = [
  { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true },
  { level: 'strip', name: 'Strip (10)', baseQty: 10, sellPriceUgx: 3500, splittable: true },
  { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30000, splittable: true },
];
// Customer price list: boxes are cheaper from 5 up.
const BREAKS = [
  { unitLevel: 'box', minQty: 1, priceUgx: 29000 },
  { unitLevel: 'box', minQty: 5, priceUgx: 27000 },
];
// 60 tablets left in the early batch, plenty in the late one. Cost 200 per tablet everywhere, so
// the 5 % minimum margin floor is 210 a tablet, 2,100 a strip, 21,000 a box.
const BATCHES = [
  { id: 'b-early', no: 'AMX-E', expiry: '2028-06-30', qty: 60 },
  { id: 'b-late', no: 'AMX-L', expiry: '2028-12-31', qty: 5000 },
];

async function addUser(h: TestHarness, id: string, role: Role, pin: string): Promise<void> {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: id,
      role,
      pin,
      password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
      createdAt: new Date(TEST_NOW).toISOString(),
    },
    { pin: FAST, password: FAST },
  );
  await h.bus.dispatch(
    { type: 'user.created', payload },
    h.ctx({ actorUserId: role === 'owner' ? 'bootstrap' : OWNER }),
  );
}

const open: TestHarness[] = [];
afterEach(() => {
  while (open.length) open.pop()?.close();
});

async function staffed(): Promise<TestHarness> {
  const h = await setupHarness('dev-ws');
  open.push(h);
  await addProduct(h, 'p-amox', { brandName: 'Amoxyl 500', regClass: 'OTC' }, UNITS);
  for (const b of BATCHES) {
    await receiveBatch(h, {
      batchId: b.id,
      productId: 'p-amox',
      batchNo: b.no,
      expiryDate: b.expiry,
      qtyBase: b.qty,
    });
  }
  await addUser(h, OWNER, 'owner', '1111');
  await addUser(h, PHARM, 'pharmacist', '2222');
  await addUser(h, REP, 'sales_rep', '3333');
  await addUser(h, DISP, 'dispenser', '4444');
  const owner = h.ctx({ actorUserId: OWNER });
  await h.bus.dispatch(
    {
      type: 'price_list.upserted',
      payload: { priceListId: 'pl-ws', fields: { name: 'Wholesale', kind: 'wholesale' } },
    },
    owner,
  );
  for (const b of BREAKS) {
    await h.bus.dispatch(
      {
        type: 'price_list_item.set',
        payload: { priceListId: 'pl-ws', productId: 'p-amox', ...b },
      },
      h.ctx({ actorUserId: OWNER }),
    );
  }
  await h.bus.dispatch(
    {
      type: 'customer.upserted',
      payload: {
        customerId: 'c-1',
        createdAt: new Date(TEST_NOW).toISOString(),
        fields: { name: 'Kisenyi Pharmacy', type: 'pharmacy', priceListId: 'pl-ws' },
      },
    },
    h.ctx({ actorUserId: OWNER }),
  );
  return h;
}

/** Extra batches and price breaks a test adds (also dispatched to the ledger by the test). */
const extra: {
  batches: typeof BATCHES;
  breaks: typeof BREAKS;
  products: { id: string; units: typeof UNITS; batches: typeof BATCHES; breaks: typeof BREAKS }[];
} = { batches: [], breaks: [], products: [] };
afterEach(() => {
  extra.batches = [];
  extra.breaks = [];
  extra.products = [];
});

/**
 * A second product, `p-para`, sold by the tablet, a pack of 30 and a box of 100: sizes that do not
 * divide each other (PR #166 review 3). Added to the ledger and to the order screen's products.
 */
async function addPackOf30(
  h: TestHarness,
  units: typeof UNITS,
  breaks: typeof BREAKS,
  batches: typeof BATCHES,
): Promise<void> {
  const owner = h.ctx({ actorUserId: OWNER });
  await quickAddProduct(
    h.bus,
    { productId: 'p-para', brandName: 'Paracetamol 500', regClass: 'OTC', units },
    owner,
  );
  for (const b of batches) {
    await h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: b.id,
          productId: 'p-para',
          batchNo: b.no,
          expiryDate: b.expiry,
          costPerBaseUnit: 200,
          receivedAt: new Date(TEST_NOW).toISOString(),
          qtyBase: b.qty,
          movementId: `mov-rcv-${b.id}`,
        },
      },
      owner,
    );
  }
  for (const b of breaks) {
    await h.bus.dispatch(
      { type: 'price_list_item.set', payload: { priceListId: 'pl-ws', productId: 'p-para', ...b } },
      owner,
    );
  }
  extra.products = [{ id: 'p-para', units, batches, breaks }];
}

const orderProducts = (withBreaks: boolean, stock: ReadonlyMap<string, number>) =>
  new Map([
    [
      'p-amox',
      {
        id: 'p-amox',
        brandName: 'Amoxyl 500',
        regClass: 'OTC',
        units: UNITS,
        batches: [...extra.batches, ...BATCHES].map((b) => ({
          id: b.id,
          productId: 'p-amox',
          batchNo: b.no,
          expiryDate: b.expiry,
          status: 'available' as const,
          qtyBase: baseQty(stock.get(b.id) ?? 0),
          costPerBaseUnit: ugx(200),
        })),
        priceBreaks: withBreaks ? [...BREAKS, ...extra.breaks] : [],
      },
    ],
    ...extra.products.map(
      (p) =>
        [
          p.id,
          {
            id: p.id,
            brandName: p.id,
            regClass: 'OTC',
            units: p.units,
            batches: p.batches.map((b) => ({
              id: b.id,
              productId: p.id,
              batchNo: b.no,
              expiryDate: b.expiry,
              status: 'available' as const,
              qtyBase: baseQty(stock.get(b.id) ?? 0),
              costPerBaseUnit: ugx(200),
            })),
            priceBreaks: withBreaks ? p.breaks : [],
          },
        ] as const,
    ),
  ]);

let n = 0;
/** The payload the invoice screen builds for an order (the same derivation as the UI). */
async function invoice(
  h: TestHarness,
  items: (Omit<OrderItemInput, 'key' | 'discountUgx'> & { discountUgx?: number })[],
  opts: {
    customerId?: string | null;
    pay?: 'cash' | 'momo_mtn' | 'credit';
    shiftId?: string | null;
    actor?: string;
  } = {},
) {
  n += 1;
  const customerId = opts.customerId === undefined ? 'c-1' : opts.customerId;
  const levels = await h.db.selectFrom('stock_levels').select(['batch_id', 'qty_base']).execute();
  const stock = new Map(levels.map((r) => [r.batch_id, r.qty_base]));
  const derived = deriveWholesaleOrder({
    items: items.map((it, i) => ({ key: `k${String(i)}`, discountUgx: 0, ...it })),
    products: orderProducts(customerId !== null, stock),
    asOfDateIso: '2026-11-28',
    minShelfLifeMonths: 0,
    minMarginPercent: 5,
  });
  expect(derived.errors).toEqual([]);
  const subtotal = derived.lines.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0);
  const discount = derived.lines.reduce((a, l) => a + l.discountUgx, 0);
  const total = subtotal - discount;
  const pay = opts.pay ?? 'credit';
  return {
    payload: {
      documentId: `doc-${String(n)}`,
      saleId: `sale-${String(n)}`,
      number: `INV-DWS-${String(n).padStart(6, '0')}`,
      deliveryNoteNo: `DN-DWS-${String(n).padStart(6, '0')}`,
      customerId,
      customerName: customerId ? 'Kisenyi Pharmacy' : 'Walk-in',
      cashierId: opts.actor ?? REP,
      shiftId: opts.shiftId ?? null,
      subtotalUgx: subtotal,
      discountUgx: discount,
      taxUgx: 0,
      totalUgx: total,
      createdAt: '2026-11-28T08:00:00.000Z',
      dueDate: pay === 'credit' ? '2026-12-28' : null,
      lines: derived.lines.map((l, i) => ({
        lineId: `ln-${String(n)}-${String(i)}`,
        productId: l.productId,
        batchId: l.batchId,
        batchNo: l.batchNo,
        expiryDate: l.expiryDate,
        movementId: `mov-${String(n)}-${String(i)}`,
        unitLevel: l.unitLevel,
        qty: l.qty,
        qtyBase: l.qtyBase,
        unitPriceUgx: l.unitPriceUgx,
        discountUgx: l.discountUgx,
        costBaseUgx: l.costBaseUgx,
      })),
      payments:
        pay === 'credit' || total === 0
          ? []
          : [{ paymentId: `pay-${String(n)}`, method: pay, amountUgx: total }],
      creditUgx: pay === 'credit' ? total : 0,
    },
    derived,
  };
}

const issue = (h: TestHarness, payload: unknown, extra: Partial<CommandContext> = {}) =>
  h.bus.dispatch(
    { type: 'wholesale.invoice_issued', payload } as never,
    h.ctx({ actorUserId: REP, ...extra }),
  );

const invoices = async (h: TestHarness) =>
  (await h.db.selectFrom('sales_documents').select('id').where('kind', '=', 'invoice').execute())
    .length;

describe('R4-M1: a lower unit price on a wholesale invoice is a discount', () => {
  it('a sales rep who types a lower price needs a PIN from someone who may give discounts', async () => {
    const h = await staffed();
    // 1 box at 25,000 instead of the price list's 29,000 (above the 21,000 margin floor)
    const cut = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 1, priceOverrideUgx: 25000 },
    ]);
    const err = await issue(h, cut.payload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect(err).toMatchObject({ code: 'approval_required', approvalPermission: 'sale.discount' });
    expect((err as Error).message).toMatch(/lower than the usual price/i);
    expect(await invoices(h)).toBe(0);

    // A dispenser is held to the same rule; an approver who may not give discounts cannot clear it.
    const asDisp = await issue(h, cut.payload, { actorUserId: DISP }).catch((e: unknown) => e);
    expect(asDisp).toMatchObject({ code: 'approval_required' });
    const badApprover = await issue(h, cut.payload, { approverUserId: DISP }).catch(
      (e: unknown) => e,
    );
    expect(badApprover).toMatchObject({ code: 'approval_required' });

    // The owner approves with their PIN: the invoice goes through and the approver is on the op.
    const op = await issue(h, cut.payload, { approverUserId: OWNER });
    expect(op.approverUserId).toBe(OWNER);
    expect(await invoices(h)).toBe(1);
  });

  it('the price list, quantity breaks and a pack split across batches need no approval', async () => {
    const h = await staffed();
    // 6 boxes: the 5+ break (27,000); the early batch's 60 tablets go as loose tablets at the
    // box price per tablet (270), below the tablet's own 400: still the app's own price.
    const six = await invoice(h, [{ productId: 'p-amox', unitLevel: 'box', qty: 6 }]);
    expect(six.derived.lines.map((l) => [l.unitLevel, l.qty, l.unitPriceUgx])).toEqual([
      ['tablet', 60, 270],
      ['box', 5, 27000],
      ['tablet', 40, 270],
    ]);
    await issue(h, six.payload);
    // The catalogue price with no price list (walk-in), on credit is not possible: pay by momo.
    const walkIn = await invoice(
      h,
      [
        { productId: 'p-amox', unitLevel: 'strip', qty: 3 },
        { productId: 'p-amox', unitLevel: 'tablet', qty: 7 },
      ],
      { customerId: null, pay: 'momo_mtn' },
    );
    await issue(h, walkIn.payload);
    // A higher price than the list is the rep's call.
    const higher = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 1, priceOverrideUgx: 31000 },
    ]);
    await issue(h, higher.payload);
    expect(await invoices(h)).toBe(3);
  });

  it('the quantity-break price is only free when the quantity reaches the break', async () => {
    const h = await staffed();
    // 2 boxes typed at the 5+ price
    const early = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 2, priceOverrideUgx: 27000 },
    ]);
    await expect(issue(h, early.payload)).rejects.toMatchObject({ code: 'approval_required' });
    // loose tablets at the per-tablet box price, with less than a box on the invoice
    const loose = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'tablet', qty: 30, priceOverrideUgx: 290 },
    ]);
    await expect(issue(h, loose.payload)).rejects.toMatchObject({ code: 'approval_required' });
    expect(await invoices(h)).toBe(0);
  });

  it('loose tablets at the box price per tablet need a PIN unless they make whole boxes (PR #166 review)', async () => {
    const h = await staffed();
    // 1 box at the list price, plus 99 loose tablets typed at 290 (the box price per tablet)
    const mixed = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 1 },
      { productId: 'p-amox', unitLevel: 'tablet', qty: 99, priceOverrideUgx: 290 },
    ]);
    await expect(issue(h, mixed.payload)).rejects.toMatchObject({ code: 'approval_required' });
    // 150 loose tablets on their own, typed at 290
    const loose = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'tablet', qty: 150, priceOverrideUgx: 290 },
    ]);
    await expect(issue(h, loose.payload)).rejects.toMatchObject({ code: 'approval_required' });
    // Each price is checked on its own (review 3): 10 at 350 are a strip, 89 at 290 are not
    // boxes; and 90 at 300 sit between the box and strip prices, so they rely on the box's 290.
    for (const tablets of [
      [
        { qty: 10, price: 350 },
        { qty: 89, price: 290 },
      ],
      [{ qty: 90, price: 300 }],
    ]) {
      const shape = await invoice(h, [
        { productId: 'p-amox', unitLevel: 'box', qty: 1 },
        ...tablets.map((t) => ({
          productId: 'p-amox',
          unitLevel: 'tablet',
          qty: t.qty,
          priceOverrideUgx: t.price,
        })),
      ]);
      await expect(issue(h, shape.payload)).rejects.toMatchObject({ code: 'approval_required' });
    }
    expect(await invoices(h)).toBe(0);
    // Loose tablets at the box price that add up to whole boxes are what a box split makes.
    const whole = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'tablet', qty: 200, priceOverrideUgx: 290 },
    ]);
    await issue(h, whole.payload);
    expect(await invoices(h)).toBe(1);
  });

  it('strips and boxes at the same price a tablet: a split strip row needs no PIN (PR #166 review 2)', async () => {
    const h = await staffed();
    // The customer's strip price is 2,900: 290 a tablet, the same as the box (29,000 / 100).
    const stripBreak = { unitLevel: 'strip', minQty: 1, priceUgx: 2900 };
    await h.bus.dispatch(
      {
        type: 'price_list_item.set',
        payload: { priceListId: 'pl-ws', productId: 'p-amox', ...stripBreak },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    // A batch of 5 tablets that expires first, so a strip row is split into loose tablets.
    const tiny = { id: 'b-tiny', no: 'AMX-T', expiry: '2028-03-31', qty: 5 };
    await h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: tiny.id,
          productId: 'p-amox',
          batchNo: tiny.no,
          expiryDate: tiny.expiry,
          costPerBaseUnit: 200,
          receivedAt: new Date(TEST_NOW).toISOString(),
          qtyBase: tiny.qty,
          movementId: 'mov-rcv-b-tiny',
        },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    extra.batches = [tiny];
    extra.breaks = [stripBreak];
    const twelve = await invoice(h, [{ productId: 'p-amox', unitLevel: 'strip', qty: 12 }]);
    const loose = twelve.derived.lines.filter((l) => l.unitLevel === 'tablet');
    expect(loose.length).toBeGreaterThan(0);
    expect(loose.every((l) => l.unitPriceUgx === 290)).toBe(true);
    await issue(h, twelve.payload);
    // 3 strips split the same way, plus a box at the list price.
    const mixed = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'strip', qty: 3 },
      { productId: 'p-amox', unitLevel: 'box', qty: 1 },
    ]);
    await issue(h, mixed.payload);
    expect(await invoices(h)).toBe(2);
    // The tie opens no gap: 99 loose at 290 make neither whole strips nor whole boxes.
    const odd = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 1 },
      { productId: 'p-amox', unitLevel: 'tablet', qty: 99, priceOverrideUgx: 290 },
    ]);
    await expect(issue(h, odd.payload)).rejects.toMatchObject({ code: 'approval_required' });
    expect(await invoices(h)).toBe(2);
  });

  it('packs of 30 and boxes of 100 at the list price need no PIN when rows split (PR #166 review 3)', async () => {
    // T1: the pack (12,000) and the box (40,000) are both 400 a tablet; a loose tablet is 500.
    // A box row and a pack row both split over batches: their loose tablets come to 100 + 30 =
    // 130 at 400, which is neither whole packs of 30 nor whole boxes, but is one of each.
    const h = await staffed();
    const units = [
      { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 500, splittable: true },
      { level: 'pack', name: 'Pack (30)', baseQty: 30, sellPriceUgx: 12000, splittable: true },
      { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 40000, splittable: true },
    ];
    await addPackOf30(
      h,
      units,
      [],
      [
        { id: 'pp-1', no: 'PARA-1', expiry: '2028-01-31', qty: 20 },
        { id: 'pp-2', no: 'PARA-2', expiry: '2028-02-29', qty: 90 },
        { id: 'pp-3', no: 'PARA-3', expiry: '2028-12-31', qty: 5000 },
      ],
    );
    const t1 = await invoice(h, [
      { productId: 'p-para', unitLevel: 'box', qty: 1 },
      { productId: 'p-para', unitLevel: 'pack', qty: 1 },
    ]);
    const loose = t1.derived.lines.filter((l) => l.unitLevel === 'tablet');
    expect(loose.reduce((a, l) => a + l.qtyBase, 0)).toBe(130);
    expect(loose.every((l) => l.unitPriceUgx === 400)).toBe(true);
    await issue(h, t1.payload);
    expect(await invoices(h)).toBe(1);
    // The sizes open no gap: 129 or 131 loose at 400 are not whole packs of any size.
    for (const qty of [129, 131, 70]) {
      const odd = await invoice(h, [
        { productId: 'p-para', unitLevel: 'tablet', qty, priceOverrideUgx: 400 },
      ]);
      await expect(issue(h, odd.payload)).rejects.toMatchObject({ code: 'approval_required' });
    }
    expect(await invoices(h)).toBe(1);
  });

  it('a box row split at the 1-box price, with the 2-box break reached by packs of 30, needs no PIN (PR #166 review 3)', async () => {
    // T2: the pack of 30 is 400 a tablet. The box is 45,000 for 1 (450) and 38,000 from 2 (380).
    // A 1-box row split over batches leaves 100 loose tablets at 450; 4 packs of 30 bring the
    // product's total to 220, enough for the 2-box price. The 100 tablets rely on the pack's 400,
    // and 100 is not whole packs of 30, but it is a whole box, and a box is cheaper still.
    const h = await staffed();
    const units = [
      { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 500, splittable: true },
      { level: 'pack', name: 'Pack (30)', baseQty: 30, sellPriceUgx: 12000, splittable: true },
      { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 45000, splittable: true },
    ];
    await addPackOf30(
      h,
      units,
      [{ unitLevel: 'box', minQty: 2, priceUgx: 38000 }],
      [
        { id: 'pp-1', no: 'PARA-1', expiry: '2028-01-31', qty: 20 },
        { id: 'pp-3', no: 'PARA-3', expiry: '2028-12-31', qty: 5000 },
      ],
    );
    const t2 = await invoice(h, [
      { productId: 'p-para', unitLevel: 'box', qty: 1 },
      { productId: 'p-para', unitLevel: 'pack', qty: 4 },
    ]);
    const loose = t2.derived.lines.filter((l) => l.unitLevel === 'tablet');
    expect(loose.reduce((a, l) => a + l.qtyBase, 0)).toBe(100);
    expect(loose.every((l) => l.unitPriceUgx === 450)).toBe(true);
    await issue(h, t2.payload);
    expect(await invoices(h)).toBe(1);
    // Still a PIN for loose tablets that are not whole packs: 4 packs plus 50 at 450.
    const odd = await invoice(h, [
      { productId: 'p-para', unitLevel: 'pack', qty: 4 },
      { productId: 'p-para', unitLevel: 'tablet', qty: 50, priceOverrideUgx: 450 },
    ]);
    await expect(issue(h, odd.payload)).rejects.toMatchObject({ code: 'approval_required' });
    expect(await invoices(h)).toBe(1);
  });

  it('a price below the minimum margin needs approval even when it is the list price', async () => {
    const h = await staffed();
    // The owner lists strips at 2,000: below cost (2,000) + 5 % = 2,100.
    await h.bus.dispatch(
      {
        type: 'price_list_item.set',
        payload: {
          priceListId: 'pl-ws',
          productId: 'p-amox',
          unitLevel: 'strip',
          minQty: 1,
          priceUgx: 2000,
        },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    const order = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'strip', qty: 2, priceOverrideUgx: 2000 },
    ]);
    // the screen flags the line too
    expect(order.derived.lines.map((l) => l.belowMargin)).toEqual([true]);
    const payload = order.payload;
    const err = await issue(h, payload).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'approval_required', approvalPermission: 'sale.discount' });
    expect((err as Error).message).toMatch(/minimum margin/i);
    await issue(h, payload, { approverUserId: PHARM });
    expect(await invoices(h)).toBe(1);
  });

  it('the owner and the pharmacist may cut a price themselves', async () => {
    const h = await staffed();
    for (const actor of [OWNER, PHARM]) {
      const cut = await invoice(
        h,
        [{ productId: 'p-amox', unitLevel: 'box', qty: 1, priceOverrideUgx: 1000 }],
        { actor },
      );
      const op = await issue(h, cut.payload, { actorUserId: actor });
      expect(op.approverUserId ?? null).toBeNull();
    }
    expect(await invoices(h)).toBe(2);
  });

  it('a ledger that already holds a cut price replays as before (the rule is for new invoices)', async () => {
    const h = await staffed();
    const cut = await invoice(h, [
      { productId: 'p-amox', unitLevel: 'box', qty: 1, priceOverrideUgx: 5000 },
    ]);
    await issue(h, cut.payload, { approverUserId: OWNER });
    await rebuildProjections(h.db);
    expect(await invoices(h)).toBe(1);
    expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
  });
});

describe('R4-M3: cash from a wholesale invoice goes into THIS device’s open shift', () => {
  it('refuses cash with no shift, or with a shift that is not open on this device', async () => {
    const h = await staffed();
    const cash = async () =>
      invoice(h, [{ productId: 'p-amox', unitLevel: 'tablet', qty: 10 }], {
        pay: 'cash',
      });

    // no shift at all
    await expect(issue(h, (await cash()).payload)).rejects.toThrow(/open shift/i);

    // the retail till's shift, open on another device (it arrived by sync)
    const other = await h.secondDevice('dev-retail');
    await other.bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId: 'shift-retail',
          userId: OWNER,
          openingFloatUgx: 0,
          openedAt: new Date(TEST_NOW).toISOString(),
        },
      },
      other.ctx({ actorUserId: OWNER }),
    );
    await expect(issue(h, { ...(await cash()).payload, shiftId: 'shift-retail' })).rejects.toThrow(
      /this device/i,
    );
    // a shift id that does not exist
    await expect(issue(h, { ...(await cash()).payload, shiftId: 'shift-nope' })).rejects.toThrow(
      /this device/i,
    );
    expect(await invoices(h)).toBe(0);

    // this device's own open shift: fine, and the sale is on that shift's Z-report
    await openTestShift(h, 'shift-ws', 0, OWNER);
    const ok = await cash();
    await issue(h, { ...ok.payload, shiftId: 'shift-ws' });
    const sale = await h.db
      .selectFrom('sales')
      .select('shift_id')
      .where('id', '=', ok.payload.saleId)
      .executeTakeFirstOrThrow();
    expect(sale.shift_id).toBe('shift-ws');
  });

  it('credit and mobile money need no drawer, but never name another device’s shift', async () => {
    const h = await staffed();
    await issue(
      h,
      (await invoice(h, [{ productId: 'p-amox', unitLevel: 'tablet', qty: 5 }])).payload,
    );
    await issue(
      h,
      (
        await invoice(h, [{ productId: 'p-amox', unitLevel: 'tablet', qty: 5 }], {
          pay: 'momo_mtn',
        })
      ).payload,
    );
    const other = await h.secondDevice('dev-retail');
    await other.bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId: 'shift-retail',
          userId: OWNER,
          openingFloatUgx: 0,
          openedAt: new Date(TEST_NOW).toISOString(),
        },
      },
      other.ctx({ actorUserId: OWNER }),
    );
    const momo = await invoice(h, [{ productId: 'p-amox', unitLevel: 'tablet', qty: 5 }], {
      pay: 'momo_mtn',
    });
    await expect(issue(h, { ...momo.payload, shiftId: 'shift-retail' })).rejects.toThrow(
      /this device/i,
    );
    expect(await invoices(h)).toBe(2);
  });
});

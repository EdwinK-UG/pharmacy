import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { quickAddProduct } from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { SafetyBlockError } from './fefo.js';
import { AUTO_DOCUMENT_NUMBER, nextDocumentNumber } from './pos-rules.js';
import {
  addMonthsIso,
  isBelowMinimumMargin,
  meetsMinShelfLife,
  minimumMarginPriceUgx,
  resolveUnitPrice,
} from './pricing.js';
import { openTestShift } from './test-harness.js';
import { baseQty } from './units.js';
import { ugx } from './money.js';
import { deriveWholesaleOrder, type OrderProductInput } from './wholesale-order.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import {
  compliancePresetChanges,
  DEFAULT_APP_SETTINGS,
  loadSettings,
  parseSettingValue,
  type SettingKey,
  type SettingValue,
} from './settings.js';
import {
  allocatePaymentOldestFirst,
  ComplianceBlockError,
  CreditLimitError,
  customerBalanceUgx,
  evaluateCreditLimit,
  listOpenInvoices,
  listRecentInvoices,
  listReturnableLines,
  returnLineCreditUgx,
  WholesaleValidationError,
} from './wholesale.js';

const NOW = 1_764_288_000_000; // 2025-11-28T00:00:00Z
const ASOF = '2026-11-28';

interface Harness {
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  ctx: (extra?: Partial<CommandContext>) => CommandContext;
  seq: () => number;
  close: () => void;
}

async function setup(): Promise<Harness> {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-ws-1', 'unenforced');
  let n = 0;
  const seq = () => (n += 1);
  const ctx = (extra: Partial<CommandContext> = {}): CommandContext => ({
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId: 'dev-ws-1',
    actorUserId: 'usr-clerk',
    asOfDateIso: ASOF,
    nowMs: NOW + seq() * 10,
    ...extra,
  });
  const h = { db, bus, ctx, seq, close: () => void db.destroy() };
  // Cash taken on an invoice goes into this till's open shift (review R4-M3).
  await openTestShift(h);
  return h;
}

const UNITS = [
  { level: 'strip', name: 'Strip (10)', baseQty: 10, sellPriceUgx: 3500, splittable: true },
  { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30000, splittable: true },
];

async function seedCatalogue(h: Harness): Promise<void> {
  await quickAddProduct(
    h.bus,
    { productId: 'p-amox', brandName: 'Amoxyl 500', regClass: 'ClassB', units: UNITS },
    h.ctx(),
  );
  await quickAddProduct(
    h.bus,
    { productId: 'p-pcm', brandName: 'Panadol 500', regClass: 'OTC', units: UNITS },
    h.ctx(),
  );
  const receive = (batchId: string, productId: string, expiry: string, qty: number, no: string) =>
    h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId,
          productId,
          batchNo: no,
          expiryDate: expiry,
          costPerBaseUnit: 200,
          receivedAt: new Date(NOW).toISOString(),
          qtyBase: qty,
          movementId: `mov-rcv-${batchId}`,
        },
      },
      h.ctx(),
    );
  await receive('b-amox-1', 'p-amox', '2027-02-28', 500, 'AMX-EARLY'); // short-dated vs 6 months
  await receive('b-amox-2', 'p-amox', '2028-12-31', 1000, 'AMX-LATE');
  await receive('b-pcm-1', 'p-pcm', '2028-06-30', 2000, 'PCM-1');
  await receive('b-pcm-exp', 'p-pcm', '2026-01-31', 300, 'PCM-EXPIRED');
}

async function setSetting(h: Harness, key: SettingKey, value: SettingValue): Promise<void> {
  await h.bus.dispatch({ type: 'setting.changed', payload: { key, value } }, h.ctx());
}

async function addCustomer(
  h: Harness,
  id: string,
  fields: Record<string, unknown> = {},
): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'customer.upserted',
      payload: {
        customerId: id,
        createdAt: new Date(NOW).toISOString(),
        fields: { name: `Customer ${id}`, type: 'pharmacy', ...fields },
      },
    },
    h.ctx(),
  );
}

interface InvLine {
  productId: string;
  batchId: string;
  batchNo: string;
  expiry: string;
  unitLevel: string;
  unitBase: number;
  qty: number;
  price: number;
  discount?: number;
}

function invoicePayload(
  h: Harness,
  id: string,
  customerId: string | null,
  lines: InvLine[],
  opts: {
    creditUgx?: number;
    cash?: boolean;
    dueDate?: string | null;
    extra?: Record<string, unknown>;
  } = {},
) {
  const subtotal = lines.reduce((a, l) => a + l.qty * l.price, 0);
  const discount = lines.reduce((a, l) => a + (l.discount ?? 0), 0);
  const total = subtotal - discount;
  const credit = opts.creditUgx ?? 0;
  const paid = total - credit;
  return {
    documentId: `doc-${id}`,
    saleId: `sale-${id}`,
    number: `INV-VWS1-${id.padStart(6, '0')}`,
    deliveryNoteNo: `DN-VWS1-${id.padStart(6, '0')}`,
    customerId,
    customerName: customerId ? `Customer ${customerId}` : 'Walk-in',
    cashierId: 'usr-clerk',
    shiftId: paid > 0 ? 'shift-t' : null,
    subtotalUgx: subtotal,
    discountUgx: discount,
    taxUgx: 0,
    totalUgx: total,
    createdAt: '2026-11-28T08:00:00.000Z',
    dueDate: opts.dueDate ?? (credit > 0 ? '2026-12-28' : null),
    lines: lines.map((l, i) => ({
      lineId: `ln-${id}-${String(i)}`,
      productId: l.productId,
      batchId: l.batchId,
      batchNo: l.batchNo,
      expiryDate: l.expiry,
      movementId: `mov-${id}-${String(i)}`,
      unitLevel: l.unitLevel,
      qty: l.qty,
      qtyBase: l.qty * l.unitBase,
      unitPriceUgx: l.price,
      discountUgx: l.discount ?? 0,
      costBaseUgx: 200,
    })),
    payments:
      paid > 0 ? [{ paymentId: `pay-${id}`, method: 'cash' as const, amountUgx: paid }] : [],
    creditUgx: credit,
    ...opts.extra,
  };
}

const AMOX_LATE: InvLine = {
  productId: 'p-amox',
  batchId: 'b-amox-2',
  batchNo: 'AMX-LATE',
  expiry: '2028-12-31',
  unitLevel: 'box',
  unitBase: 100,
  qty: 2,
  price: 28000,
};
const PCM: InvLine = {
  productId: 'p-pcm',
  batchId: 'b-pcm-1',
  batchNo: 'PCM-1',
  expiry: '2028-06-30',
  unitLevel: 'box',
  unitBase: 100,
  qty: 3,
  price: 25000,
};

describe('M07 wholesale desk: pure helpers', () => {
  it('resolves quantity-break prices and falls back to the unit default', () => {
    const breaks = [
      { unitLevel: 'box', minQty: 1, priceUgx: 29000 },
      { unitLevel: 'box', minQty: 10, priceUgx: 27000 },
      { unitLevel: 'box', minQty: 50, priceUgx: 25000 },
      { unitLevel: 'strip', minQty: 1, priceUgx: 3200 },
    ];
    expect(resolveUnitPrice(breaks, 'box', 1, 30000)).toMatchObject({
      priceUgx: 29000,
      source: 'price_list',
    });
    expect(resolveUnitPrice(breaks, 'box', 9, 30000).priceUgx).toBe(29000);
    expect(resolveUnitPrice(breaks, 'box', 10, 30000).priceUgx).toBe(27000);
    expect(resolveUnitPrice(breaks, 'box', 500, 30000)).toMatchObject({
      priceUgx: 25000,
      minQtyApplied: 50,
    });
    expect(resolveUnitPrice(breaks, 'strip', 3, 3500).priceUgx).toBe(3200);
    expect(resolveUnitPrice([], 'box', 3, 30000)).toEqual({
      priceUgx: 30000,
      source: 'unit_default',
      minQtyApplied: null,
    });
    expect(() => resolveUnitPrice(breaks, 'box', 0, 1)).toThrow(RangeError);
  });

  it('applies the minimum-margin guard in integer UGX', () => {
    // cost 200/base * 100 = 20,000/box; +5% = 21,000
    expect(minimumMarginPriceUgx(200, 100, 5)).toBe(21000);
    const base = { qty: 2, costPerBaseUnitUgx: 200, unitBaseQty: 100, marginPercent: 5 };
    expect(isBelowMinimumMargin({ ...base, unitPriceUgx: 21000, discountUgx: 0 })).toBe(false);
    expect(isBelowMinimumMargin({ ...base, unitPriceUgx: 20999, discountUgx: 0 })).toBe(true);
    expect(isBelowMinimumMargin({ ...base, unitPriceUgx: 21000, discountUgx: 1 })).toBe(true);
    expect(
      isBelowMinimumMargin({ ...base, unitPriceUgx: 1, discountUgx: 0, marginPercent: 0 }),
    ).toBe(false);
  });

  it('computes minimum remaining shelf life by calendar months', () => {
    expect(addMonthsIso('2026-08-31', 6)).toBe('2027-02-28');
    expect(addMonthsIso('2026-11-28', 6)).toBe('2027-05-28');
    expect(meetsMinShelfLife('2027-05-28', '2026-11-28', 6)).toBe(true);
    expect(meetsMinShelfLife('2027-05-27', '2026-11-28', 6)).toBe(false);
    expect(meetsMinShelfLife('2026-12-01', '2026-11-28', 0)).toBe(true);
  });

  it('credit-limit modes only bite when the limit is exceeded and configured', () => {
    const base = { outstandingUgx: 80_000, newCreditUgx: 30_000 };
    expect(evaluateCreditLimit({ mode: 'block', limitUgx: null, ...base }).outcome).toBe('ok');
    expect(evaluateCreditLimit({ mode: 'block', limitUgx: 110_000, ...base }).outcome).toBe('ok');
    expect(evaluateCreditLimit({ mode: 'block', limitUgx: 100_000, ...base }).outcome).toBe(
      'block',
    );
    expect(evaluateCreditLimit({ mode: 'warn', limitUgx: 100_000, ...base }).outcome).toBe('warn');
    expect(evaluateCreditLimit({ mode: 'pin', limitUgx: 100_000, ...base }).outcome).toBe('pin');
    expect(
      evaluateCreditLimit({ mode: 'block', limitUgx: 1, outstandingUgx: 5, newCreditUgx: 0 })
        .outcome,
    ).toBe('ok');
  });

  it('allocates payments oldest-first and keeps the remainder as credit', () => {
    const r = allocatePaymentOldestFirst(
      [
        { documentId: 'b', outstandingUgx: 50, createdAt: '2026-02-01' },
        { documentId: 'a', outstandingUgx: 30, createdAt: '2026-01-01' },
        { documentId: 'c', outstandingUgx: 0, createdAt: '2026-01-15' },
      ],
      100,
    );
    expect(r.allocations).toEqual([
      { documentId: 'a', amountUgx: 30 },
      { documentId: 'b', amountUgx: 50 },
    ]);
    expect(r.unallocatedUgx).toBe(20);
  });

  it('partial return credits never exceed the invoiced line value (cumulative rounding)', () => {
    let returned = 0;
    let credited = 0;
    for (let i = 0; i < 7; i += 1) {
      credited += returnLineCreditUgx({
        lineNetUgx: 1000,
        soldQtyBase: 7,
        alreadyReturnedBase: returned,
        returnQtyBase: 1,
      });
      returned += 1;
    }
    expect(credited).toBe(1000);
  });

  it('validates setting values per key', () => {
    expect(parseSettingValue('wholesale.signedOrder', 'follow_up')).toBe('follow_up');
    expect(() => parseSettingValue('wholesale.signedOrder', 'block')).toThrow();
    expect(() => parseSettingValue('wholesale.buyerLicenceCheck.classA', 'on')).toThrow();
    expect(() => parseSettingValue('nope', 1)).toThrow();
    expect(
      compliancePresetChanges(false).every((c) => c.value === 'off' || c.value === 'off'),
    ).toBe(true);
    expect(
      compliancePresetChanges(true).find((c) => c.key === 'wholesale.signedOrder')?.value,
    ).toBe('follow_up');
  });
});

describe('M07 wholesale desk: order derivation', () => {
  const batch = (id: string, expiry: string, qty: number) => ({
    id,
    productId: 'p',
    batchNo: id.toUpperCase(),
    expiryDate: expiry,
    status: 'available' as const,
    qtyBase: baseQty(qty),
    costPerBaseUnit: ugx(200),
  });
  const product = (batches: ReturnType<typeof batch>[]): OrderProductInput => ({
    id: 'p',
    brandName: 'Amoxyl',
    regClass: 'ClassB',
    units: [
      { level: 'tab', name: 'Tablet', baseQty: 1, sellPriceUgx: 350, splittable: true },
      { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30000, splittable: true },
    ],
    batches,
    priceBreaks: [
      { unitLevel: 'box', minQty: 1, priceUgx: 29000 },
      { unitLevel: 'box', minQty: 5, priceUgx: 27000 },
    ],
  });
  const params = (batches: ReturnType<typeof batch>[], qty: number, extra = {}) => ({
    items: [{ key: 'k1', productId: 'p', unitLevel: 'box', qty, discountUgx: 0, ...extra }],
    products: new Map([['p', product(batches)]]),
    asOfDateIso: '2026-11-28',
    minShelfLifeMonths: 6,
    minMarginPercent: 5,
  });

  it('allocates FEFO across batches, one line per batch, with quantity-break pricing', () => {
    const r = deriveWholesaleOrder(
      params([batch('b2', '2028-06-30', 600), batch('b1', '2027-09-30', 300)], 6),
    );
    expect(r.errors).toEqual([]);
    expect(r.lines.map((l) => [l.batchNo, l.qty, l.unitLevel])).toEqual([
      ['B1', 3, 'box'],
      ['B2', 3, 'box'],
    ]);
    // 6 boxes >= the 5-box break -> 27,000 each, applied to both lines
    expect(r.lines.every((l) => l.unitPriceUgx === 27000 && l.priceSource === 'price_list')).toBe(
      true,
    );
    expect(r.lines.every((l) => !l.shortDated && l.expiryDate && l.batchNo)).toBe(true);
  });

  it('uses short-dated stock only last, flagged, and splits a pack at a batch boundary', () => {
    const r = deriveWholesaleOrder(
      params([batch('long', '2028-06-30', 150), batch('short', '2027-01-31', 400)], 3),
    );
    expect(r.errors).toEqual([]);
    expect(r.lines.map((l) => [l.batchNo, l.qty, l.unitLevel, l.shortDated])).toEqual([
      ['LONG', 1, 'box', false],
      ['LONG', 50, 'tab', false],
      ['SHORT', 1, 'box', true],
      ['SHORT', 50, 'tab', true],
    ]);
    // pro-rated tablet price stays integer UGX: 29,000 / 100 = 290
    expect(r.lines[1]?.unitPriceUgx).toBe(290);
  });

  it('reports shortfalls, excludes expired batches and never double-allocates between rows', () => {
    const r = deriveWholesaleOrder(
      params([batch('exp', '2026-01-31', 900), batch('ok', '2028-06-30', 200)], 3),
    );
    expect(r.lines).toEqual([]);
    expect(r.errors[0]?.message).toMatch(/only 200 of 300/);

    const two = deriveWholesaleOrder({
      ...params([batch('ok', '2028-06-30', 300)], 2),
      items: [
        { key: 'a', productId: 'p', unitLevel: 'box', qty: 2, discountUgx: 0 },
        { key: 'b', productId: 'p', unitLevel: 'box', qty: 2, discountUgx: 0 },
      ],
    });
    expect(two.lines).toHaveLength(1);
    expect(two.errors.map((e) => e.itemKey)).toEqual(['b']);
  });

  it('applies manual prices and spreads the row discount without losing a shilling', () => {
    const r = deriveWholesaleOrder(
      params([batch('b1', '2027-09-30', 100), batch('b2', '2028-06-30', 100)], 2, {
        priceOverrideUgx: 21600,
        discountUgx: 1001,
      }),
    );
    expect(r.lines.reduce((a, l) => a + l.discountUgx, 0)).toBe(1001);
    expect(r.lines.every((l) => l.priceSource === 'manual' && l.unitPriceUgx === 21600)).toBe(true);
    // cost 200*100 = 20,000; +5% = 21,000. 21,600 less the discount stays above the floor
    expect(r.lines.some((l) => l.belowMargin)).toBe(false);
    const low = deriveWholesaleOrder(
      params([batch('b1', '2028-06-30', 100)], 1, { priceOverrideUgx: 20500 }),
    );
    expect(low.lines[0]?.belowMargin).toBe(true);
  });
});

describe('M07 wholesale desk: ledger flow', () => {
  it('ships with every compliance check off and records nothing for them', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      const settings = await loadSettings(h.db);
      expect(settings).toEqual(DEFAULT_APP_SETTINGS);
      expect(settings.wholesale.buyerLicenceCheck).toEqual({
        classA: 'off',
        classB: 'off',
        classC2: 'off',
        pom: 'off',
        otc: 'off',
      });
      expect(settings.wholesale.signedOrder).toBe('off');
      expect(settings.compliance.logOverrides).toBe(false);

      // Customer with NO licence and NO TIN buys a Class B item: no prompt, no block, no log.
      await addCustomer(h, 'c1');
      const op = await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '1', 'c1', [AMOX_LATE], {
            extra: {
              // A buggy/legacy client sending compliance data must not get it recorded.
              signedOrder: { signedOrderId: 'so-x', mode: 'reference', ref: 'LPO-1' },
              complianceOverrides: [{ ruleId: 'x', reason: 'because' }],
            },
          }),
        },
        h.ctx(),
      );
      expect(op.payload.signedOrder).toBeUndefined();
      expect(op.payload.signedOrderFollowUp).toBeUndefined();
      expect(op.payload.complianceOverrides).toBeUndefined();
      expect(await h.db.selectFrom('signed_orders').selectAll().execute()).toHaveLength(0);
      expect(await h.db.selectFrom('compliance_overrides').selectAll().execute()).toHaveLength(0);

      // Walk-in cash sale of a Class B item is fine too (no TIN, no licence anywhere).
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '2', null, [{ ...AMOX_LATE, qty: 1 }]),
        },
        h.ctx(),
      );
      const customer = await h.db
        .selectFrom('customers')
        .selectAll()
        .where('id', '=', 'c1')
        .executeTakeFirstOrThrow();
      expect(customer.tin).toBeNull();
      expect(customer.licence_no).toBeNull();
    } finally {
      h.close();
    }
  });

  it('takes the invoice and delivery note numbers as the invoice is written, and refuses a number in use', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      const first = await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: {
            ...invoicePayload(h, '1', 'c1', [AMOX_LATE]),
            number: AUTO_DOCUMENT_NUMBER,
            deliveryNoteNo: AUTO_DOCUMENT_NUMBER,
          },
        },
        h.ctx(),
      );
      const second = await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: {
            ...invoicePayload(h, '2', 'c1', [{ ...AMOX_LATE, qty: 1 }]),
            number: AUTO_DOCUMENT_NUMBER,
            deliveryNoteNo: AUTO_DOCUMENT_NUMBER,
          },
        },
        h.ctx(),
      );
      const nums = (op: typeof first): [string, string] => {
        const p = op.payload as { number: string; deliveryNoteNo: string };
        return [p.number, p.deliveryNoteNo];
      };
      const [inv1, dn1] = nums(first);
      const [inv2, dn2] = nums(second);
      expect(inv1).toMatch(/^INV-[A-Z0-9]+-000001$/);
      expect(dn1).toMatch(/^DN-[A-Z0-9]+-000001$/);
      expect(inv2).toMatch(/^INV-[A-Z0-9]+-000002$/);
      expect(dn2).toMatch(/^DN-[A-Z0-9]+-000002$/);
      const docs = await h.db
        .selectFrom('sales_documents')
        .select(['number', 'delivery_note_no'])
        .orderBy('number')
        .execute();
      expect(docs).toEqual([
        { number: inv1, delivery_note_no: dn1 },
        { number: inv2, delivery_note_no: dn2 },
      ]);
      // An invoice number another sale has is refused, and nothing is written.
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: { ...invoicePayload(h, '3', 'c1', [{ ...AMOX_LATE, qty: 1 }]), number: inv1 },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/already used/);
      expect(await h.db.selectFrom('sales_documents').select('id').execute()).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it("the next automatic invoice skips a number another device's sale already holds", async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      const wanted = await nextDocumentNumber(h.db, 'INV', 'dev-ws-1');
      expect(wanted).toMatch(/^INV-[A-Z0-9]+-000001$/);
      // A sale synced from another device already holds this till's first invoice number.
      await sql`
        INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                           discount, tax, total, rounding, created_at)
        VALUES ('sale-other', ${wanted}, 'br-main', 'dev-other-till', 'usr-clerk', 'wholesale',
                'completed', 400, 0, 0, 400, 0, '2026-11-28T09:00:00.000Z')
      `.execute(h.db);
      const op = await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: {
            ...invoicePayload(h, '1', 'c1', [AMOX_LATE]),
            number: AUTO_DOCUMENT_NUMBER,
            deliveryNoteNo: AUTO_DOCUMENT_NUMBER,
          },
        },
        h.ctx(),
      );
      expect((op.payload as { number: string }).number).toBe(wanted.replace(/000001$/, '000002'));
    } finally {
      h.close();
    }
  });

  it('issues invoice + delivery note with batch and expiry on every line; stock only via movements', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '1', 'c1', [AMOX_LATE, PCM]),
        },
        h.ctx(),
      );

      const doc = await h.db.selectFrom('sales_documents').selectAll().executeTakeFirstOrThrow();
      expect(doc).toMatchObject({
        kind: 'invoice',
        delivery_note_no: 'DN-VWS1-000001',
        status: 'paid',
        total_ugx: 131_000,
        paid_ugx: 131_000,
      });
      const sale = await h.db.selectFrom('sales').selectAll().executeTakeFirstOrThrow();
      expect(sale.channel).toBe('wholesale');

      const lines = await h.db
        .selectFrom('sale_lines')
        .innerJoin('batches', 'batches.id', 'sale_lines.batch_id')
        .select([
          'sale_lines.id as id',
          'batches.batch_no as batch_no',
          'batches.expiry_date as exp',
        ])
        .execute();
      expect(lines).toHaveLength(2);
      for (const l of lines) {
        expect(l.batch_no).toBeTruthy();
        expect(l.exp).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }

      const levels = await h.db.selectFrom('stock_levels').selectAll().execute();
      expect(levels.find((l) => l.batch_id === 'b-amox-2')?.qty_base).toBe(800);
      expect(levels.find((l) => l.batch_id === 'b-pcm-1')?.qty_base).toBe(1700);

      // Integrity: hash chain + stock == sum of movements
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('rejects wholesale lines without a real batch, wrong snapshots, bad arithmetic, and unsafe stock', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      const dispatch = (payload: ReturnType<typeof invoicePayload>) =>
        h.bus.dispatch({ type: 'wholesale.invoice_issued', payload }, h.ctx());

      // Schema: batchId is required on every line
      const noBatch = invoicePayload(h, '1', 'c1', [AMOX_LATE]);
      (noBatch.lines[0] as { batchId: string | null }).batchId = null;
      await expect(dispatch(noBatch)).rejects.toThrow();

      // Snapshot mismatch (wrong expiry printed on the line)
      await expect(
        dispatch(invoicePayload(h, '2', 'c1', [{ ...AMOX_LATE, expiry: '2030-01-01' }])),
      ).rejects.toThrow(WholesaleValidationError);

      // Total mismatch
      const bad = invoicePayload(h, '3', 'c1', [AMOX_LATE]);
      bad.totalUgx += 1;
      await expect(dispatch(bad)).rejects.toThrow(/total mismatch/);

      // Built-in blocks: expired and quarantined stock
      await expect(
        dispatch(
          invoicePayload(h, '4', 'c1', [
            { ...PCM, batchId: 'b-pcm-exp', batchNo: 'PCM-EXPIRED', expiry: '2026-01-31' },
          ]),
        ),
      ).rejects.toThrow(SafetyBlockError);
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-pcm-1', status: 'quarantined' } },
        h.ctx(),
      );
      await expect(dispatch(invoicePayload(h, '5', 'c1', [PCM]))).rejects.toThrow(SafetyBlockError);
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-pcm-1', status: 'recalled' } },
        h.ctx(),
      );
      await expect(dispatch(invoicePayload(h, '6', 'c1', [PCM]))).rejects.toThrow(SafetyBlockError);

      // No negative stock on wholesale lines
      await expect(
        dispatch(invoicePayload(h, '7', 'c1', [{ ...AMOX_LATE, qty: 11 }])),
      ).rejects.toThrow(/Insufficient stock/);

      // Credit needs an account
      await expect(
        dispatch(invoicePayload(h, '8', null, [AMOX_LATE], { creditUgx: 10_000 })),
      ).rejects.toThrow(/customer account/);

      expect(await h.db.selectFrom('sales_documents').selectAll().execute()).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('buyerLicenceCheck: require blocks, warn allows, nothing logged unless logOverrides is on', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'noLic');
      await addCustomer(h, 'lic', { licenceNo: 'NDA/PRE/WHP/0042', licenceExpiry: '2027-06-30' });
      await addCustomer(h, 'expLic', { licenceNo: 'NDA/PRE/1', licenceExpiry: '2026-01-01' });
      const sell = (id: string, customerId: string | null, extra?: Record<string, unknown>) =>
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: invoicePayload(h, id, customerId, [{ ...AMOX_LATE, qty: 1 }], {
              ...(extra ? { extra } : {}),
            }),
          },
          h.ctx(),
        );

      await setSetting(h, 'wholesale.buyerLicenceCheck.classB', 'require');
      await expect(sell('1', 'noLic')).rejects.toThrow(ComplianceBlockError);
      await expect(sell('2', 'expLic')).rejects.toThrow(ComplianceBlockError);
      await expect(sell('3', null)).rejects.toThrow(ComplianceBlockError);
      await sell('4', 'lic');
      // A class that is still off is not checked: OTC to an unlicensed buyer is fine.
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '5', 'noLic', [PCM]),
        },
        h.ctx(),
      );

      // warn: the sale goes through, and nothing is recorded without logOverrides
      await setSetting(h, 'wholesale.buyerLicenceCheck.classB', 'warn');
      const ovr = [{ ruleId: 'UG-wholesale-cap206-v1/buyer-licence/classB', reason: 'regular' }];
      const warnOp = await sell('6', 'noLic', { complianceOverrides: ovr });
      expect(warnOp.payload.complianceOverrides).toBeUndefined();
      expect(await h.db.selectFrom('compliance_overrides').selectAll().execute()).toHaveLength(0);

      await setSetting(h, 'compliance.logOverrides', true);
      const logged = await sell('7', 'noLic', { complianceOverrides: ovr });
      expect(logged.payload.complianceOverrides).toEqual(ovr);
      const rows = await h.db.selectFrom('compliance_overrides').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.reason).toBe('regular');

      // Back to off: silent again
      await setSetting(h, 'wholesale.buyerLicenceCheck.classB', 'off');
      await sell('8', 'noLic');
    } finally {
      h.close();
    }
  });

  it('signedOrder: require / follow_up / off', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      const sell = (id: string, lines: InvLine[], extra?: Record<string, unknown>) =>
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: invoicePayload(h, id, 'c1', lines, { ...(extra ? { extra } : {}) }),
          },
          h.ctx(),
        );
      const order = {
        signedOrderId: 'so-1',
        mode: 'reference' as const,
        ref: 'LPO-777',
        purchaserName: 'Dr. Okello',
        purchaserAddress: 'Kampala',
        occupation: 'Pharmacist',
        purpose: 'resale',
      };

      await setSetting(h, 'wholesale.signedOrder', 'require');
      await expect(sell('1', [{ ...AMOX_LATE, qty: 1 }])).rejects.toThrow(
        /signed order is required/,
      );
      // OTC-only documents never need one
      await sell('2', [PCM]);
      await sell('3', [{ ...AMOX_LATE, qty: 1 }], { signedOrder: order });
      const so = await h.db.selectFrom('signed_orders').selectAll().executeTakeFirstOrThrow();
      expect(so).toMatchObject({ document_id: 'doc-3', ref: 'LPO-777', due_by: null });
      expect(so.received_at).not.toBeNull();

      await setSetting(h, 'wholesale.signedOrder', 'follow_up');
      const fu = await sell('4', [{ ...AMOX_LATE, qty: 1 }]);
      expect(fu.payload.signedOrderFollowUp).toEqual({
        signedOrderId: 'so-doc-4',
        dueBy: '2026-11-29T08:00:00.000Z',
      });
      const pending = await h.db
        .selectFrom('signed_orders')
        .selectAll()
        .where('id', '=', 'so-doc-4')
        .executeTakeFirstOrThrow();
      expect(pending.received_at).toBeNull();
      await h.bus.dispatch(
        {
          type: 'wholesale.signed_order_received',
          payload: {
            signedOrderId: 'so-doc-4',
            ref: 'LPO-900',
            receivedAt: '2026-11-28T15:00:00.000Z',
          },
        },
        h.ctx(),
      );
      const done = await h.db
        .selectFrom('signed_orders')
        .selectAll()
        .where('id', '=', 'so-doc-4')
        .executeTakeFirstOrThrow();
      expect(done).toMatchObject({ ref: 'LPO-900', received_at: '2026-11-28T15:00:00.000Z' });

      await setSetting(h, 'wholesale.signedOrder', 'off');
      const off = await sell('5', [{ ...AMOX_LATE, qty: 1 }], { signedOrder: order });
      expect(off.payload.signedOrder).toBeUndefined();
      expect(off.payload.signedOrderFollowUp).toBeUndefined();
      expect(await h.db.selectFrom('signed_orders').selectAll().execute()).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it('credit sales: receivable, credit-limit block / warn / pin, and payments', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1', { creditLimitUgx: 100_000, termsDays: 30 });
      await addCustomer(h, 'nolimit');
      const sell = (id: string, credit: number, customerId = 'c1', approver?: string) =>
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: invoicePayload(h, id, customerId, [{ ...PCM, qty: 1, price: credit }], {
              creditUgx: credit,
            }),
          },
          h.ctx(approver ? { approverUserId: approver } : {}),
        );

      // Default mode is 'pin'
      await sell('1', 50_000); // 50k outstanding
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(50_000);
      await expect(sell('2', 60_000)).rejects.toThrow(CreditLimitError); // 110k > 100k, no PIN
      await sell('3', 60_000, 'c1', 'usr-manager'); // PIN approved
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(110_000);

      await setSetting(h, 'wholesale.creditLimitMode', 'block');
      await expect(sell('4', 10_000, 'c1', 'usr-manager')).rejects.toThrow(/Credit limit exceeded/);
      await setSetting(h, 'wholesale.creditLimitMode', 'warn');
      await sell('5', 10_000);
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(120_000);

      // No limit configured: never checked
      await setSetting(h, 'wholesale.creditLimitMode', 'block');
      await sell('6', 50_000, 'nolimit');

      // Receivables + payments
      const open = await listOpenInvoices(h.db, 'c1', ASOF);
      expect(open.map((o) => o.outstandingUgx)).toEqual([50_000, 60_000, 10_000]);
      const { allocations, unallocatedUgx } = allocatePaymentOldestFirst(
        open.map((o) => ({
          documentId: o.documentId,
          outstandingUgx: o.outstandingUgx,
          createdAt: o.createdAt,
        })),
        70_000,
      );
      expect(unallocatedUgx).toBe(0);
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.payment_received',
            payload: {
              paymentId: 'rcpt-bad',
              customerId: 'c1',
              method: 'cash',
              amountUgx: 70_000,
              receivedAt: '2026-12-01T09:00:00.000Z',
              allocations: [{ documentId: 'doc-1', amountUgx: 70_000 }],
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/exceeds outstanding/);
      await h.bus.dispatch(
        {
          type: 'wholesale.payment_received',
          payload: {
            paymentId: 'rcpt-1',
            customerId: 'c1',
            method: 'momo_mtn',
            amountUgx: 70_000,
            ref: 'MP123',
            receivedAt: '2026-12-01T09:00:00.000Z',
            allocations,
          },
        },
        h.ctx(),
      );
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(50_000);
      const docs = await h.db
        .selectFrom('sales_documents')
        .select(['id', 'status', 'paid_ugx'])
        .where('customer_id', '=', 'c1')
        .orderBy('id')
        .execute();
      expect(docs.find((d) => d.id === 'doc-1')?.status).toBe('paid');
      expect(docs.find((d) => d.id === 'doc-3')?.status).toBe('partial');
      expect(docs.find((d) => d.id === 'doc-5')?.status).toBe('issued');
      const overdue = await listOpenInvoices(h.db, 'c1', '2027-02-01');
      expect(overdue.every((o) => o.overdue)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('returns: only batches sold to that customer, with a reason, into quarantine; release via status change', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      await addCustomer(h, 'c2');
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '1', 'c1', [{ ...AMOX_LATE, qty: 3, discount: 3000 }], {
            creditUgx: 81_000,
          }),
        },
        h.ctx(),
      );
      const returnable = await listReturnableLines(h.db, 'doc-1');
      expect(returnable).toHaveLength(1);
      expect(returnable[0]).toMatchObject({
        batchNo: 'AMX-LATE',
        soldQtyBase: 300,
        returnableQtyBase: 300,
        lineNetUgx: 81_000,
      });

      const ret = (
        id: string,
        customerId: string | null,
        lineId: string,
        qty: number,
        credit: number,
        reason = 'Wrong item',
        cashRefundUgx = 0,
      ) => ({
        creditNoteId: `cn-${id}`,
        number: `CN-VWS1-${id.padStart(6, '0')}`,
        originalDocumentId: 'doc-1',
        customerId,
        reason,
        createdAt: '2026-12-02T10:00:00.000Z',
        cashRefundUgx,
        lines: [
          {
            lineId: `rl-${id}`,
            originalLineId: lineId,
            quarantineBatchId: `qb-${id}`,
            movementId: `mov-ret-${id}`,
            unitLevel: 'box',
            qty,
            qtyBase: qty * 100,
            creditUgx: credit,
          },
        ],
      });
      const origLine = 'ln-1-0';

      // reason is required
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.return_posted', payload: ret('0', 'c1', origLine, 1, 27_000, '  ') },
          h.ctx(),
        ),
      ).rejects.toThrow();
      // wrong customer
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.return_posted', payload: ret('0', 'c2', origLine, 1, 27_000) },
          h.ctx(),
        ),
      ).rejects.toThrow(/customer/);
      // a line that was never sold on this invoice
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.return_posted', payload: ret('0', 'c1', 'ln-nope', 1, 27_000) },
          h.ctx(),
        ),
      ).rejects.toThrow(/was not sold/);
      // more than sold
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.return_posted', payload: ret('0', 'c1', origLine, 4, 108_000) },
          h.ctx(),
        ),
      ).rejects.toThrow(/returnable/);
      // wrong credit value
      await expect(
        h.bus.dispatch(
          { type: 'wholesale.return_posted', payload: ret('0', 'c1', origLine, 1, 28_000) },
          h.ctx(),
        ),
      ).rejects.toThrow(/credit mismatch/);

      // good partial return: 1 of 3 boxes -> 27,000 credit (81,000 / 3)
      await h.bus.dispatch(
        { type: 'wholesale.return_posted', payload: ret('1', 'c1', origLine, 1, 27_000) },
        h.ctx(),
      );
      const qb = await h.db
        .selectFrom('batches')
        .selectAll()
        .where('id', '=', 'qb-1')
        .executeTakeFirstOrThrow();
      expect(qb).toMatchObject({
        status: 'quarantined',
        batch_no: 'AMX-LATE',
        expiry_date: '2028-12-31',
        product_id: 'p-amox',
      });
      const lvl = await h.db
        .selectFrom('stock_levels')
        .selectAll()
        .where('batch_id', '=', 'qb-1')
        .executeTakeFirstOrThrow();
      expect(lvl.qty_base).toBe(100);
      // original batch untouched by the return (still 1000 - 300)
      expect(
        (
          await h.db
            .selectFrom('stock_levels')
            .selectAll()
            .where('batch_id', '=', 'b-amox-2')
            .executeTakeFirstOrThrow()
        ).qty_base,
      ).toBe(700);
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(81_000 - 27_000);
      const inv = await h.db
        .selectFrom('sales_documents')
        .selectAll()
        .where('id', '=', 'doc-1')
        .executeTakeFirstOrThrow();
      expect(inv).toMatchObject({ credited_ugx: 27_000, status: 'partial' });

      // quarantined returns cannot be re-sold until inspected
      await expect(
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: invoicePayload(h, '2', 'c1', [{ ...AMOX_LATE, batchId: 'qb-1', qty: 1 }]),
          },
          h.ctx(),
        ),
      ).rejects.toThrow(SafetyBlockError);

      // remaining returnable is 2 boxes; returning 3 total is rejected, 2 more is fine
      expect((await listReturnableLines(h.db, 'doc-1'))[0]?.returnableQtyBase).toBe(200);
      // The invoice still owes 54,000, so this credit simply reduces it: nothing to pay back
      // (Q23; the pay-back and account-credit paths are tested in m14-returns-and-scope.test.ts).
      await h.bus.dispatch(
        {
          type: 'wholesale.return_posted',
          payload: ret('2', 'c1', origLine, 2, 54_000, 'Damaged in transit'),
        },
        h.ctx(),
      );
      expect((await listReturnableLines(h.db, 'doc-1'))[0]?.returnableQtyBase).toBe(0);
      expect(await customerBalanceUgx(h.db, 'c1')).toBe(81_000 - 27_000 - 54_000);

      // inspected and released -> sellable again (existing batch.status_changed op)
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'qb-1', status: 'available' } },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '3', 'c1', [{ ...AMOX_LATE, batchId: 'qb-1', qty: 1 }]),
        },
        h.ctx(),
      );

      // a wholesale invoice can't be voided / refunded through the retail commands
      await expect(
        h.bus.dispatch(
          {
            type: 'sale.voided',
            payload: {
              voidId: 'v1',
              originalSaleId: 'sale-1',
              reason: 'oops',
              voidedAt: '2026-12-03T00:00:00.000Z',
              lines: [],
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/customer return/);

      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('lists recent invoices newest first, walk-in and paid ones included, to print again', async () => {
    const h = await setup();
    try {
      await seedCatalogue(h);
      await addCustomer(h, 'c1');
      const issue = (id: string, customerId: string | null, at: string, creditUgx = 0) =>
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: invoicePayload(h, id, customerId, [{ ...PCM, qty: 1, price: 40_000 }], {
              creditUgx,
              extra: { createdAt: at },
            }),
          },
          h.ctx(),
        );
      await issue('1', null, '2026-11-28T08:00:00.000Z'); // walk-in, paid in cash
      await issue('2', 'c1', '2026-11-28T09:00:00.000Z', 15_000); // part on account
      await issue('3', 'c1', '2026-11-28T10:00:00.000Z'); // paid in full

      const recent = await listRecentInvoices(h.db);
      expect(recent.map((r) => [r.number, r.customerName, r.totalUgx, r.outstandingUgx])).toEqual([
        ['INV-VWS1-000003', 'Customer c1', 40_000, 0],
        ['INV-VWS1-000002', 'Customer c1', 40_000, 15_000],
        ['INV-VWS1-000001', 'Walk-in', 40_000, 0],
      ]);
      expect((await listRecentInvoices(h.db, 2)).map((r) => r.documentId)).toEqual([
        'doc-3',
        'doc-2',
      ]);
    } finally {
      h.close();
    }
  });

  it('rebuilds all wholesale projections identically from the op log', async () => {
    const h = await setup();
    try {
      await openTestShift(h); // cash taken on a receivable needs an open shift
      await seedCatalogue(h);
      await setSetting(h, 'wholesale.signedOrder', 'follow_up');
      await setSetting(h, 'wholesale.creditLimitMode', 'warn');
      await addCustomer(h, 'c1', { creditLimitUgx: 500_000, tin: null, licenceNo: 'L-1' });
      await h.bus.dispatch(
        {
          type: 'price_list.upserted',
          payload: { priceListId: 'pl-ws', fields: { name: 'Wholesale', kind: 'wholesale' } },
        },
        h.ctx(),
      );
      for (const [min, price] of [
        [1, 29_000],
        [10, 27_000],
      ] as const) {
        await h.bus.dispatch(
          {
            type: 'price_list_item.set',
            payload: {
              priceListId: 'pl-ws',
              productId: 'p-amox',
              unitLevel: 'box',
              minQty: min,
              priceUgx: price,
            },
          },
          h.ctx(),
        );
      }
      await h.bus.dispatch(
        {
          type: 'price_list_item.set',
          payload: {
            priceListId: 'pl-ws',
            productId: 'p-amox',
            unitLevel: 'box',
            minQty: 10,
            priceUgx: null,
          },
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.invoice_issued',
          payload: invoicePayload(h, '1', 'c1', [AMOX_LATE, PCM], { creditUgx: 60_000 }),
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.payment_received',
          payload: {
            paymentId: 'rcpt-1',
            customerId: 'c1',
            method: 'cash',
            shiftId: 'shift-t',
            amountUgx: 20_000,
            receivedAt: '2026-12-01T09:00:00.000Z',
            allocations: [{ documentId: 'doc-1', amountUgx: 20_000 }],
          },
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'wholesale.return_posted',
          payload: {
            creditNoteId: 'cn-1',
            number: 'CN-VWS1-000001',
            originalDocumentId: 'doc-1',
            customerId: 'c1',
            reason: 'Customer changed mind',
            createdAt: '2026-12-02T10:00:00.000Z',
            cashRefundUgx: 0,
            lines: [
              {
                lineId: 'rl-1',
                originalLineId: 'ln-1-1',
                quarantineBatchId: 'qb-1',
                movementId: 'mov-ret-1',
                unitLevel: 'box',
                qty: 1,
                qtyBase: 100,
                creditUgx: 25_000,
              },
            ],
          },
        },
        h.ctx(),
      );

      const tables = [
        'settings',
        'customers',
        'price_lists',
        'price_list_items',
        'sales_documents',
        'credit_note_lines',
        'customer_ledger',
        'signed_orders',
        'compliance_overrides',
        'stock_levels',
        'sale_lines',
      ] as const;
      const snapshot = async () => {
        const out: Record<string, unknown[]> = {};
        for (const t of tables) {
          out[t] = (
            await sql`SELECT * FROM ${sql.table(t)} ORDER BY ${sql.ref(sqlOrder(t))}`.execute(h.db)
          ).rows;
        }
        return out;
      };
      const before = await snapshot();
      expect(before['price_list_items']).toHaveLength(1); // 10+ break removed
      const { replayedOps } = await rebuildProjections(h.db);
      expect(replayedOps).toBeGreaterThan(10);
      expect(await snapshot()).toEqual(before);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);

      // numbering for the new document series continues from the ledger
      expect(await nextDocumentNumber(h.db, 'DN', 'dev-ws-1')).toBe('DN-VWS1-000002');
      expect(await nextDocumentNumber(h.db, 'CN', 'dev-ws-1')).toBe('CN-VWS1-000002');
    } finally {
      h.close();
    }
  });
});

function sqlOrder(table: string): string {
  switch (table) {
    case 'settings':
      return 'key';
    case 'price_list_items':
      return 'min_qty';
    case 'stock_levels':
      return 'batch_id';
    default:
      return 'id';
  }
}

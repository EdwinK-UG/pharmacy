import { CommandBus, calculateTenderSummary, quickAddProduct, ugx } from '@dawa/core';
import type { CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_DRAFT_CART_ID, decodeActiveDraft, writeActiveDraft } from './active-draft.js';
import {
  clearSoldCart,
  createDraftSaver,
  NO_TENDER,
  parkCart,
  saleCompletedCommand,
  sellCart,
  switchToParkedCart,
  otherDialogShown,
  tenderKeyEvent,
  tenderReducer,
  type TenderState,
} from './counter-steps.js';
import type { CartLine } from './RetailPos.js';

/**
 * The Sell screen's sale, park and resume steps, run on a real ledger through the real command bus
 * (review of #189, T5). Each test fails if the rule it names is broken in counter-steps.ts.
 */

const DEVICE = 'dev-till-1';
const NOW = Date.UTC(2026, 11, 10, 9, 0, 0);

const dbs: Array<ReturnType<typeof createDawaDb<LedgerDatabase>>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (dbs.length) await dbs.pop()?.destroy();
});

async function till() {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, DEVICE, 'unenforced');
  let n = 0;
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: DEVICE,
    actorUserId: 'usr-clerk',
    nowMs: NOW + (n += 1) * 10,
  });
  await quickAddProduct(
    bus,
    {
      productId: 'p-amox',
      brandName: 'Amoxyl',
      regClass: 'OTC',
      units: [
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true },
        { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30_000, splittable: true },
      ],
    },
    ctx(),
  );
  await bus.dispatch(
    {
      type: 'batch.received',
      payload: {
        batchId: 'b-amox',
        productId: 'p-amox',
        batchNo: 'AMX1',
        expiryDate: '2028-06-30',
        costPerBaseUnit: 200,
        receivedAt: new Date(NOW).toISOString(),
        qtyBase: 500,
        movementId: 'mov-rcv-amox',
      },
    },
    ctx(),
  );
  await bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-1',
        userId: 'usr-clerk',
        openingFloatUgx: 0,
        openedAt: new Date(NOW).toISOString(),
      },
    },
    ctx(),
  );
  /** Raw SQL on the same database, to break it on purpose. */
  const raw = (statement: string) => executor.execute(statement);
  return { db, bus, ctx, raw, ledger: { db, deviceId: DEVICE } };
}

const line = (lineKey: string, qty: number): CartLine => ({
  lineKey,
  productId: 'p-amox',
  brandName: 'Amoxyl',
  strengthLabel: '500 mg',
  dosageForm: 'capsule',
  unitLevel: 'tablet',
  unitName: 'Tablet',
  unitBaseQty: 1,
  unitPriceUgx: 400,
  qty,
  discountUgx: 0,
  batchId: 'b-amox',
  batchNo: 'AMX1',
  expiryDate: '2028-06-30',
  costBaseUgx: 200,
  dosageShorthand: '',
  labelInstructions: null,
  unallocatedNegative: false,
  requestUnitLevel: 'tablet',
  quotedPackPriceUgx: 400,
});

async function rows(db: Awaited<ReturnType<typeof till>>['db']) {
  return db.selectFrom('parked_carts').select(['id', 'payload_json']).orderBy('id').execute();
}

/** The saved cart on screen, decoded (null when there is none). */
async function onScreen(db: Awaited<ReturnType<typeof till>>['db']) {
  const row = (await rows(db)).find((r) => r.id === ACTIVE_DRAFT_CART_ID);
  return row ? decodeActiveDraft<CartLine>(row.payload_json) : null;
}

/** Every saved copy of a line, by its key, across the parked carts and the cart on screen. */
async function copiesOf(db: Awaited<ReturnType<typeof till>>['db'], lineKey: string) {
  let n = 0;
  for (const r of await rows(db)) {
    const parsed = JSON.parse(r.payload_json) as CartLine[] | { lines: CartLine[] };
    const lines = Array.isArray(parsed) ? parsed : parsed.lines;
    n += lines.filter((l) => l.lineKey === lineKey).length;
  }
  return n;
}

function sale(lines: CartLine[], saleId: string) {
  const subtotal = lines.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0);
  const payments = [{ method: 'cash' as const, amountUgx: ugx(subtotal) }];
  return saleCompletedCommand({
    saleId,
    receiptNumber: `RCP-TEST-${saleId}`,
    cashierId: 'usr-clerk',
    customerLabel: '',
    patientId: null,
    shiftId: 'shift-1',
    summary: calculateTenderSummary(ugx(subtotal), ugx(0), payments),
    payments,
    lines,
    nowMs: NOW,
  });
}

describe('the sale command', () => {
  const input = (over: { customerLabel: string; patientId: string | null }) => {
    const lines = [line('l1', 1)];
    const payments = [{ method: 'cash' as const, amountUgx: ugx(400) }];
    return saleCompletedCommand({
      saleId: 'sale-p',
      receiptNumber: 'RCP-TEST-P',
      cashierId: 'usr-clerk',
      shiftId: 'shift-1',
      summary: calculateTenderSummary(ugx(400), ugx(0), payments),
      payments,
      lines,
      nowMs: NOW,
      ...over,
    });
  };
  const payloadOf = (c: ReturnType<typeof saleCompletedCommand>) =>
    c.payload as { customerId: string | null; patientId: string | null };

  it('a picked patient is linked by id: the typed name is not copied into the sale', () => {
    const p = payloadOf(input({ customerLabel: 'Synthetic Patient', patientId: 'pat-1' }));
    expect(p.patientId).toBe('pat-1');
    expect(p.customerId).toBe(null);
  });

  it('with no patient, a typed name is kept (trimmed), and a blank one is null', () => {
    expect(payloadOf(input({ customerLabel: '  Walk-in A  ', patientId: null })).customerId).toBe(
      'Walk-in A',
    );
    expect(payloadOf(input({ customerLabel: '   ', patientId: null })).customerId).toBe(null);
  });
});

describe('the waiting save of the cart on screen (R3-N1)', () => {
  it('a burst of changes is one save, of the newest cart, 250 ms after the last', () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const saver = createDraftSaver<number>(save);
    saver.schedule([1]);
    vi.advanceTimersByTime(200);
    saver.schedule([1, 2]);
    vi.advanceTimersByTime(200);
    saver.schedule([1, 2, 3]);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([1, 2, 3]);
  });

  it('flush saves what is waiting at once (the window hidden or closed), and only once', () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const saver = createDraftSaver<number>(save);
    saver.flush();
    expect(save).not.toHaveBeenCalled();
    saver.schedule([7]);
    saver.flush();
    expect(save).toHaveBeenCalledWith([7]);
    vi.advanceTimersByTime(1_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(saver.pending()).toBe(false);
  });
});

describe('a sale (R3-M1)', () => {
  it('marks the saved cart with the sale before sale.completed is written', async () => {
    const t = await till();
    const cart = [line('l1', 2)];
    let markSeenBySale: string | null = 'not read';
    const result = await sellCart(
      t.ledger,
      { cancel: () => undefined },
      cart,
      'sale-1',
      async () => {
        // The moment the sale is written, the cart on screen already names it.
        markSeenBySale = (await onScreen(t.db))?.saleId ?? null;
        return t.bus.dispatch(sale(cart, 'sale-1'), t.ctx());
      },
    );
    expect(result).toBeTruthy();
    expect(markSeenBySale).toBe('sale-1');
    const sold = await t.db.selectFrom('sales').select(['id', 'total']).execute();
    expect(sold).toEqual([{ id: 'sale-1', total: 800 }]);
    await clearSoldCart(t.ledger);
    expect(await onScreen(t.db)).toBe(null);
  });

  it('no mark, no sale: when the cart cannot be saved first, nothing is written', async () => {
    const t = await till();
    await t.raw('DROP TABLE parked_carts');
    const write = vi.fn(() => t.bus.dispatch(sale([line('l1', 1)], 'sale-2'), t.ctx()));
    await expect(
      sellCart(t.ledger, { cancel: () => undefined }, [line('l1', 1)], 'sale-2', write),
    ).rejects.toThrow(/^Nothing was sold/);
    expect(write).not.toHaveBeenCalled();
    expect(await t.db.selectFrom('sales').select('id').execute()).toEqual([]);
  });

  it('cancels a save still waiting: it never lands after the sale and puts the cart back', async () => {
    const t = await till();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const saved: number[] = [];
    const saver = createDraftSaver<CartLine>((lines) => {
      saved.push(lines.length);
      return writeActiveDraft(t.db, DEVICE, lines, null);
    });
    const cart = [line('l1', 1)];
    saver.schedule(cart);
    await sellCart(t.ledger, saver, cart, 'sale-3', () =>
      t.bus.dispatch(sale(cart, 'sale-3'), t.ctx()),
    );
    await clearSoldCart(t.ledger);
    vi.advanceTimersByTime(1_000);
    expect(saved).toEqual([]);
    expect(await onScreen(t.db)).toBe(null);
  });
});

describe('park and switch (R3-M2)', () => {
  it('a park leaves exactly one copy of the cart, and none on screen', async () => {
    const t = await till();
    const cart = [line('a1', 1), line('a2', 3)];
    await writeActiveDraft(t.db, DEVICE, cart, null);
    const id = await parkCart(t.ledger, { cancel: () => undefined }, cart, 'Customer #1 (2 items)');
    expect(await onScreen(t.db)).toBe(null);
    expect((await rows(t.db)).map((r) => r.id)).toEqual([id]);
    expect(await copiesOf(t.db, 'a1')).toBe(1);
    expect(await copiesOf(t.db, 'a2')).toBe(1);
  });

  it('a park cancels a save still waiting, so the parked cart is not also put back on screen', async () => {
    const t = await till();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const writes: Promise<void>[] = [];
    const saver = createDraftSaver<CartLine>((lines) => {
      const w = writeActiveDraft(t.db, DEVICE, lines, null);
      writes.push(w);
      return w;
    });
    const cart = [line('a1', 1)];
    saver.schedule(cart);
    await parkCart(t.ledger, saver, cart, 'Customer #1 (1 items)');
    vi.advanceTimersByTime(1_000);
    await Promise.all(writes);
    expect(writes).toEqual([]);
    expect(await copiesOf(t.db, 'a1')).toBe(1);
  });

  it('opening a parked cart parks the cart on screen first, in the same write', async () => {
    const t = await till();
    const b = [line('b1', 5)];
    const bId = await parkCart(t.ledger, { cancel: () => undefined }, b, 'Customer #1 (1 items)');
    const a = [line('a1', 2)];
    await writeActiveDraft(t.db, DEVICE, a, null);
    const cancel = vi.fn();
    const aId = await switchToParkedCart(
      t.ledger,
      { cancel },
      { current: a, currentLabel: 'Customer #2 (1 items)', parkedId: bId, lines: b },
    );
    expect(cancel).toHaveBeenCalled();
    expect(aId).not.toBe(null);
    // Customer A is parked, customer B is on screen, and each cart exists exactly once.
    expect((await onScreen(t.db))?.lines.map((l) => l.lineKey)).toEqual(['b1']);
    expect((await rows(t.db)).map((r) => r.id).sort()).toEqual([ACTIVE_DRAFT_CART_ID, aId].sort());
    expect(await copiesOf(t.db, 'a1')).toBe(1);
    expect(await copiesOf(t.db, 'b1')).toBe(1);
  });

  it('a switch that fails changes nothing: the parked cart is not lost, nor parked twice', async () => {
    const t = await till();
    const b = [line('b1', 5)];
    const bId = await parkCart(t.ledger, { cancel: () => undefined }, b, 'Customer #1 (1 items)');
    // The last write of the switch (the cart on screen) is refused, as a full disk would.
    await t.raw(
      `CREATE TRIGGER refuse_draft BEFORE INSERT ON parked_carts WHEN NEW.id = '${ACTIVE_DRAFT_CART_ID}'
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    await expect(
      switchToParkedCart(
        t.ledger,
        { cancel: () => undefined },
        {
          current: [line('a1', 2)],
          currentLabel: 'Customer #2 (1 items)',
          parkedId: bId,
          lines: b,
        },
      ),
    ).rejects.toThrow(/disk full/);
    expect((await rows(t.db)).map((r) => r.id)).toEqual([bId]);
    expect(await copiesOf(t.db, 'b1')).toBe(1);
    expect(await copiesOf(t.db, 'a1')).toBe(0);
  });
});

describe('the tender (R3-M3)', () => {
  const paid: TenderState = {
    open: true,
    payments: [
      { method: 'cash', amountUgx: ugx(5_000) },
      { method: 'momo_mtn', amountUgx: ugx(3_000), ref: 'MP123' },
    ],
  };

  it('Esc closes it and drops its payments, never keeping them for the next customer', () => {
    const action = tenderKeyEvent('Escape', { settled: false, submitting: false });
    expect(action).toBe('cancel');
    const after = tenderReducer(paid, { type: 'cancel' });
    expect(after).toEqual(NO_TENDER);
    // Opened again for the same cart: no old lines come back.
    expect(tenderReducer(after, { type: 'open' }).payments).toEqual([]);
  });

  it('Esc in the tender is its own unless another dialog is shown over it', () => {
    const dialog = (pos: string | null, shown: boolean) => ({
      getAttribute: (name: string) => (name === 'data-pos-dialog' ? pos : null),
      getClientRects: () => ({ length: shown ? 1 : 0 }),
    });
    const page = (...dialogs: ReturnType<typeof dialog>[]) => ({ querySelectorAll: () => dialogs });
    expect(otherDialogShown(page(dialog('tender', true)), 'tender')).toBe(false);
    // An approval (no Sell screen mark) asked over the tender: Esc is the approval's.
    expect(otherDialogShown(page(dialog('tender', true), dialog(null, true)), 'tender')).toBe(true);
    // The shift dialog is a Sell screen dialog too, but not the tender.
    expect(otherDialogShown(page(dialog('tender', true), dialog('shift', true)), 'tender')).toBe(
      true,
    );
    // A dialog in the page but not shown takes no keys.
    expect(otherDialogShown(page(dialog('tender', true), dialog(null, false)), 'tender')).toBe(
      false,
    );
  });

  it('F9 sells only once it is paid in full, and not twice', () => {
    expect(tenderKeyEvent('F9', { settled: false, submitting: false })).toBe(null);
    expect(tenderKeyEvent('F9', { settled: true, submitting: false })).toBe('sell');
    expect(tenderKeyEvent('F9', { settled: true, submitting: true })).toBe(null);
    expect(tenderKeyEvent('Enter', { settled: true, submitting: false })).toBe(null);
  });

  it('hidden for the open-shift dialog it keeps its lines; a cart changing hands drops them', () => {
    const hidden = tenderReducer(paid, { type: 'hide' });
    expect(hidden).toEqual({ ...paid, open: false });
    expect(tenderReducer(paid, { type: 'clearLines' })).toEqual({ open: true, payments: [] });
    expect(tenderReducer(paid, { type: 'remove', index: 0 }).payments).toEqual([paid.payments[1]]);
  });
});

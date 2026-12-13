import {
  generateUlid,
  type LedgerCommand,
  type TenderPaymentLine,
  type TenderSummary,
} from '@dawa/core';
import type { DawaLedgerDb } from '../db/client.js';
import { trackSaleInFlight, writeActiveDraft } from './active-draft.js';
import type { CartLine } from './RetailPos.js';

/**
 * The steps the Sell screen takes with the ledger when a cart changes hands: sold, parked, or
 * swapped for a parked one. They live here, outside the component, so each rule is tested on a real
 * ledger and command bus (review of #189, T5):
 * - the saved cart is marked with the sale's id BEFORE `sale.completed` is written (R3-M1);
 * - a park leaves exactly one copy of the cart;
 * - opening a parked cart parks the cart on screen first (R3-M2);
 * - a save still waiting (the 250 ms debounce, R3-N1) is cancelled by a sale, a park or a switch,
 *   which write the saved cart themselves, at once.
 */
export interface CounterLedger {
  db: DawaLedgerDb;
  deviceId: string;
}

/**
 * The saved copy of the cart on screen, written `delayMs` after the cart last changed: a dose typed
 * is one write, not one per key (review R3-N1). `flush` writes what is waiting at once (leaving the
 * screen, the window hidden or closed); `cancel` drops it (a sale, a park or a switch writes the
 * saved cart itself).
 */
export interface DraftSaver<L> {
  schedule: (lines: readonly L[]) => void;
  cancel: () => void;
  flush: () => void;
  pending: () => boolean;
}

export function createDraftSaver<L>(
  save: (lines: readonly L[]) => unknown,
  delayMs = 250,
): DraftSaver<L> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting: readonly L[] = [];
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const run = () => {
    timer = null;
    void save(waiting);
  };
  return {
    schedule: (lines) => {
      cancel();
      waiting = lines;
      timer = setTimeout(run, delayMs);
    },
    cancel,
    flush: () => {
      if (timer === null) return;
      cancel();
      run();
    },
    pending: () => timer !== null,
  };
}

/** Writes a parked cart, inside the caller's transaction. */
async function insertParkedCart(
  trx: DawaLedgerDb,
  deviceId: string,
  lines: readonly CartLine[],
  label: string,
): Promise<string> {
  const id = `park-${generateUlid()}`;
  await trx
    .insertInto('parked_carts')
    .values({
      id,
      label,
      branch_id: 'br-main',
      device_id: deviceId,
      payload_json: JSON.stringify(lines),
      updated_at: new Date().toISOString(),
    })
    .execute();
  return id;
}

/**
 * Sells the cart: the waiting save is cancelled, the saved cart is marked with the sale's id, and
 * only then is the sale written (`write`). The sale and the clearing of the saved cart are two
 * writes: if the app dies between them, the next restore finds this sale and drops the cart instead
 * of putting a paid cart back on screen to be sold twice (review R3-M1). No mark, no sale.
 */
export async function sellCart<T>(
  ledger: CounterLedger,
  saver: Pick<DraftSaver<CartLine>, 'cancel'>,
  lines: readonly CartLine[],
  saleId: string,
  write: () => Promise<T>,
): Promise<T> {
  saver.cancel();
  try {
    await writeActiveDraft(ledger.db, ledger.deviceId, lines, saleId);
  } catch (err) {
    throw new Error(
      `Nothing was sold: the cart could not be saved before the sale (${
        err instanceof Error ? err.message : String(err)
      }). Press F9 again.`,
    );
  }
  // A Sell screen opened meanwhile (a desk switch) waits for this before restoring anything.
  return trackSaleInFlight(saleId, write());
}

/**
 * Clears the saved cart after a sale. One retry; if that fails too it is harmless: the row names
 * the sale, so the next restore drops it.
 */
export async function clearSoldCart(ledger: CounterLedger): Promise<void> {
  await writeActiveDraft(ledger.db, ledger.deviceId, [], null).catch(() =>
    writeActiveDraft(ledger.db, ledger.deviceId, [], null).catch(() => undefined),
  );
}

/**
 * Parks the cart and takes it off the screen in one write: a crash never leaves it both parked and
 * saved as the cart on screen (two copies of one customer's cart, sold twice). Returns its id.
 */
export async function parkCart(
  ledger: CounterLedger,
  saver: Pick<DraftSaver<CartLine>, 'cancel'>,
  lines: readonly CartLine[],
  label: string,
): Promise<string> {
  saver.cancel();
  return ledger.db.transaction().execute(async (trx) => {
    const id = await insertParkedCart(trx, ledger.deviceId, lines, label);
    await writeActiveDraft(trx, ledger.deviceId, [], null);
    return id;
  });
}

/**
 * Opens parked cart `parkedId` with `lines` (already checked against today). A cart in progress
 * (`current`, with its label) is parked first, never thrown away (review R3-M2), all in one write
 * with the switch itself. Returns the id the current cart was parked under, or null.
 */
export async function switchToParkedCart(
  ledger: CounterLedger,
  saver: Pick<DraftSaver<CartLine>, 'cancel'>,
  input: {
    current: readonly CartLine[];
    currentLabel: string | null;
    parkedId: string;
    lines: readonly CartLine[];
  },
): Promise<string | null> {
  saver.cancel();
  return ledger.db.transaction().execute(async (trx) => {
    const id =
      input.current.length > 0 && input.currentLabel
        ? await insertParkedCart(trx, ledger.deviceId, input.current, input.currentLabel)
        : null;
    await trx.deleteFrom('parked_carts').where('id', '=', input.parkedId).execute();
    await writeActiveDraft(trx, ledger.deviceId, input.lines, null);
    return id;
  });
}

export interface SaleInput {
  saleId: string;
  receiptNumber: string;
  cashierId: string;
  /** A typed customer name; ignored when a patient is picked (linked by id, never copied). */
  customerLabel: string;
  patientId: string | null;
  shiftId: string | null;
  summary: TenderSummary;
  payments: readonly TenderPaymentLine[];
  lines: readonly CartLine[];
  nowMs: number;
  complianceOverrides?: { ruleId: string; reason: string | null }[];
}

/** The `sale.completed` command for a cart and its tender (an existing op; nothing new). */
export function saleCompletedCommand(input: SaleInput): LedgerCommand<'sale.completed'> {
  const { summary, nowMs } = input;
  return {
    type: 'sale.completed',
    payload: {
      saleId: input.saleId,
      number: input.receiptNumber,
      channel: 'retail',
      cashierId: input.cashierId,
      // A picked patient is linked by id: their name is not copied into the sale record.
      customerId: input.patientId ? null : input.customerLabel.trim() || null,
      patientId: input.patientId,
      shiftId: input.shiftId,
      subtotalUgx: summary.subtotalUgx as number,
      discountUgx: summary.discountUgx as number,
      taxUgx: 0,
      totalUgx: summary.payableTotalUgx as number,
      roundingUgx: summary.roundingDeltaUgx as number,
      createdAt: new Date(nowMs).toISOString(),
      lines: input.lines.map((l) => ({
        lineId: `sl-${generateUlid(nowMs)}`,
        productId: l.productId,
        batchId: l.batchId,
        movementId: `mov-${generateUlid(nowMs)}`,
        unitLevel: l.unitLevel,
        qty: l.qty,
        qtyBase: l.qty * l.unitBaseQty,
        unitPriceUgx: l.unitPriceUgx,
        discountUgx: l.discountUgx,
        discountReason: l.discountReason ?? null,
        costBaseUgx: l.costBaseUgx,
        labelInstructions: l.labelInstructions,
      })),
      payments: input.payments.map((p) => ({
        paymentId: `pay-${generateUlid(nowMs)}`,
        method: p.method,
        amountUgx: p.amountUgx as number,
        ref: p.ref ?? null,
      })),
      ...(input.complianceOverrides ? { complianceOverrides: input.complianceOverrides } : {}),
    },
  };
}

/**
 * The tender's open state and payment lines. Its lines belong to ONE customer's cart: Esc (or
 * "Cancel (Esc)") closes it and drops them, never keeping them for later; a cart changing hands
 * (sold, parked, swapped, emptied, another user) drops them too (review R3-M3).
 */
export interface TenderState {
  open: boolean;
  payments: TenderPaymentLine[];
}

export const NO_TENDER: TenderState = { open: false, payments: [] };

export type TenderEvent =
  | { type: 'open' }
  /** Closed to show something else (the open-shift dialog): its lines stay with the cart. */
  | { type: 'hide' }
  | { type: 'add'; payment: TenderPaymentLine }
  | { type: 'remove'; index: number }
  /** Esc or "Cancel (Esc)": closed, and its lines dropped. */
  | { type: 'cancel' }
  /** The cart changed hands: its lines are dropped (the tender stays as it was). */
  | { type: 'clearLines' };

export function tenderReducer(state: TenderState, event: TenderEvent): TenderState {
  switch (event.type) {
    case 'open':
      return state.open ? state : { ...state, open: true };
    case 'hide':
      return state.open ? { ...state, open: false } : state;
    case 'add':
      return { ...state, payments: [...state.payments, event.payment] };
    case 'remove':
      return { ...state, payments: state.payments.filter((_, i) => i !== event.index) };
    case 'cancel':
      return NO_TENDER;
    case 'clearLines':
      return state.payments.length === 0 ? state : { ...state, payments: [] };
  }
}

/** The part of a dialog element `otherDialogShown` reads. */
export interface DialogLike {
  getAttribute(name: string): string | null;
  getClientRects(): { length: number };
}

/**
 * Is a dialog other than the Sell screen's `own` one on screen? Then Escape is that dialog's (an
 * approval asked over the tender, say). A dialog that is in the page but not shown does not count.
 */
export function otherDialogShown(
  root: { querySelectorAll(selector: string): Iterable<DialogLike> },
  own: string,
): boolean {
  return [...root.querySelectorAll('[aria-modal="true"]')].some(
    (d) => d.getAttribute('data-pos-dialog') !== own && d.getClientRects().length > 0,
  );
}

/** What a key does while the tender is open: Esc cancels it, F9 sells once it is paid in full. */
export function tenderKeyEvent(
  key: string,
  tender: { settled: boolean; submitting: boolean },
): 'cancel' | 'sell' | null {
  if (key === 'Escape') return 'cancel';
  if (key === 'F9' && tender.settled && !tender.submitting) return 'sell';
  return null;
}

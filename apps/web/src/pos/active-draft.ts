import type { DawaLedgerDb } from '../db/client.js';

/**
 * The cart on the Sell screen is saved in one `parked_carts` row, so a restart, a crash or a desk
 * switch brings back the cart that was being built (PLAN §4.1). Only an UNPAID cart may come back:
 * a paid one put back on screen is sold twice when the cashier presses F9 (review R3-M1).
 *
 * So the row also says which sale the cart is about to become. Just before a sale is written, the
 * row is saved with that sale's id (`saleId`). The sale and the clearing of the row are separate
 * writes; whatever happens between them (a power cut, a closed tab, a refused delete), the next
 * restore finds the sale with that id and drops the cart instead of showing it again.
 */
export const ACTIVE_DRAFT_CART_ID = 'active-draft-cart';

export interface ActiveDraft<L> {
  lines: L[];
  /** The id of the sale being made from this cart, while it is written; otherwise null. */
  saleId: string | null;
}

/** The row's JSON. A cart not being sold keeps the plain shape; older rows are a bare array. */
export function encodeActiveDraft<L>(lines: readonly L[], saleId: string | null): string {
  return JSON.stringify(saleId ? { saleId, lines } : { lines });
}

/** Reads a saved row (this shape, or the bare array older versions wrote). Null if unreadable. */
export function decodeActiveDraft<L>(json: string): ActiveDraft<L> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) return { lines: parsed as L[], saleId: null };
  if (parsed === null || typeof parsed !== 'object') return null;
  const { lines, saleId } = parsed as { lines?: unknown; saleId?: unknown };
  if (!Array.isArray(lines)) return null;
  return {
    lines: lines as L[],
    saleId: typeof saleId === 'string' && saleId.length > 0 ? saleId : null,
  };
}

/**
 * Saves the cart on screen, marked with the sale being made from it (if any). An empty cart
 * deletes the row. Errors are thrown: the caller decides whether a failure matters.
 */
export async function writeActiveDraft<L>(
  db: DawaLedgerDb,
  deviceId: string,
  lines: readonly L[],
  saleId: string | null,
): Promise<void> {
  if (lines.length === 0) {
    await db.deleteFrom('parked_carts').where('id', '=', ACTIVE_DRAFT_CART_ID).execute();
    return;
  }
  const payload = encodeActiveDraft(lines, saleId);
  const nowIso = new Date().toISOString();
  await db
    .insertInto('parked_carts')
    .values({
      id: ACTIVE_DRAFT_CART_ID,
      label: 'Active Draft',
      branch_id: 'br-main',
      device_id: deviceId,
      payload_json: payload,
      updated_at: nowIso,
    })
    .onConflict((oc) => oc.column('id').doUpdateSet({ payload_json: payload, updated_at: nowIso }))
    .execute();
}

/**
 * Sales being written right now in this tab, by sale id. A Sell screen opened meanwhile (a desk
 * switch during F9) waits for the sale to settle before it decides what to do with the saved cart.
 */
const salesInFlight = new Map<string, Promise<void>>();

/** Registers the writing of sale `saleId` (from the saved-cart mark to the end of the write). */
export function trackSaleInFlight<T>(saleId: string, work: Promise<T>): Promise<T> {
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  salesInFlight.set(saleId, settled);
  void settled.then(() => {
    if (salesInFlight.get(saleId) === settled) salesInFlight.delete(saleId);
  });
  return work;
}

export type DraftToRestore<L> =
  | { kind: 'none' }
  | { kind: 'restore'; lines: L[] }
  /** The saved cart was already sold (receipt `receiptNumber`): it was dropped, not restored. */
  | { kind: 'sold'; receiptNumber: string };

/**
 * Reads the saved cart NOW (never an older copy read before a sale) and says what the Sell screen
 * should do with it. A cart that became a sale is dropped: the row is deleted if it is still that
 * cart (a new cart saved meanwhile is kept), and a failed delete is harmless (it is dropped again).
 */
export async function loadDraftToRestore<L>(db: DawaLedgerDb): Promise<DraftToRestore<L>> {
  for (let attempt = 0; ; attempt += 1) {
    const row = await db
      .selectFrom('parked_carts')
      .select('payload_json')
      .where('id', '=', ACTIVE_DRAFT_CART_ID)
      .executeTakeFirst();
    if (!row) return { kind: 'none' };
    const draft = decodeActiveDraft<L>(row.payload_json);
    if (!draft || draft.lines.length === 0) return { kind: 'none' };
    if (!draft.saleId) return { kind: 'restore', lines: draft.lines };

    const writing = salesInFlight.get(draft.saleId);
    if (writing && attempt === 0) {
      // That sale is being written in this tab: wait for it, then read the row again.
      await writing;
      continue;
    }
    const sale = await db
      .selectFrom('sales')
      .select('number')
      .where('id', '=', draft.saleId)
      .executeTakeFirst();
    if (!sale) return { kind: 'restore', lines: draft.lines };
    try {
      await db
        .deleteFrom('parked_carts')
        .where('id', '=', ACTIVE_DRAFT_CART_ID)
        .where('payload_json', '=', row.payload_json)
        .execute();
    } catch {
      // Left as it is: it still names its sale, so the next restore drops it again.
    }
    return { kind: 'sold', receiptNumber: sale.number };
  }
}

/**
 * The canonical order of the ledger and when ops may be applied out of it (ADR-025).
 *
 * Projections are defined as "every op applied in (hlc, id) order" (`rebuildProjections`). A device
 * that receives ops from others applies them incrementally only when that gives the same result:
 *  - an op that sorts after everything already applied is simply the next step of that order;
 *  - an op that sorts BEFORE ops already applied (a "late" op: written on another device while
 *    this one was writing too) may be applied in place only if it COMMUTES with every op already
 *    applied after it. Otherwise the ingest replays the projections from all the ops.
 *
 * Whether two ops commute is decided from their footprints: the projection state each one reads or
 * writes, as keys with a mode. Footprints over-approximate: when in doubt an op says `global`
 * (conflicts with everything, so a late one always replays). Delivery is not always causal across
 * devices (a void written on the PC can reach the phone before the phone has the PC's copy of the
 * sale it voids), so "needs the row to exist" is part of a footprint too.
 *
 * Every footprint below is exercised by the randomised multi-device convergence test
 * (sync-convergence.test.ts) and the targeted conflict tests (sync-conflicts.test.ts), which compare
 * the incremental result with a full rebuild.
 */
import type { Op } from './ops.js';

/**
 * The op envelope version this build writes and understands. A synced op with a higher version
 * comes from a newer app: it is not applied (the device is asked to update), never guessed at.
 */
export const OP_SCHEMA_VERSION = 1;

export interface OrderKey {
  hlc: string;
  id: string;
}

/** (hlc, id) ascending: the order `rebuildProjections` replays in. */
export function compareOpOrder(a: OrderKey, b: OrderKey): number {
  if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/**
 * How an op touches one piece of projection state:
 *  - `create`: inserts the row if it is missing (insert-or-ignore + last-writer-wins fields);
 *  - `need`:   updates a row another op creates (a no-op when the row is not there yet);
 *  - `add`:    a contribution that commutes with other contributions (a stock movement into a sum,
 *              a write to a last-writer-wins register);
 *  - `rw`:     reads the state and writes from what it read (first-wins, settle-against-what-is-open).
 */
export type AccessMode = 'create' | 'need' | 'add' | 'rw';

export type Footprint = ReadonlyArray<readonly [key: string, mode: AccessMode]>;

function commutingModes(a: AccessMode, b: AccessMode): boolean {
  if (a === 'rw' || b === 'rw') return false;
  // A row created by one op and needed by the other: the update is lost if it comes first.
  if ((a === 'create' && b === 'need') || (a === 'need' && b === 'create')) return false;
  return true;
}

/** True when applying `a` then `b` gives the same projections as `b` then `a`. */
export function footprintsCommute(a: Footprint | 'global', b: Footprint | 'global'): boolean {
  if (a === 'global' || b === 'global') return false;
  if (a.length === 0 || b.length === 0) return true;
  const modes = new Map<string, AccessMode[]>();
  for (const [k, m] of a) {
    const list = modes.get(k);
    if (list) list.push(m);
    else modes.set(k, [m]);
  }
  for (const [k, mb] of b) {
    for (const ma of modes.get(k) ?? []) if (!commutingModes(ma, mb)) return false;
  }
  return true;
}

interface PayloadLine {
  productId: string;
  batchId?: string | null;
  unitLevel?: string;
  qtyBaseReceived?: number;
  newSellPriceUgx?: number | null;
}

type Entry = readonly [string, AccessMode];

/**
 * What projection state an op reads and writes (see `AccessMode`). Keys:
 *  - `product:P`, `batch:B`, `sale:S`, `shift:H`, `generic:G`, ...: a row (create / need);
 *  - `lifecycle:P`: the product's active/discontinued/removed register;
 *  - `status:B`: a batch's status register;
 *  - `unalloc:P`: the product's open no-stock sales (Q06), settled by deliveries in order;
 *  - `inflow:B`: positive movements into a batch, which a GRN merge averages its cost over;
 *  - `unit:P:L`: a pack unit's row (its sell price is also set by a GRN price suggestion);
 *  - `barcodes:P`, `code:C`: barcodes of a product, and who holds a code (codes are unique);
 *  - `reversal:S`: the first void or refund of a sale wins.
 * Anything not listed is `global`: a late one always makes the ingest replay.
 */
export function opFootprint(op: Pick<Op, 'type' | 'payload'>): Footprint | 'global' {
  const p = op.payload as Record<string, unknown>;
  const s = (k: string) => String(p[k]);
  const fields = (p.fields ?? {}) as Record<string, unknown>;
  const lines = (p.lines ?? []) as PayloadLine[];
  switch (op.type) {
    case 'generic.upserted':
      return [[`generic:${s('genericId')}`, 'create']];
    case 'supplier.upserted':
      return [[`supplier:${s('supplierId')}`, 'create']];
    case 'customer.upserted':
      return [[`customer:${s('customerId')}`, 'create']];
    case 'setting.changed':
      return [[`setting:${s('key')}`, 'add']];
    case 'location.upserted': {
      const out: Entry[] = [[`location:${s('locationId')}`, 'create']];
      // Location codes are unique per branch: who holds a code is first-wins.
      if (fields.code !== undefined) out.push([`loccode:${String(fields.code)}`, 'rw']);
      return out;
    }
    case 'product.upserted': {
      const out: Entry[] = [[`product:${s('productId')}`, 'create']];
      if (fields.active !== undefined) out.push([`lifecycle:${s('productId')}`, 'add']);
      return out;
    }
    case 'product.discontinued':
    case 'product.reactivated':
      return [
        [`product:${s('productId')}`, 'need'],
        [`lifecycle:${s('productId')}`, 'add'],
      ];
    case 'product.removed':
      // Sticky, and frees the product's barcodes: order matters against everything on the product.
      return [
        [`product:${s('productId')}`, 'need'],
        [`lifecycle:${s('productId')}`, 'rw'],
        [`barcodes:${s('productId')}`, 'rw'],
      ];
    case 'product_unit.upserted': {
      const out: Entry[] = [[`unit:${s('productId')}:${s('level')}`, 'add']];
      if (p.barcode) out.push([`barcodes:${s('productId')}`, 'add']);
      return out;
    }
    case 'product_barcode.upserted':
      return [
        [`barcodes:${s('productId')}`, 'add'],
        [`code:${s('code')}`, 'rw'],
      ];
    case 'batch.status_changed':
      return [
        [`batch:${s('batchId')}`, 'need'],
        [`status:${s('batchId')}`, 'add'],
      ];
    case 'stock.moved':
      return Number(p.qtyBase) > 0 ? [[`inflow:${s('batchId')}`, 'add']] : [];
    case 'batch.received':
      return [
        [`batch:${s('batchId')}`, 'create'],
        [`status:${s('batchId')}`, 'add'],
        [`inflow:${s('batchId')}`, 'add'],
        [`unalloc:${s('productId')}`, 'rw'],
      ];
    case 'grn.posted': {
      const out: Entry[] = [[`grn:${s('grnId')}`, 'create']];
      for (const l of lines) {
        if ((l.qtyBaseReceived ?? 0) > 0 && l.batchId) {
          out.push(
            [`batch:${l.batchId}`, 'create'],
            [`status:${l.batchId}`, 'add'],
            // A delivery into an existing batch averages its cost over what flowed in before.
            [`inflow:${l.batchId}`, 'rw'],
            [`unalloc:${l.productId}`, 'rw'],
          );
        }
        if (l.newSellPriceUgx !== undefined && l.newSellPriceUgx !== null) {
          out.push([`unit:${l.productId}:${String(l.unitLevel)}`, 'rw']);
        }
      }
      return out;
    }
    case 'sale.completed': {
      const out: Entry[] = [[`sale:${s('saleId')}`, 'create']];
      // A sale from a named batch is a negative movement, which nothing reads order-sensitively.
      for (const l of lines) if (!l.batchId) out.push([`unalloc:${l.productId}`, 'add']);
      return out;
    }
    case 'sale.voided':
    case 'sale.refunded': {
      const out: Entry[] = [
        [`sale:${s('originalSaleId')}`, 'need'],
        [`reversal:${s('originalSaleId')}`, 'rw'],
      ];
      for (const l of lines) {
        if (l.batchId) out.push([`inflow:${l.batchId}`, 'add']);
        else out.push([`unalloc:${l.productId}`, 'rw']);
      }
      return out;
    }
    case 'shift.opened':
      return [[`shift:${s('shiftId')}`, 'create']];
    case 'shift.closed':
      return [[`shift:${s('shiftId')}`, 'need']];
    default:
      return 'global';
  }
}

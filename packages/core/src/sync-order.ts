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

/** An op from a newer app (unknown type or envelope version): never applied with today's rules. */
export class OpFromNewerAppError extends Error {
  constructor(
    readonly opId: string,
    readonly deviceId: string,
    readonly opType: string,
  ) {
    super(`Op ${opId} (${opType}) from device ${deviceId} needs a newer version of the app`);
    this.name = 'OpFromNewerAppError';
  }
}

/** An op dated further ahead of this device's clock than sync accepts (a wrong clock somewhere). */
export class OpFromFutureError extends Error {
  constructor(
    readonly opId: string,
    readonly deviceId: string,
    readonly aheadMs: number,
  ) {
    super(
      `Op ${opId} from device ${deviceId} is dated ${String(Math.round(aheadMs / 60_000))} min ahead of this device's clock`,
    );
    this.name = 'OpFromFutureError';
  }
}

/**
 * A `patient.upserted` op arrived already scrubbed (an erasure on request, ADR-024 section 6) and
 * no `patient.erased` op vouching for it is here, and the caller did not allow it to wait for one.
 */
/** `sync_local` key prefix of a scrubbed patient op stored before its erase arrived. */
export const SCRUB_PENDING_PREFIX = 'scrub_pending:';

export class UnvouchedScrubError extends Error {
  constructor(
    readonly opId: string,
    readonly deviceId: string,
  ) {
    super(`Scrubbed patient op ${opId} from device ${deviceId} has no erase vouching for it`);
    this.name = 'UnvouchedScrubError';
  }
}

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
 *  - `barcodes:P`: barcodes of a product; `barcode-codes`, `loccodes`: who holds which unique
 *    code. One coarse key per uniqueness domain, because an op can free a code its payload does not
 *    name (a re-pointed barcode, a renamed shelf, a removed product);
 *  - `reversal:S`: the first void or refund of a sale wins;
 *  - `class:P`: a product's medicine class, which a class change from another device is checked
 *    against (ADR-033);
 *  - `classes`: the classes of all products, which a barcode move from another device is checked
 *    against (ADR-033). Product ops give them ('create') and barcode ops read them ('need'), so
 *    the two are ordered against each other while product ops commute with product ops and
 *    barcode ops with barcode ops on this key.
 *  - `salenumber:N`: the first sale in ledger order keeps receipt or invoice number N.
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
    // Patients (ADR-024). Ops on one patient are ordered against each other: the row is created by
    // the first upsert (its defaults), an erase wipes it and blocks later data, a withdrawal of
    // consent clears health fields. Contacts only add a row and raise a max; a view is audit only.
    case 'patient.upserted':
    case 'patient.consent_recorded':
    case 'patient.erased':
      return [[`patient:${s('patientId')}`, 'rw']];
    case 'patient.contacted':
      return [[`patient:${s('patientId')}`, 'add']];
    case 'patient.accessed':
    case 'guided_sale.recorded':
    case 'voice_sale.recorded':
    case 'receipt.reprinted':
    case 'sync.device_code_shown':
    case 'sync.device_removed':
      return [];
    // Prescriptions (ADR-024 part B). Recording creates the prescription row (and its items); it needs
    // the patient not to be erased yet, so it is ordered against an erase of that patient. A match
    // sets a product on a line (last one wins, so ordered against another match) and needs both rows.
    // A supply only adds one to a count, so supplies commute; they need the prescription to exist.
    case 'prescription.recorded':
      return [
        [`rx:${s('prescriptionId')}`, 'create'],
        ...(p.patientId ? ([[`patient:${s('patientId')}`, 'need']] as Entry[]) : []),
      ];
    case 'prescription.items_matched': {
      const matches = (p.matches ?? []) as Array<{ productId: string }>;
      return [
        [`rx:${s('prescriptionId')}`, 'need'],
        [`rxitems:${s('prescriptionId')}`, 'rw'],
        ...matches.map((m): Entry => [`product:${m.productId}`, 'need']),
      ];
    }
    case 'prescription.dispensed':
      return [[`rx:${s('prescriptionId')}`, 'need']];
    case 'setting.changed':
      return [[`setting:${s('key')}`, 'add']];
    case 'location.upserted': {
      const out: Entry[] = [[`location:${s('locationId')}`, 'create']];
      // Shelf codes are unique per branch and first-wins. Renaming a shelf (or moving it to another
      // branch) also FREES its old code, which is not in the payload: so any op touching a code
      // takes the one coarse key for all shelf codes (these ops are rare).
      if (fields.code !== undefined || fields.branchId !== undefined) out.push(['loccodes', 'rw']);
      return out;
    }
    case 'product.upserted': {
      const out: Entry[] = [[`product:${s('productId')}`, 'create']];
      if (fields.active !== undefined) out.push([`lifecycle:${s('productId')}`, 'add']);
      // Who may change a set class is checked again on every device (ADR-033): an op that sets a
      // class reads the product's class ('rw'); any product op may create it with one ('add').
      out.push([`class:${s('productId')}`, fields.regClass !== undefined ? 'rw' : 'add']);
      // Barcode moves read the classes too (see `classes` above).
      out.push(['classes', 'create']);
      return out;
    }
    case 'product.discontinued':
    case 'product.reactivated':
      return [
        [`product:${s('productId')}`, 'need'],
        [`lifecycle:${s('productId')}`, 'add'],
      ];
    case 'product.removed':
      // Sticky, and frees the product's barcodes (codes another product may then claim).
      return [
        [`product:${s('productId')}`, 'need'],
        [`lifecycle:${s('productId')}`, 'rw'],
        [`barcodes:${s('productId')}`, 'rw'],
        ['barcode-codes', 'rw'],
      ];
    case 'product_unit.upserted': {
      // 'rw': the check of who may change a price (ADR-033) reads the pack's current price.
      const out: Entry[] = [[`unit:${s('productId')}:${s('level')}`, 'rw']];
      if (p.barcode) out.push([`barcodes:${s('productId')}`, 'add']);
      return out;
    }
    case 'product_barcode.upserted':
      // Codes are unique across the catalogue and first-wins. Re-pointing a barcode row frees its
      // old code, which is not in the payload: one coarse key for all codes (rare ops).
      // Moving a barcode to a product of another class is checked again too (ADR-033): it reads
      // the classes (see `classes` above).
      return [
        [`barcodes:${s('productId')}`, 'add'],
        ['barcode-codes', 'rw'],
        ['classes', 'need'],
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
      // The first sale in ledger order keeps a receipt number (see `saleNumberTaken`).
      const out: Entry[] = [
        [`sale:${s('saleId')}`, 'create'],
        [`salenumber:${s('number')}`, 'rw'],
      ];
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
    case 'wholesale.invoice_issued': {
      // The sale, the document, ledger rows and signed orders are all rows keyed by this op's
      // own ids; stock as for a retail sale.
      const out: Entry[] = [
        [`sale:${s('saleId')}`, 'create'],
        [`salenumber:${s('number')}`, 'rw'],
        [`doc:${s('documentId')}`, 'create'],
      ];
      for (const l of lines) if (!l.batchId) out.push([`unalloc:${l.productId}`, 'add']);
      return out;
    }
    case 'wholesale.payment_received': {
      // Adds to each document's paid total; the status is recomputed from the totals.
      const out: Entry[] = [];
      for (const a of (p.allocations ?? []) as { documentId: string }[]) {
        out.push([`doc:${a.documentId}`, 'need'], [`docpaid:${a.documentId}`, 'add']);
      }
      return out;
    }
    case 'price_list.upserted':
      return [[`price_list:${s('priceListId')}`, 'create']];
    case 'price_list_item.set':
      return [
        [`pli:${s('priceListId')}:${s('productId')}:${s('unitLevel')}:${s('minQty')}`, 'add'],
      ];
    case 'alert_rule.set':
    case 'alert_rule.removed':
      return [[`alertrule:${s('kind')}:${s('scopeType')}:${String(p.scopeId ?? '')}`, 'add']];
    case 'alert.raised':
      // Raises of one alert commute (highest tier, then earliest HLC); a "downgraded" refresh
      // rewrites the details of whatever is open, so it does not.
      return [[`alert:${s('dedupeKey')}`, p.change === 'downgraded' ? 'rw' : 'add']];
    case 'alert.resolved':
    case 'alert.dismissed':
      // Status moves (resolve, dismiss, re-raise) depend on what is open when they apply.
      return [[`alert:${s('dedupeKey')}`, 'rw']];
    case 'alert.read': {
      // The first read time is kept per alert and person.
      const ids = (p.alertIds ?? []) as string[];
      return ids.map((id): Entry => [`read:${id}:${s('userId')}`, 'rw']);
    }
    case 'notification_pref.set':
      return [[`notifpref:${s('userId')}:${s('alertType')}`, 'add']];
    case 'outbox.queued':
      // One message per dedupe key: the first one queued wins.
      return [
        [`outbox:${s('outboxId')}`, 'create'],
        [`outbox-dedupe:${s('dedupeKey')}`, 'rw'],
      ];
    case 'outbox.status_changed':
      return [
        [`outbox:${s('outboxId')}`, 'need'],
        [`outboxstatus:${s('outboxId')}`, 'add'],
      ];
    case 'expiry.acknowledged':
      // The highest tier wins, then the latest time, then the op id: a maximum, so any order.
      return [[`expack:${s('batchId')}`, 'add']];
    case 'backup.completed':
      // The latest backup per destination (ties broken by backup id): a maximum.
      return [[`backup:${s('destination')}`, 'add']];
    case 'ledger.started_over':
    case 'eula.accepted':
      return [];
    case 'duty.started':
      return [[`duty:${s('dutyId')}`, 'create']];
    case 'duty.ended':
      return [
        [`duty:${s('dutyId')}`, 'need'],
        [`dutyend:${s('dutyId')}`, 'rw'],
      ];
    case 'shift.opened':
      return [[`shift:${s('shiftId')}`, 'create']];
    case 'shift.closed':
      return [[`shift:${s('shiftId')}`, 'need']];
    default:
      return 'global';
  }
}

import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import { autoBatchNo, isAutoBatchNo, nextAutoBatchSeq } from './auto-batch.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import { divRoundHalfUpUgx, ugx } from './money.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { guardExpiryForKind } from './product-kind.js';
import { loadSettings, type AppSettings } from './settings.js';
import { generateUlid } from './ulid.js';

/**
 * Opening stock count (P1, docs/adr/017-opening-stock-count.md).
 *
 * A pharmacy with no stock records counts its shelves once, section by section, while it keeps
 * selling. Every counted line is a ledger op (`opening_stock.counted`): a new batch plus an opening
 * movement, so stock stays derived from movements only. Nothing here writes a quantity.
 */

type Trx = Transaction<LedgerDatabase>;
type Db = Kysely<LedgerDatabase> | Trx;

/** A rule of the count that the screen is not trusted to keep. */
export class OpeningCountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpeningCountError';
  }
}

function isRealIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Checks one counted line against the catalogue and the section (command bus). */
export async function guardOpeningStockCounted(
  trx: Trx,
  p: LedgerOpPayloadMap['opening_stock.counted'],
  settings: AppSettings,
  nowMs: number = Date.now(),
): Promise<void> {
  // `countedAt` decides which no-stock sales the count absorbs (those made before it), so a time in
  // the future would swallow sales that are still owed. A few minutes of clock slack is allowed.
  if (Date.parse(p.countedAt) > nowMs + 5 * 60_000) {
    throw new OpeningCountError('The counting time is in the future: check the PC clock');
  }
  if (!isRealIsoDate(p.expiryDate)) {
    throw new OpeningCountError(`"${p.expiryDate}" is not a real expiry date`);
  }
  const product = await trx
    .selectFrom('products')
    .select(['id', 'active'])
    .where('id', '=', p.productId)
    .executeTakeFirst();
  if (!product) throw new OpeningCountError(`Unknown product ${p.productId}`);
  if (product.active !== 1) throw new OpeningCountError('That product is switched off');
  await guardExpiryForKind(trx, p.productId, p.expiryDate, 'Opening count');
  const unit = await trx
    .selectFrom('product_units')
    .select(['base_qty'])
    .where('product_id', '=', p.productId)
    .where('level', '=', p.unitLevel)
    .executeTakeFirst();
  if (!unit) {
    throw new OpeningCountError(`The product has no "${p.unitLevel}" unit to count in`);
  }
  if (unit.base_qty * p.unitQty !== p.qtyBase) {
    throw new OpeningCountError(
      `${String(p.unitQty)} × ${String(unit.base_qty)} is not ${String(p.qtyBase)} base units`,
    );
  }
  const dup = await trx
    .selectFrom('opening_count_entries')
    .select('id')
    .where((eb) => eb.or([eb('id', '=', p.entryId), eb('batch_id', '=', p.batchId)]))
    .executeTakeFirst();
  if (dup) throw new OpeningCountError('This line was already recorded');
  const section = await trx
    .selectFrom('opening_count_sections')
    .select('finished_at')
    .where('id', '=', p.sectionId)
    .executeTakeFirst();
  if (section?.finished_at) {
    throw new OpeningCountError('That section is finished: start a new section, or adjust stock');
  }
  if (p.batchAuto) {
    if (!settings.receiving.autoBatchId) {
      throw new OpeningCountError(
        'Automatic batch ids are switched off (Settings, Receiving): enter the batch number',
      );
    }
    if (!isAutoBatchNo(p.batchNo)) {
      throw new OpeningCountError('An automatic batch id must look like NB-<code>-<yyyymmdd>-<n>');
    }
  }
}

/** A line can be taken back only while nothing from its batch has been sold since. */
export async function guardOpeningStockVoided(
  trx: Trx,
  p: LedgerOpPayloadMap['opening_stock.voided'],
): Promise<void> {
  const entry = await trx
    .selectFrom('opening_count_entries')
    .selectAll()
    .where('id', '=', p.entryId)
    .executeTakeFirst();
  if (!entry) throw new OpeningCountError(`Unknown opening stock line ${p.entryId}`);
  if (entry.status === 'voided') throw new OpeningCountError('That line was already taken back');
  const section = await trx
    .selectFrom('opening_count_sections')
    .select('finished_at')
    .where('id', '=', entry.section_id)
    .executeTakeFirst();
  if (section?.finished_at) {
    throw new OpeningCountError('That section is finished: correct it with a stock adjustment');
  }
  const level = await trx
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', entry.batch_id)
    .executeTakeFirst();
  const onHand = level?.qty_base ?? 0;
  if (onHand < entry.qty_base) {
    throw new OpeningCountError(
      `${String(entry.qty_base - onHand)} unit(s) from this batch were sold after it was counted, ` +
        'so it cannot be taken back. Correct the quantity with a stock adjustment.',
    );
  }
}

export async function guardOpeningSectionFinished(
  trx: Trx,
  p: LedgerOpPayloadMap['opening_section.finished'],
): Promise<void> {
  const section = await trx
    .selectFrom('opening_count_sections')
    .select('finished_at')
    .where('id', '=', p.sectionId)
    .executeTakeFirst();
  if (!section) throw new OpeningCountError('That section has no counted lines');
  if (section.finished_at) throw new OpeningCountError('That section is already finished');
  const active = await trx
    .selectFrom('opening_count_entries')
    .select('id')
    .where('section_id', '=', p.sectionId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!active) throw new OpeningCountError('Nothing is counted in that section yet');
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export interface OpeningCountInput {
  sectionId: string;
  sectionLabel?: string | null;
  productId: string;
  /** The unit the quantity was counted in ("box", "strip", a base unit ...). */
  unitLevel: string;
  unitQty: number;
  /** `YYYY-MM-DD`. Required: FEFO and the expiry blocks depend on it. */
  expiryDate: string;
  /** The pack's batch number; empty means "none", which gets an automatic id if the owner allows. */
  batchNo?: string | null;
  /** Cost of ONE `unitLevel` in UGX; optional (0 = unknown). */
  costPerUnitUgx?: number | null;
  gtin?: string | null;
  /** When the quantity was seen on the shelf (default: now). */
  countedAtIso?: string;
  /** Phone import (P1d): who counted, and which file it came from. */
  counterName?: string | null;
  importFileHash?: string | null;
  /** Phone import (P1d): ids made from the phone's line id, so importing a line twice is the same line. */
  ids?: { entryId: string; batchId: string; movementId: string };
}

export interface OpeningCountResult {
  entryId: string;
  batchId: string;
  batchNo: string;
  batchAuto: boolean;
}

type CountedPayload = LedgerOpPayloadMap['opening_stock.counted'];

/** Works out the op for one counted line (unit, ids, automatic batch id). Writes nothing. */
async function buildCountedPayload(
  db: Kysely<LedgerDatabase>,
  input: OpeningCountInput,
  ctx: CommandContext,
): Promise<{ payload: CountedPayload; result: OpeningCountResult }> {
  const unit = await db
    .selectFrom('product_units')
    .select('base_qty')
    .where('product_id', '=', input.productId)
    .where('level', '=', input.unitLevel)
    .executeTakeFirst();
  if (!unit)
    throw new OpeningCountError(`The product has no "${input.unitLevel}" unit to count in`);
  if (!Number.isSafeInteger(input.unitQty) || input.unitQty <= 0) {
    throw new OpeningCountError('Quantity must be a whole number above zero');
  }
  if (!input.expiryDate) throw new OpeningCountError('Expiry date is required');
  const nowMs = ctx.nowMs ?? Date.now();
  const typed = (input.batchNo ?? '').trim();
  let batchNo = typed;
  let batchAuto = false;
  if (!typed) {
    const settings = await loadSettings(db);
    if (!settings.receiving.autoBatchId) {
      throw new OpeningCountError(
        'Enter the batch number from the pack, or ask the owner to allow automatic batch ids (Settings, Receiving)',
      );
    }
    const today = ctx.asOfDateIso ?? toKampalaIsoDate(nowMs);
    batchNo = autoBatchNo('OPEN', today, await nextAutoBatchSeq(db, 'OPEN', today));
    batchAuto = true;
  }
  const cost = input.costPerUnitUgx ?? 0;
  const costPerBase = cost > 0 ? (divRoundHalfUpUgx(ugx(cost), unit.base_qty) as number) : 0;
  const entryId = input.ids?.entryId ?? `oc-${generateUlid(nowMs)}`;
  const batchId = input.ids?.batchId ?? `batch-${generateUlid(nowMs)}`;
  return {
    payload: {
      entryId,
      sectionId: input.sectionId,
      sectionLabel: input.sectionLabel?.trim() || null,
      productId: input.productId,
      batchId,
      movementId: input.ids?.movementId ?? `mov-oc-${generateUlid(nowMs)}`,
      batchNo,
      batchAuto,
      expiryDate: input.expiryDate,
      costPerBaseUnit: costPerBase,
      qtyBase: unit.base_qty * input.unitQty,
      unitLevel: input.unitLevel,
      unitQty: input.unitQty,
      gtin: input.gtin ?? null,
      ...(input.counterName ? { counterName: input.counterName } : {}),
      ...(input.importFileHash ? { importFileHash: input.importFileHash } : {}),
      countedAt: input.countedAtIso ?? new Date(nowMs).toISOString(),
    },
    result: { entryId, batchId, batchNo, batchAuto },
  };
}

/** Records one counted line. Looks up the unit, makes the ids and (if needed) the automatic batch id. */
export async function recordOpeningCount(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  input: OpeningCountInput,
  ctx: CommandContext,
): Promise<OpeningCountResult> {
  const { payload, result } = await buildCountedPayload(db, input, ctx);
  await bus.dispatch({ type: 'opening_stock.counted', payload }, ctx);
  return result;
}

/** Takes one line back (guarded: nothing from its batch may have been sold since). */
export async function voidOpeningCount(
  bus: CommandBus,
  entryId: string,
  reason: string | null,
  ctx: CommandContext,
): Promise<void> {
  const nowMs = ctx.nowMs ?? Date.now();
  await bus.dispatch(
    {
      type: 'opening_stock.voided',
      payload: {
        entryId,
        movementId: `mov-ocv-${generateUlid(nowMs)}`,
        reason,
        voidedAt: new Date(nowMs).toISOString(),
      },
    },
    ctx,
  );
}

/**
 * Corrects a line: takes the old one back and records the new one in the same section. The new
 * line is built and checked against every rule FIRST (a dry run in a rolled-back transaction), so a
 * correction that would be refused (product switched off, automatic batch ids turned off, a bad
 * date) leaves the old line standing instead of voiding it and recording nothing.
 */
export async function replaceOpeningCount(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  entryId: string,
  input: OpeningCountInput,
  ctx: CommandContext,
): Promise<OpeningCountResult> {
  const nowMs = (ctx.nowMs ?? Date.now()) + 1;
  const next = await buildCountedPayload(db, input, { ...ctx, nowMs });
  const settings = await loadSettings(db);
  await db.transaction().execute(async (trx) => {
    await guardOpeningStockCounted(trx, next.payload, settings, nowMs);
    // The line being replaced must still be there to take back (a finished section, or a batch
    // that has sold, is refused here too).
    await guardOpeningStockVoided(trx, {
      entryId,
      movementId: 'dry-run',
      voidedAt: new Date(nowMs).toISOString(),
    });
  });
  await voidOpeningCount(bus, entryId, 'Corrected', ctx);
  await bus.dispatch({ type: 'opening_stock.counted', payload: next.payload }, { ...ctx, nowMs });
  return next.result;
}

export async function finishOpeningSection(
  bus: CommandBus,
  sectionId: string,
  ctx: CommandContext,
): Promise<void> {
  const nowMs = ctx.nowMs ?? Date.now();
  await bus.dispatch(
    {
      type: 'opening_section.finished',
      payload: { sectionId, finishedAt: new Date(nowMs).toISOString() },
    },
    ctx,
  );
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

export interface OpeningSectionSummary {
  id: string;
  label: string | null;
  startedAt: string;
  finishedAt: string | null;
  lines: number;
  /** Distinct products. */
  products: number;
}

/** Sections, open ones first then newest, with the number of lines still standing. */
export async function listOpeningSections(db: Db): Promise<OpeningSectionSummary[]> {
  const sections = await db.selectFrom('opening_count_sections').selectAll().execute();
  const entries = await db
    .selectFrom('opening_count_entries')
    .select(['section_id', 'product_id'])
    .where('status', '=', 'active')
    .execute();
  const lines = new Map<string, number>();
  const products = new Map<string, Set<string>>();
  for (const e of entries) {
    lines.set(e.section_id, (lines.get(e.section_id) ?? 0) + 1);
    const set = products.get(e.section_id) ?? new Set<string>();
    set.add(e.product_id);
    products.set(e.section_id, set);
  }
  return sections
    .map((s) => ({
      id: s.id,
      label: s.label,
      startedAt: s.started_at,
      finishedAt: s.finished_at,
      lines: lines.get(s.id) ?? 0,
      products: products.get(s.id)?.size ?? 0,
    }))
    .sort((a, b) => {
      const open = Number(a.finishedAt !== null) - Number(b.finishedAt !== null);
      return open !== 0 ? open : b.startedAt.localeCompare(a.startedAt);
    });
}

export interface OpeningEntryRow {
  id: string;
  sectionId: string;
  productId: string;
  brandName: string;
  strength: string;
  unitLevel: string;
  unitQty: number;
  qtyBase: number;
  batchNo: string;
  batchAuto: boolean;
  expiryDate: string;
  costPerBaseUnitUgx: number;
  countedAt: string;
  status: 'active' | 'voided';
  /** Units sold before the count that it already excludes. */
  absorbedBase: number;
  /** Units sold after the count started that were charged to this line's batch. */
  reconciledBase: number;
}

export async function listOpeningEntries(
  db: Db,
  sectionId: string,
  includeVoided = false,
): Promise<OpeningEntryRow[]> {
  let q = db
    .selectFrom('opening_count_entries as e')
    .innerJoin('products as p', 'p.id', 'e.product_id')
    .select([
      'e.id',
      'e.section_id',
      'e.product_id',
      'p.brand_name',
      'p.strength_value',
      'p.strength_unit',
      'e.unit_level',
      'e.unit_qty',
      'e.qty_base',
      'e.batch_no',
      'e.batch_auto',
      'e.expiry_date',
      'e.cost_per_base_unit',
      'e.counted_at',
      'e.status',
      'e.absorbed_base',
      'e.reconciled_base',
    ])
    .where('e.section_id', '=', sectionId);
  if (!includeVoided) q = q.where('e.status', '=', 'active');
  const rows = await q.orderBy('e.counted_at', 'desc').orderBy('e.id', 'desc').execute();
  return rows.map((r) => ({
    id: r.id,
    sectionId: r.section_id,
    productId: r.product_id,
    brandName: r.brand_name,
    strength: r.strength_value ? `${r.strength_value} ${r.strength_unit ?? ''}`.trim() : '',
    unitLevel: r.unit_level,
    unitQty: r.unit_qty,
    qtyBase: r.qty_base,
    batchNo: r.batch_no,
    batchAuto: r.batch_auto === 1,
    expiryDate: r.expiry_date,
    costPerBaseUnitUgx: r.cost_per_base_unit,
    countedAt: r.counted_at,
    status: r.status === 'voided' ? 'voided' : 'active',
    absorbedBase: r.absorbed_base,
    reconciledBase: r.reconciled_base,
  }));
}

export interface ProductCountState {
  /** What the system already holds for the product, in base units (all batches). */
  onHandBase: number;
  /** Lines of THIS count that are still standing for the product, newest first. */
  counted: Array<{
    entryId: string;
    sectionLabel: string | null;
    unitQty: number;
    unitLevel: string;
  }>;
}

/** What the screen shows before a line is added, to warn about counting a product twice. */
export async function productCountState(db: Db, productId: string): Promise<ProductCountState> {
  const stock = await db
    .selectFrom('stock_levels')
    .select((eb) => eb.fn.sum<number>('qty_base').as('qty'))
    .where('product_id', '=', productId)
    .executeTakeFirst();
  const counted = await db
    .selectFrom('opening_count_entries as e')
    .innerJoin('opening_count_sections as s', 's.id', 'e.section_id')
    .select(['e.id', 's.label', 'e.unit_qty', 'e.unit_level'])
    .where('e.product_id', '=', productId)
    .where('e.status', '=', 'active')
    .orderBy('e.counted_at', 'desc')
    .execute();
  return {
    onHandBase: Number(stock?.qty ?? 0),
    counted: counted.map((c) => ({
      entryId: c.id,
      sectionLabel: c.label,
      unitQty: c.unit_qty,
      unitLevel: c.unit_level,
    })),
  };
}

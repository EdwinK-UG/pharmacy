import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { autoBatchNo, nextAutoBatchSeq } from './auto-batch.js';
import { SEED_GENERICS, type RegulatoryClass } from './catalogue-seeds.js';
import type { CommandBus, CommandContext, LedgerCommand } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import { sha256Hex } from './hash-chain.js';
import { LicenceBlockedError } from './licence-gate.js';
import type { BarcodeSymbologySchema } from './ops.js';
import { NO_EXPIRY_DATE, type ProductKind } from './product-kind.js';
import type { z } from 'zod';

/**
 * "Move in from another system" — safe, resumable, idempotent ledger writer (PR 2).
 *
 * Rules:
 * - Uses ONLY existing op types (`generic.upserted`, `product.upserted`, `product_unit.upserted`,
 *   `product_barcode.upserted`, `price_list.upserted`, `price_list_item.set`, `supplier.upserted`,
 *   `location.upserted`, `opening_stock.counted`, `opening_section.finished`).
 * - Never changes `OP_SCHEMA_VERSION` (stays 1).
 * - Every write goes through `CommandBus` (`dispatchBatch` / `dispatch`) with all normal guards.
 * - Money is whole UGX integers; quantities are whole base units; no floats reach an op payload.
 * - Re-running a fully imported file writes ZERO ops.
 * - Interruption mid-import (power cut / abort) resumes cleanly and produces the exact same
 *   projection state as an uninterrupted run.
 */

type BarcodeSymbology = z.infer<typeof BarcodeSymbologySchema>;
type Db = Kysely<LedgerDatabase>;

const SEED_GENERIC_BY_ID = new Map(SEED_GENERICS.map((g) => [g.id, g]));

export const DEFAULT_MOVE_IN_CHUNK_SIZE = 200;
export const DEFAULT_MOVE_IN_SECTION_LABEL = 'Moved in from old system';
export const DEFAULT_WHOLESALE_PRICE_LIST_NAME = 'Wholesale (from old system)';

// ---------------------------------------------------------------------------------------------
// Input & decision types (structurally compatible with CleanedMoveIn from @dawa/ingest)
// ---------------------------------------------------------------------------------------------

export interface MoveInProductInput {
  productId: string;
  brandName: string;
  genericName?: string | null;
  matchedGenericId?: string | null;
  newGenericId?: string | null;
  strength?: string | null;
  kind: ProductKind;
  dosageForm?: string | null;
  /** Optional regulatory class; defaults to matched seed generic's class or `'Unclassified'`. */
  regClass?: RegulatoryClass | null;
  sellingUnit: string;
  /** Whole UGX integer (> 0). */
  sellPriceUgx: number;
  /** Whole UGX integer (> 0), or null. */
  wholesalePriceUgx?: number | null;
  barcode?: string | null;
  shelf?: string | null;
  alreadyInDawaTill?: boolean;
  existingProductId?: string | null;
  /** Existing DawaTill products are NOT changed unless the owner explicitly opts in. */
  updatePriceFromFile?: boolean;
}

export interface MoveInLotInput {
  lotKey: string;
  productId: string;
  batchNo?: string | null;
  /** `YYYY-MM-DD`, or null/empty for non-medicines (`NO_EXPIRY_DATE` = `9999-12-31`). */
  expiryDate?: string | null;
  /** Whole integer quantity (> 0) in selling/base units. */
  quantity: number;
  /** Whole UGX integer (>= 0; 0 = unknown cost). */
  costPerBaseUnitUgx: number;
  shelf?: string | null;
  gtin?: string | null;
  /** Default false: if the product already has stock in DawaTill, its lots are skipped. */
  overrideAlreadyHasStock?: boolean;
}

export interface MoveInSupplierInput {
  supplierId: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  contactPerson?: string | null;
  tin?: string | null;
  alreadyInDawaTill?: boolean;
}

export interface MoveInPlanInput {
  /** 64-char hex SHA-256 of the source file (never the raw file itself). */
  fileSha256: string;
  /** ISO-8601 UTC timestamp of when the file was exported from the old system. */
  asOf: string;
  products: readonly MoveInProductInput[];
  lots: readonly MoveInLotInput[];
  suppliers: readonly MoveInSupplierInput[];
}

export interface MoveInDecisions {
  branchId: string;
  /** Existing wholesale price list ID to add prices to, or null/undefined to create a new one. */
  wholesalePriceListId?: string | null;
  wholesalePriceListName?: string;
  sectionLabel?: string;
  /** Override `Date.now()` for deterministic tests (used for `autoBatchNo` date & `countedAt` clamping). */
  nowMs?: number;
}

export type MoveInStepKind =
  | 'generic'
  | 'product'
  | 'unit'
  | 'barcode'
  | 'price_list'
  | 'price_list_item'
  | 'supplier'
  | 'location'
  | 'opening_stock'
  | 'finish_section';

export interface PlannedMoveInCommand {
  step: MoveInStepKind;
  command: LedgerCommand;
  /** Row identifier (`productId`, `lotKey`, `supplierId`, etc.) for attributing guard refusals. */
  refKey: string;
  /** Plain label shown if a guard refuses this command. */
  label: string;
}

export interface MoveInSkippedItem {
  step: MoveInStepKind;
  refKey: string;
  label: string;
  reason: string;
}

export interface MoveInPlanCounts {
  generics: number;
  products: number;
  units: number;
  barcodes: number;
  priceLists: number;
  priceListItems: number;
  suppliers: number;
  locations: number;
  openingCounts: number;
  totalCommands: number;
}

export interface MoveInPlan {
  fileSha256: string;
  sectionId: string;
  alreadyImported: boolean;
  finishedAt: string | null;
  /** Ordered commands excluding `opening_section.finished`. */
  commands: PlannedMoveInCommand[];
  /** Present when at least one lot is planned or already recorded in this section. */
  finishCommand: PlannedMoveInCommand | null;
  skipped: MoveInSkippedItem[];
  counts: MoveInPlanCounts;
}

export interface MoveInProgress {
  completed: number;
  total: number;
  writtenOps: number;
  failedCount: number;
  currentStep: MoveInStepKind;
}

export interface MoveInFailure {
  step: MoveInStepKind;
  refKey: string;
  label: string;
  opType: string;
  message: string;
}

export interface MoveInRunOptions {
  chunkSize?: number;
  onProgress?: (progress: MoveInProgress) => void;
  signal?: AbortSignal;
}

export interface MoveInRunResult {
  sectionId: string;
  alreadyImported: boolean;
  finishedAt: string | null;
  finished: boolean;
  aborted: boolean;
  writtenOps: number;
  failed: MoveInFailure[];
  counts: MoveInPlanCounts;
}

export interface MoveInImportStatus {
  sectionId: string;
  imported: boolean;
  finishedAt: string | null;
  recordedEntryCount: number;
}

export interface MoveInExistingCatalogue {
  products: Array<{
    id: string;
    brandName: string;
    strength: string | null;
    sellPriceUgx: number | null;
    barcodes: string[];
    stockOnHandBase: number;
  }>;
  generics: Array<{
    id: string;
    innName: string;
    synonyms: string[];
  }>;
  suppliers: Array<{
    id: string;
    name: string;
  }>;
}

// ---------------------------------------------------------------------------------------------
// Deterministic IDs & small helpers
// ---------------------------------------------------------------------------------------------

export function moveInSectionIdFromHash(fileSha256: string): string {
  return `sec_mv_${fileSha256.slice(0, 20)}`;
}

async function moveInPriceListId(name: string): Promise<string> {
  const hash = await sha256Hex(`pricelist|wholesale|${name}`);
  return `pl_mv_${hash.slice(0, 20)}`;
}

async function moveInLocationId(normalizedShelf: string): Promise<string> {
  const hash = await sha256Hex(`location|${normalizedShelf}`);
  return `loc_mv_${hash.slice(0, 20)}`;
}

async function moveInBarcodeId(productId: string, code: string): Promise<string> {
  const hash = await sha256Hex(`barcode|${productId}|${code}`);
  return `bc_mv_${hash.slice(0, 20)}`;
}

async function moveInLotIds(
  fileSha256: string,
  productId: string,
  batchKey: string,
  expiryDate: string,
  disambiguator: number,
): Promise<{ entryId: string; batchId: string; movementId: string }> {
  const hash = await sha256Hex(
    `lot|${fileSha256}|${productId}|${batchKey}|${expiryDate}|${String(disambiguator)}`,
  );
  const tail = hash.slice(0, 20);
  return {
    entryId: `oc_mv_${tail}`,
    batchId: `batch_mv_${tail}`,
    movementId: `mov_mv_${tail}`,
  };
}

function normKey(s: string | null | undefined): string {
  if (!s) return '';
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function toUnitLevel(sellingUnit: string): string {
  const clean = sellingUnit
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || 'each';
}

function inferBarcodeSymbology(code: string): BarcodeSymbology {
  const trimmed = code.trim();
  if (/^\d{13}$/.test(trimmed)) return 'EAN13';
  if (/^\d{8}$/.test(trimmed)) return 'EAN8';
  if (/^\d{12}$/.test(trimmed)) return 'UPCA';
  return 'CODE128';
}

function splitStrength(raw: string | null | undefined): {
  strengthValue: string | null;
  strengthUnit: string | null;
} {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { strengthValue: null, strengthUnit: null };
  const m = /^(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?)\s*([a-zA-Z%µμ/]+)$/.exec(trimmed);
  if (m?.[1] && m[2]) {
    return { strengthValue: m[1].replace(/\s+/g, ''), strengthUnit: m[2] };
  }
  return { strengthValue: trimmed, strengthUnit: null };
}

function formatSupplierAddress(
  address: string | null | undefined,
  contactPerson: string | null | undefined,
): string | null {
  const addr = (address ?? '').trim();
  const contact = (contactPerson ?? '').trim();
  if (contact && addr) return `Contact: ${contact}. ${addr}`;
  if (contact) return `Contact: ${contact}`;
  return addr || null;
}

function assertWholeInt(value: number, label: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${label} must be a whole integer >= ${String(min)} (got ${String(value)})`);
  }
}

// ---------------------------------------------------------------------------------------------
// Status & existing-catalogue queries
// ---------------------------------------------------------------------------------------------

/** Checks whether this file hash was already imported (finished opening section) or partially written. */
export async function getMoveInImportStatus(
  db: Db,
  fileSha256: string,
): Promise<MoveInImportStatus> {
  const sectionId = moveInSectionIdFromHash(fileSha256);
  const section = await db
    .selectFrom('opening_count_sections')
    .select(['id', 'finished_at'])
    .where('id', '=', sectionId)
    .executeTakeFirst();

  const entries = await db
    .selectFrom('opening_count_entries')
    .select('id')
    .where('section_id', '=', sectionId)
    .execute();

  return {
    sectionId,
    imported: section?.finished_at != null,
    finishedAt: section?.finished_at ?? null,
    recordedEntryCount: entries.length,
  };
}

/** Loads current DawaTill products, generics, and suppliers for matching during review. */
export async function loadMoveInExistingContext(db: Db): Promise<MoveInExistingCatalogue> {
  const [products, units, barcodes, stockRows, generics, suppliers] = await Promise.all([
    db
      .selectFrom('products')
      .select(['id', 'brand_name', 'strength_value', 'strength_unit'])
      .execute(),
    db.selectFrom('product_units').select(['product_id', 'base_qty', 'sell_price']).execute(),
    db.selectFrom('product_barcodes').select(['product_id', 'code']).execute(),
    db.selectFrom('stock_levels').select(['product_id', 'qty_base']).execute(),
    db.selectFrom('generics').select(['id', 'inn_name', 'synonyms']).execute(),
    db.selectFrom('suppliers').select(['id', 'name']).execute(),
  ]);

  const barcodesByProd = new Map<string, string[]>();
  for (const b of barcodes) {
    const list = barcodesByProd.get(b.product_id);
    if (list) list.push(b.code);
    else barcodesByProd.set(b.product_id, [b.code]);
  }

  const basePriceByProd = new Map<string, number>();
  for (const u of units) {
    if (u.base_qty === 1 && !basePriceByProd.has(u.product_id)) {
      basePriceByProd.set(u.product_id, u.sell_price);
    }
  }

  const stockByProd = new Map<string, number>();
  for (const s of stockRows) {
    stockByProd.set(s.product_id, (stockByProd.get(s.product_id) ?? 0) + s.qty_base);
  }

  return {
    products: products.map((p) => {
      const strength =
        p.strength_value && p.strength_unit
          ? `${p.strength_value}${p.strength_unit}`
          : (p.strength_value ?? null);
      return {
        id: p.id,
        brandName: p.brand_name,
        strength,
        sellPriceUgx: basePriceByProd.get(p.id) ?? null,
        barcodes: barcodesByProd.get(p.id) ?? [],
        stockOnHandBase: stockByProd.get(p.id) ?? 0,
      };
    }),
    generics: generics.map((g) => {
      let synonyms: string[] = [];
      try {
        const parsed = JSON.parse(g.synonyms) as unknown;
        if (Array.isArray(parsed))
          synonyms = parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        synonyms = [];
      }
      return { id: g.id, innName: g.inn_name, synonyms };
    }),
    suppliers: suppliers.map((s) => ({ id: s.id, name: s.name })),
  };
}

// ---------------------------------------------------------------------------------------------
// Planner: pure planning against current DB projections (writes nothing)
// ---------------------------------------------------------------------------------------------

export async function planMoveIn(
  input: MoveInPlanInput,
  decisions: MoveInDecisions,
  db: Db,
): Promise<MoveInPlan> {
  if (!/^[0-9a-f]{64}$/.test(input.fileSha256)) {
    throw new Error('Move-in requires a valid 64-character SHA-256 file hash.');
  }
  const parsedAsOfMs = Date.parse(input.asOf);
  if (Number.isNaN(parsedAsOfMs)) {
    throw new Error('Move-in requires a valid "as of" UTC timestamp.');
  }

  const nowMs = decisions.nowMs ?? Date.now();
  // Never let `countedAt` exceed `nowMs` (guardOpeningStockCounted rejects future times).
  const countedAtIso = new Date(Math.min(parsedAsOfMs, nowMs)).toISOString();
  const status = await getMoveInImportStatus(db, input.fileSha256);
  const sectionId = status.sectionId;

  const emptyCounts: MoveInPlanCounts = {
    generics: 0,
    products: 0,
    units: 0,
    barcodes: 0,
    priceLists: 0,
    priceListItems: 0,
    suppliers: 0,
    locations: 0,
    openingCounts: 0,
    totalCommands: 0,
  };

  if (status.imported) {
    return {
      fileSha256: input.fileSha256,
      sectionId,
      alreadyImported: true,
      finishedAt: status.finishedAt,
      commands: [],
      finishCommand: null,
      skipped: [],
      counts: emptyCounts,
    };
  }

  // Bulk-load current projection state so planning is fast even for 6,500+ products
  const [
    existingGenerics,
    existingProducts,
    existingUnits,
    existingBarcodes,
    existingPriceLists,
    existingPriceItems,
    existingSuppliers,
    existingLocations,
    existingEntries,
    nonSectionMovements,
  ] = await Promise.all([
    db.selectFrom('generics').select(['id', 'inn_name']).execute(),
    db.selectFrom('products').select(['id', 'kind']).execute(),
    db
      .selectFrom('product_units')
      .select(['product_id', 'level', 'base_qty', 'sell_price', 'name', 'splittable', 'barcode'])
      .execute(),
    db.selectFrom('product_barcodes').select(['code', 'product_id']).execute(),
    db.selectFrom('price_lists').select(['id', 'kind', 'name']).execute(),
    db
      .selectFrom('price_list_items')
      .select(['price_list_id', 'product_id', 'unit_level', 'min_qty', 'price'])
      .execute(),
    db.selectFrom('suppliers').select(['id', 'name']).execute(),
    db.selectFrom('locations').select(['id', 'code']).execute(),
    db.selectFrom('opening_count_entries').select(['id', 'section_id']).execute(),
    // Stock on hand per product from movements NOT created by THIS move-in section: distinguishes
    // pre-existing stock from stock written before an interruption of THIS exact import. Summed by
    // SQLite (R1-P10), not every movement row read into memory. `IS` is null-safe, so a movement
    // with no ref_type or ref_id counts, as it did row by row.
    sql<{ product_id: string; qty: number }>`
      SELECT product_id, SUM(qty_base) AS qty
      FROM stock_movements
      WHERE NOT (ref_type IS 'opening_count' AND ref_id IS ${sectionId})
      GROUP BY product_id
    `
      .execute(db)
      .then((r) => r.rows),
  ]);

  const existingGenericIds = new Set(existingGenerics.map((g) => g.id));
  const existingGenericByInn = new Map(existingGenerics.map((g) => [normKey(g.inn_name), g.id]));
  const existingProductMap = new Map(existingProducts.map((p) => [p.id, p]));
  const existingUnitMap = new Map<string, (typeof existingUnits)[number]>();
  const existingBaseUnitByProd = new Map<string, (typeof existingUnits)[number]>();
  for (const u of existingUnits) {
    existingUnitMap.set(`${u.product_id}|${u.level}`, u);
    if (u.base_qty === 1 && !existingBaseUnitByProd.has(u.product_id)) {
      existingBaseUnitByProd.set(u.product_id, u);
    }
  }
  const existingBarcodeOwner = new Map(existingBarcodes.map((b) => [b.code.trim(), b.product_id]));
  const existingPriceListIds = new Set(existingPriceLists.map((pl) => pl.id));
  const existingPriceItemMap = new Map(
    existingPriceItems.map((pi) => [
      `${pi.price_list_id}|${pi.product_id}|${pi.unit_level}|${String(pi.min_qty)}`,
      pi.price,
    ]),
  );
  const existingSupplierIds = new Set(existingSuppliers.map((s) => s.id));
  const existingSupplierByNorm = new Set(existingSuppliers.map((s) => normKey(s.name)));
  const existingLocationById = new Set(existingLocations.map((l) => l.id));
  const existingLocationByCode = new Map(
    existingLocations.map((l) => [l.code.trim().toLowerCase(), l.id]),
  );
  const existingEntryIds = new Set(existingEntries.map((e) => e.id));

  // Pre-existing stock on hand per product (excluding movements from THIS import section)
  const preExistingStockByProd = new Map<string, number>();
  for (const m of nonSectionMovements) {
    preExistingStockByProd.set(m.product_id, Number(m.qty));
  }

  const commands: PlannedMoveInCommand[] = [];
  const skipped: MoveInSkippedItem[] = [];
  const counts: MoveInPlanCounts = { ...emptyCounts };

  // 1. Generics
  const plannedGenericIds = new Set<string>();
  const resolvedGenericIdByProd = new Map<string, string | null>();
  for (const p of input.products) {
    if (p.matchedGenericId) {
      resolvedGenericIdByProd.set(p.productId, p.matchedGenericId);
      continue;
    }
    const genName = (p.genericName ?? '').trim();
    if (!genName || !p.newGenericId) {
      resolvedGenericIdByProd.set(p.productId, null);
      continue;
    }
    const byInn = existingGenericByInn.get(normKey(genName));
    if (byInn) {
      resolvedGenericIdByProd.set(p.productId, byInn);
      continue;
    }
    const gid = p.newGenericId;
    resolvedGenericIdByProd.set(p.productId, gid);
    if (!existingGenericIds.has(gid) && !plannedGenericIds.has(gid)) {
      plannedGenericIds.add(gid);
      commands.push({
        step: 'generic',
        refKey: gid,
        label: genName,
        command: {
          type: 'generic.upserted',
          payload: {
            genericId: gid,
            fields: { innName: genName, synonyms: [] },
          },
        },
      });
      counts.generics += 1;
    }
  }

  // Pre-resolve which products have a valid (non-conflicting) barcode so `product_unit.upserted`
  // only records a barcode when `product_barcode.upserted` is actually planned (or already owned).
  const validBarcodeByProdId = new Map<string, string>();
  const barcodeOpsToPlan: Array<{ product: MoveInProductInput; code: string }> = [];
  const plannedBarcodes = new Set<string>();
  for (const p of input.products) {
    const code = p.barcode?.trim();
    if (!code) continue;
    const owner = existingBarcodeOwner.get(code);
    if (owner === p.productId) {
      validBarcodeByProdId.set(p.productId, code);
      continue;
    }
    if (owner && owner !== p.productId) {
      skipped.push({
        step: 'barcode',
        refKey: p.productId,
        label: p.brandName,
        reason: `Barcode "${code}" already belongs to another product (${owner}).`,
      });
      continue;
    }
    if (plannedBarcodes.has(code)) {
      skipped.push({
        step: 'barcode',
        refKey: p.productId,
        label: p.brandName,
        reason: `Duplicate barcode "${code}" in import file.`,
      });
      continue;
    }
    plannedBarcodes.add(code);
    validBarcodeByProdId.set(p.productId, code);
    barcodeOpsToPlan.push({ product: p, code });
  }

  // 2. Products
  const productById = new Map<string, MoveInProductInput>();
  const unitLevelByProdId = new Map<string, string>();
  for (const p of input.products) {
    assertWholeInt(p.sellPriceUgx, `Sell price for ${p.brandName}`, 1);
    if (p.wholesalePriceUgx != null) {
      assertWholeInt(p.wholesalePriceUgx, `Wholesale price for ${p.brandName}`, 1);
    }
    productById.set(p.productId, p);

    const existingProd = existingProductMap.get(p.productId);
    const existingBase = existingBaseUnitByProd.get(p.productId);
    const unitLevel = existingBase ? existingBase.level : toUnitLevel(p.sellingUnit);
    unitLevelByProdId.set(p.productId, unitLevel);

    if (p.alreadyInDawaTill || existingProd) {
      continue;
    }
    const { strengthValue, strengthUnit } = splitStrength(p.strength);
    const resolvedGenericId = resolvedGenericIdByProd.get(p.productId) ?? null;
    const seedGeneric = resolvedGenericId ? SEED_GENERIC_BY_ID.get(resolvedGenericId) : undefined;
    const regClass: RegulatoryClass = p.regClass ?? seedGeneric?.defaultRegClass ?? 'Unclassified';
    commands.push({
      step: 'product',
      refKey: p.productId,
      label: p.brandName,
      command: {
        type: 'product.upserted',
        payload: {
          productId: p.productId,
          fields: {
            genericId: resolvedGenericId,
            brandName: p.brandName.trim(),
            strengthValue,
            strengthUnit,
            dosageForm: p.dosageForm ?? null,
            kind: p.kind,
            regClass,
            isControlled: regClass === 'Controlled',
            coldChain: seedGeneric?.coldChain ?? false,
            active: true,
          },
        },
      },
    });
    counts.products += 1;
  }

  // 3. Units
  for (const p of input.products) {
    const existingProd = existingProductMap.get(p.productId);
    const unitLevel = unitLevelByProdId.get(p.productId) ?? toUnitLevel(p.sellingUnit);
    const existingUnit = existingUnitMap.get(`${p.productId}|${unitLevel}`);
    const unitBarcode = validBarcodeByProdId.get(p.productId) ?? null;

    if (p.alreadyInDawaTill || existingProd) {
      if (!p.updatePriceFromFile) continue;
      if (existingUnit && existingUnit.sell_price === p.sellPriceUgx) continue;
      commands.push({
        step: 'unit',
        refKey: p.productId,
        label: `${p.brandName} (${unitLevel})`,
        command: {
          type: 'product_unit.upserted',
          payload: {
            productId: p.productId,
            level: unitLevel,
            name: existingUnit?.name ?? (p.sellingUnit.trim() || 'Each'),
            baseQty: existingUnit?.base_qty ?? 1,
            sellPriceUgx: p.sellPriceUgx,
            barcode: existingUnit?.barcode ?? unitBarcode,
            splittable: existingUnit ? existingUnit.splittable === 1 : false,
          },
        },
      });
      counts.units += 1;
      continue;
    }

    if (existingUnit && existingUnit.sell_price === p.sellPriceUgx) continue;
    commands.push({
      step: 'unit',
      refKey: p.productId,
      label: `${p.brandName} (${unitLevel})`,
      command: {
        type: 'product_unit.upserted',
        payload: {
          productId: p.productId,
          level: unitLevel,
          name: p.sellingUnit.trim() || 'Each',
          baseQty: 1,
          sellPriceUgx: p.sellPriceUgx,
          barcode: unitBarcode,
          splittable: false,
        },
      },
    });
    counts.units += 1;
  }

  // 4. Barcodes
  for (const { product: p, code } of barcodeOpsToPlan) {
    const unitLevel = unitLevelByProdId.get(p.productId) ?? toUnitLevel(p.sellingUnit);
    const barcodeId = await moveInBarcodeId(p.productId, code);
    commands.push({
      step: 'barcode',
      refKey: p.productId,
      label: `${p.brandName} (${code})`,
      command: {
        type: 'product_barcode.upserted',
        payload: {
          barcodeId,
          productId: p.productId,
          code,
          symbology: inferBarcodeSymbology(code),
          unitLevel,
        },
      },
    });
    counts.barcodes += 1;
  }

  // 5 & 6. Wholesale price list & price list items
  const productsWithWholesale = input.products.filter(
    (p) => p.wholesalePriceUgx != null && p.wholesalePriceUgx > 0,
  );
  if (productsWithWholesale.length > 0) {
    const plName = (decisions.wholesalePriceListName ?? DEFAULT_WHOLESALE_PRICE_LIST_NAME).trim();
    const priceListId = decisions.wholesalePriceListId?.trim() || (await moveInPriceListId(plName));

    if (!existingPriceListIds.has(priceListId)) {
      commands.push({
        step: 'price_list',
        refKey: priceListId,
        label: plName,
        command: {
          type: 'price_list.upserted',
          payload: {
            priceListId,
            fields: {
              name: plName,
              kind: 'wholesale',
              active: true,
            },
          },
        },
      });
      counts.priceLists += 1;
    }

    for (const p of productsWithWholesale) {
      const wsPrice = p.wholesalePriceUgx;
      if (wsPrice == null || wsPrice <= 0) continue;
      if (p.alreadyInDawaTill && !p.updatePriceFromFile) continue;
      const unitLevel = unitLevelByProdId.get(p.productId) ?? toUnitLevel(p.sellingUnit);
      const itemKey = `${priceListId}|${p.productId}|${unitLevel}|1`;
      if (existingPriceItemMap.get(itemKey) === wsPrice) continue;
      commands.push({
        step: 'price_list_item',
        refKey: p.productId,
        label: `${p.brandName} wholesale`,
        command: {
          type: 'price_list_item.set',
          payload: {
            priceListId,
            productId: p.productId,
            unitLevel,
            minQty: 1,
            priceUgx: wsPrice,
          },
        },
      });
      counts.priceListItems += 1;
    }
  }

  // 7. Suppliers
  const plannedSupplierIds = new Set<string>();
  for (const s of input.suppliers) {
    const name = s.name.trim();
    if (!name) continue;
    if (
      s.alreadyInDawaTill ||
      existingSupplierIds.has(s.supplierId) ||
      existingSupplierByNorm.has(normKey(name)) ||
      plannedSupplierIds.has(s.supplierId)
    ) {
      continue;
    }
    plannedSupplierIds.add(s.supplierId);
    commands.push({
      step: 'supplier',
      refKey: s.supplierId,
      label: name,
      command: {
        type: 'supplier.upserted',
        payload: {
          supplierId: s.supplierId,
          fields: {
            name,
            tin: s.tin?.trim() || null,
            phone: s.phone?.trim() || null,
            email: s.email?.trim() || null,
            address: formatSupplierAddress(s.address, s.contactPerson),
            active: true,
          },
        },
      },
    });
    counts.suppliers += 1;
  }

  // 8. Shelf locations (`location.upserted`, kind: 'shelf')
  const shelfLocationIdByNorm = new Map<string, string>();
  const allShelves = new Set<string>();
  for (const p of input.products) {
    const sh = p.shelf?.trim();
    if (sh) allShelves.add(sh);
  }
  for (const l of input.lots) {
    const sh = l.shelf?.trim();
    if (sh) allShelves.add(sh);
  }

  for (const shelf of [...allShelves].sort((a, b) => a.localeCompare(b))) {
    const lower = shelf.toLowerCase();
    if (shelfLocationIdByNorm.has(lower)) continue;
    const existingLocId = existingLocationByCode.get(lower);
    if (existingLocId) {
      shelfLocationIdByNorm.set(lower, existingLocId);
      continue;
    }
    const locId = await moveInLocationId(lower);
    shelfLocationIdByNorm.set(lower, locId);
    if (!existingLocationById.has(locId)) {
      commands.push({
        step: 'location',
        refKey: locId,
        label: shelf,
        command: {
          type: 'location.upserted',
          payload: {
            locationId: locId,
            fields: {
              branchId: decisions.branchId,
              code: shelf,
              name: shelf,
              kind: 'shelf',
              active: true,
            },
          },
        },
      });
      counts.locations += 1;
    }
  }

  // 9. Opening stock counts (`opening_stock.counted`)
  const sectionLabel = (decisions.sectionLabel ?? DEFAULT_MOVE_IN_SECTION_LABEL).trim();
  const todayKampala = toKampalaIsoDate(nowMs);
  let nextAutoSeq: number | null = null;
  const lotDisambiguator = new Map<string, number>();

  for (const lot of input.lots) {
    assertWholeInt(lot.quantity, `Quantity for lot ${lot.lotKey}`, 1);
    assertWholeInt(lot.costPerBaseUnitUgx, `Cost for lot ${lot.lotKey}`, 0);

    const prod = productById.get(lot.productId);
    const existingProd = existingProductMap.get(lot.productId);
    const prodKind = prod?.kind ?? (existingProd?.kind as ProductKind | undefined) ?? 'medicine';
    const prodLabel = prod?.brandName ?? lot.productId;

    // Never double-count stock for products that already have pre-existing stock in DawaTill
    const preExistingQty = preExistingStockByProd.get(lot.productId) ?? 0;
    if (preExistingQty > 0 && !lot.overrideAlreadyHasStock) {
      skipped.push({
        step: 'opening_stock',
        refKey: lot.lotKey,
        label: prodLabel,
        reason: 'Already has stock in DawaTill — not changed.',
      });
      continue;
    }

    const expiryDate = lot.expiryDate?.trim() || (prodKind !== 'medicine' ? NO_EXPIRY_DATE : '');
    if (!expiryDate) {
      skipped.push({
        step: 'opening_stock',
        refKey: lot.lotKey,
        label: prodLabel,
        reason: 'Medicine requires an expiry date.',
      });
      continue;
    }

    const typedBatch = (lot.batchNo ?? '').trim();
    const batchKey = typedBatch.toLowerCase();
    const disambigKey = `${lot.productId}|${batchKey}|${expiryDate}`;
    const disambig = lotDisambiguator.get(disambigKey) ?? 0;
    lotDisambiguator.set(disambigKey, disambig + 1);

    const ids = await moveInLotIds(input.fileSha256, lot.productId, batchKey, expiryDate, disambig);
    if (existingEntryIds.has(ids.entryId)) {
      // Already written before an interruption -> idempotent skip on resume
      continue;
    }

    let batchNo = typedBatch;
    let batchAuto = false;
    if (!batchNo) {
      if (nextAutoSeq === null) {
        nextAutoSeq = await nextAutoBatchSeq(db, 'OPEN', todayKampala);
      }
      batchNo = autoBatchNo('OPEN', todayKampala, nextAutoSeq);
      nextAutoSeq += 1;
      batchAuto = true;
    }

    const unitLevel =
      unitLevelByProdId.get(lot.productId) ??
      existingBaseUnitByProd.get(lot.productId)?.level ??
      'each';
    const shelfKey = (lot.shelf ?? prod?.shelf ?? '').trim().toLowerCase();
    const locationId = shelfKey ? (shelfLocationIdByNorm.get(shelfKey) ?? null) : null;

    commands.push({
      step: 'opening_stock',
      refKey: lot.lotKey,
      label: `${prodLabel} (${batchNo})`,
      command: {
        type: 'opening_stock.counted',
        payload: {
          entryId: ids.entryId,
          sectionId,
          sectionLabel,
          productId: lot.productId,
          batchId: ids.batchId,
          movementId: ids.movementId,
          batchNo,
          batchAuto,
          expiryDate,
          costPerBaseUnit: lot.costPerBaseUnitUgx,
          qtyBase: lot.quantity,
          unitLevel,
          unitQty: lot.quantity,
          gtin: lot.gtin?.trim() || null,
          locationId,
          importFileHash: input.fileSha256,
          countedAt: countedAtIso,
        },
      },
    });
    counts.openingCounts += 1;
  }

  // 10. Finish opening section (only if there is at least one lot planned or already recorded)
  const hasAnySectionEntries = counts.openingCounts > 0 || status.recordedEntryCount > 0;
  const finishCommand: PlannedMoveInCommand | null = hasAnySectionEntries
    ? {
        step: 'finish_section',
        refKey: sectionId,
        label: sectionLabel,
        command: {
          type: 'opening_section.finished',
          payload: {
            sectionId,
            finishedAt: new Date(nowMs).toISOString(),
          },
        },
      }
    : null;

  counts.totalCommands = commands.length + (finishCommand ? 1 : 0);

  return {
    fileSha256: input.fileSha256,
    sectionId,
    alreadyImported: false,
    finishedAt: null,
    commands,
    finishCommand,
    skipped,
    counts,
  };
}

// ---------------------------------------------------------------------------------------------
// Executor: chunked transactional dispatch, cancellation, guard-refusal capture, resume-safe
// ---------------------------------------------------------------------------------------------

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// SQLite's own words for a database that cannot be written at all (sqlite3_errstr), and its
// primary result codes for the same: FULL, IOERR, CORRUPT, NOTADB, READONLY, CANTOPEN, NOMEM,
// BUSY, LOCKED, PERM.
const STORAGE_FAILURE_TEXT =
  /database or disk is full|disk I\/O error|database disk image is malformed|file is not a database|attempt to write a readonly database|unable to open database file|out of memory|database is locked|database table is locked|access permission denied|\bSQLITE_(FULL|IOERR|CORRUPT|NOTADB|READONLY|CANTOPEN|NOMEM|BUSY|LOCKED|PERM)\b/i;
const STORAGE_FAILURE_CODES = new Set([3, 5, 6, 7, 8, 10, 11, 13, 14, 26]);

/**
 * True when an error would refuse every remaining row the same way, so trying them one at a time
 * only turns one cause into hundreds of misleading row failures (R1-S4): the database is full,
 * unreadable or locked, or the licence blocks writing. A guard refusing one row is not one of these.
 */
export function stopsWholeMoveIn(err: unknown): boolean {
  if (err instanceof LicenceBlockedError) return true;
  if (!(err instanceof Error)) return false;
  const { errcode, code } = err as Error & { errcode?: unknown; code?: unknown };
  for (const c of [errcode, code]) {
    if (typeof c === 'number' && STORAGE_FAILURE_CODES.has(c & 0xff)) return true;
  }
  return STORAGE_FAILURE_TEXT.test(err.message);
}

export async function runMoveIn(
  plan: MoveInPlan,
  bus: CommandBus,
  ctx: CommandContext,
  options: MoveInRunOptions = {},
): Promise<MoveInRunResult> {
  if (plan.alreadyImported) {
    return {
      sectionId: plan.sectionId,
      alreadyImported: true,
      finishedAt: plan.finishedAt,
      finished: true,
      aborted: false,
      writtenOps: 0,
      failed: [],
      counts: plan.counts,
    };
  }

  const chunkSize = Math.max(1, options.chunkSize ?? DEFAULT_MOVE_IN_CHUNK_SIZE);
  const total = plan.commands.length + (plan.finishCommand ? 1 : 0);
  const failed: MoveInFailure[] = [];
  let completed = 0;
  let writtenOps = 0;
  let aborted = false;

  for (let start = 0; start < plan.commands.length; start += chunkSize) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }

    const slice = plan.commands.slice(start, Math.min(plan.commands.length, start + chunkSize));
    const currentStep = slice[0]?.step ?? 'product';

    try {
      const ops = await bus.dispatchBatch(
        slice.map((item) => item.command),
        ctx,
      );
      writtenOps += ops.length;
      completed += slice.length;
    } catch (chunkErr) {
      // A full disk or a licence block would refuse every row the same way: stop and say so once.
      if (stopsWholeMoveIn(chunkErr)) throw chunkErr;
      // A guard refused one or more commands in this chunk; the chunk transaction rolled back cleanly.
      // Fall back to per-command dispatch so valid rows still commit and guard refusals are attributed.
      for (const item of slice) {
        if (options.signal?.aborted) {
          aborted = true;
          break;
        }
        try {
          await bus.dispatch(item.command, ctx);
          writtenOps += 1;
        } catch (err) {
          if (stopsWholeMoveIn(err)) throw err;
          failed.push({
            step: item.step,
            refKey: item.refKey,
            label: item.label,
            opType: item.command.type,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        completed += 1;
      }
    }

    options.onProgress?.({
      completed,
      total,
      writtenOps,
      failedCount: failed.length,
      currentStep,
    });

    if (aborted) break;
    if (start + chunkSize < plan.commands.length) {
      await yieldToUi();
    }
  }

  let finished = false;
  let finishedAt: string | null = null;
  if (!aborted && failed.length === 0 && plan.finishCommand) {
    try {
      await bus.dispatch(plan.finishCommand.command, ctx);
      writtenOps += 1;
      completed += 1;
      finished = true;
      finishedAt = (plan.finishCommand.command.payload as { finishedAt: string }).finishedAt;
      options.onProgress?.({
        completed,
        total,
        writtenOps,
        failedCount: 0,
        currentStep: 'finish_section',
      });
    } catch (err) {
      failed.push({
        step: 'finish_section',
        refKey: plan.sectionId,
        label: plan.finishCommand.label,
        opType: plan.finishCommand.command.type,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (!aborted && failed.length === 0 && !plan.finishCommand) {
    finished = true;
  }

  return {
    sectionId: plan.sectionId,
    alreadyImported: false,
    finishedAt,
    finished,
    aborted,
    writtenOps,
    failed,
    counts: plan.counts,
  };
}

/**
 * Dry-run check against a throwaway scratch database + CommandBus (section 2 step 6).
 * Writes nothing to the real database; surfaces any guard refusal with its row `refKey`.
 */
export async function checkMoveInDryRun(
  input: MoveInPlanInput,
  decisions: MoveInDecisions,
  scratchDb: Db,
  scratchBus: CommandBus,
  ctx: CommandContext,
  options: MoveInRunOptions = {},
): Promise<{ ok: boolean; plan: MoveInPlan; result: MoveInRunResult }> {
  const plan = await planMoveIn(input, decisions, scratchDb);
  const result = await runMoveIn(plan, scratchBus, ctx, options);
  return {
    ok: result.failed.length === 0 && !result.aborted,
    plan,
    result,
  };
}

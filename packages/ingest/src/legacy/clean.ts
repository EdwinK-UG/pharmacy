import { mapDosageForm, type ProductKind } from '@dawa/core';
import type {
  LegacyLotFlag,
  LegacyProduct,
  LegacyProductFlag,
  MoveInBundle,
  SellPriceIssue,
} from './bundle.js';
import { moveInGenericId, moveInProductId, moveInSupplierId } from './bundle.js';
import { weightedAverageCostUgx } from './money.js';

/**
 * Cleaning, category mapping, deduplication, lot merging, existing-catalogue matching,
 * and review-state computation for MoveInBundle (sections 5.1–5.5, 7).
 */

// ---------------------------------------------------------------------------------------------
// Text & name helpers
// ---------------------------------------------------------------------------------------------

/** Trims and collapses inner whitespace while preserving the owner's capitalisation. */
export function cleanDisplayText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/\s+/g, ' ');
}

/** Normalised key for matching / deduplication: lowercase, ASCII alphanumeric only. */
export function normalizeNameKey(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

/** Standard Levenshtein edit distance (short strings, early exit if > maxDist). */
export function editDistanceBounded(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;

  let prev = new Int32Array(lb + 1);
  let curr = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb] ?? maxDist + 1;
}

/**
 * Cleans a generic name relative to the product's brand name:
 * - Blank -> null
 * - Identical to brand name (case-insensitive, ignoring spaces/punctuation) -> null
 * - Within edit distance 2 of brand name (garbled copy) -> null
 */
export function cleanGenericName(
  brandName: string,
  rawGeneric: string | null | undefined,
): string | null {
  const cleaned = cleanDisplayText(rawGeneric);
  if (!cleaned) return null;
  const brandKey = normalizeNameKey(brandName);
  const genKey = normalizeNameKey(cleaned);
  if (!genKey) return null;
  if (genKey === brandKey) return null;
  if (brandKey.length >= 4 && genKey.length >= 4 && editDistanceBounded(brandKey, genKey, 2) <= 2) {
    return null;
  }
  return cleaned;
}

const PACK_PATTERN_RES: readonly RegExp[] = [
  /\bx\s?\d+\b/i,
  /\b\d+'?s\b/i,
  /\b\d+\s?(ml|g|mg|tabs?|caps?)\b/i,
];

/** Soft-note detector for product names that carry pack-size hints (section 5.2). */
export function hasPackPattern(name: string): boolean {
  return PACK_PATTERN_RES.some((re) => re.test(name));
}

// ---------------------------------------------------------------------------------------------
// Category mapping (section 5.1)
// ---------------------------------------------------------------------------------------------

export interface CategoryMappingEntry {
  rawCategory: string;
  key: string;
  productCount: number;
  kind: ProductKind | null;
  dosageForm: string | null;
  needsChoice: boolean;
}

export interface CategoryOverride {
  kind: ProductKind;
  dosageForm?: string | null;
}

/** Parses an explicit `Kind` value from the spreadsheet template. */
export function parseExplicitProductKind(raw: string | null | undefined): ProductKind | null {
  const k = cleanDisplayText(raw).toLowerCase();
  if (!k) return null;
  if (k === 'medicine' || k === 'drug' || k === 'pharmaceutical') return 'medicine';
  if (
    k === 'medical_device_consumable' ||
    k.includes('medical device') ||
    k.includes('consumable') ||
    k.includes('supplies') ||
    k.includes('surgical')
  ) {
    return 'medical_device_consumable';
  }
  if (k === 'cosmetic_personal_care' || k.includes('cosmetic') || k.includes('personal care')) {
    return 'cosmetic_personal_care';
  }
  if (k === 'supplement' || k.includes('supplement') || k.includes('vitamin')) {
    return 'supplement';
  }
  if (k === 'other') return 'other';
  return null;
}

/**
 * Default category mapping for Layout A and spreadsheet Form/type strings (section 5.1).
 * Uses `mapDosageForm` / `DOSAGE_FORMS` codes from `@dawa/core` — never invents new form strings.
 */
export function defaultCategoryMapping(
  rawCategory: string,
  explicitKind?: string | null,
): { kind: ProductKind | null; dosageForm: string | null; needsChoice: boolean } {
  const trimmed = cleanDisplayText(rawCategory);
  const lower = trimmed.toLowerCase();

  const parsedExplicit = parseExplicitProductKind(explicitKind);
  if (parsedExplicit) {
    const form = parsedExplicit === 'medicine' ? (mapDosageForm(trimmed) ?? null) : null;
    return { kind: parsedExplicit, dosageForm: form, needsChoice: false };
  }

  if (!lower) {
    return { kind: null, dosageForm: null, needsChoice: true };
  }

  switch (lower) {
    case 'tablets':
    case 'tablet':
      return { kind: 'medicine', dosageForm: 'tablet', needsChoice: false };
    case 'capsules':
    case 'capsule':
      return { kind: 'medicine', dosageForm: 'capsule', needsChoice: false };
    case 'syrup/suspension':
    case 'syrups':
    case 'syrup':
    case 'suspension':
      return {
        kind: 'medicine',
        dosageForm: mapDosageForm(trimmed) ?? 'syrup',
        needsChoice: false,
      };
    case 'creams and ointments':
    case 'creams':
    case 'cream':
      return { kind: 'medicine', dosageForm: 'cream', needsChoice: false };
    case 'ointment':
    case 'ointments':
      return { kind: 'medicine', dosageForm: 'ointment', needsChoice: false };
    case 'drops':
      return { kind: 'medicine', dosageForm: 'drops', needsChoice: false };
    case 'injectables':
    case 'injectablesable':
    case 'injection':
    case 'injections':
      return { kind: 'medicine', dosageForm: 'injection', needsChoice: false };
    case 'cosmetics':
    case 'cosmetic':
      return { kind: 'cosmetic_personal_care', dosageForm: null, needsChoice: false };
    case 'medical supplies':
    case 'medical suppllies':
    case 'supplies':
    case 'surgicals':
    case 'surgical':
    case 'sundries':
    case 'sundries items':
    case 'bottles':
      return { kind: 'medical_device_consumable', dosageForm: null, needsChoice: false };
    case 'others':
    case 'generals':
    case 'specials':
      return { kind: null, dosageForm: null, needsChoice: true };
    default: {
      const mappedForm = mapDosageForm(trimmed);
      if (mappedForm) {
        return { kind: 'medicine', dosageForm: mappedForm, needsChoice: false };
      }
      return { kind: null, dosageForm: null, needsChoice: true };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Existing DawaTill catalogue context
// ---------------------------------------------------------------------------------------------

export interface ExistingProductRef {
  id: string;
  brandName: string;
  strength?: string | null;
  sellPriceUgx?: number | null;
  barcodes?: readonly string[];
  /** Current total stock on hand in base units (0 if none). */
  stockOnHandBase?: number;
}

export interface ExistingGenericRef {
  id: string;
  innName: string;
  synonyms?: readonly string[];
}

export interface ExistingSupplierRef {
  id: string;
  name: string;
}

export interface ExistingCatalogueContext {
  products?: readonly ExistingProductRef[];
  generics?: readonly ExistingGenericRef[];
  suppliers?: readonly ExistingSupplierRef[];
}

// ---------------------------------------------------------------------------------------------
// Review model
// ---------------------------------------------------------------------------------------------

export type ProductBlockingIssue =
  | 'no_selling_price'
  | 'category_not_chosen'
  | 'same_name_different_price'
  | 'ambiguous_existing_match'
  | 'barcode_conflict';

export type ProductSoftNote = LegacyProductFlag | 'merged_duplicates' | 'already_in_dawatill';

export type LotBlockingIssue =
  | 'unlinked_stock'
  | 'no_expiry_medicine'
  | 'fractional_quantity'
  /** The quantity cell was not a quantity ("1O", "#VALUE!"): the owner types it (review R5-M1). */
  | 'unreadable_quantity';

export type LotSoftNote = LegacyLotFlag | 'already_has_stock';

export type InactiveGroupReason = 'not_sold_12m_no_stock' | 'out_of_stock' | null;

export interface CleanedProduct {
  productId: string;
  legacyKey: string;
  mergedLegacyKeys: string[];
  sno: string | null;
  brandName: string;
  suggestedName: string | null;
  genericName: string | null;
  matchedGenericId: string | null;
  newGenericId: string | null;
  strength: string | null;
  rawCategory: string;
  kind: ProductKind | null;
  dosageForm: string | null;
  sellingUnit: string;
  sellPriceUgx: number | null;
  sellPriceIssue: SellPriceIssue | null;
  wholesalePriceUgx: number | null;
  barcode: string | null;
  shelf: string | null;
  lastSoldAt: string | null;
  qtySold12m: number;
  totalStockQty: number;
  lotCount: number;
  mergedCount: number;
  alreadyInDawaTill: boolean;
  existingProductId: string | null;
  matchedBy: 'barcode' | 'name' | null;
  defaultSelected: boolean;
  inactiveGroup: InactiveGroupReason;
  blockingIssues: ProductBlockingIssue[];
  softNotes: ProductSoftNote[];
}

export interface CleanedLot {
  /** Content-based deterministic key (`productId|batchKey|expiryDate`, disambiguated only on collision). */
  lotKey: string;
  productId: string | null;
  legacyProductKey: string | null;
  productName: string;
  productKind: ProductKind | null;
  orphanSno: string | null;
  batchNo: string | null;
  expiryDate: string | null;
  expiryRaw: string | null;
  expiryRepaired: boolean;
  expiryRepairNote: string | null;
  quantity: number;
  exactQuantity: number | null;
  fractionalQuantity: boolean;
  /** The quantity could not be read (`quantity` is 0 until the owner types it). */
  unreadableQuantity: boolean;
  /** The quantity cell as it was, when it was not a bare number. */
  quantityRaw: string | null;
  costPerBaseUnitUgx: number;
  costRawTotalExact: number;
  shelf: string | null;
  supplierName: string | null;
  alreadyHasStock: boolean;
  defaultSelected: boolean;
  blockingIssues: LotBlockingIssue[];
  softNotes: LotSoftNote[];
}

export interface CleanedSupplier {
  supplierId: string;
  legacyKey: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  contactPerson: string | null;
  tin: string | null;
  alreadyInDawaTill: boolean;
  existingSupplierId: string | null;
  defaultSelected: boolean;
}

export interface CleanMoveInOptions {
  existing?: ExistingCatalogueContext;
  categoryOverrides?: Readonly<Record<string, CategoryOverride>>;
}

export interface MoveInReviewSummary {
  totalProducts: number;
  selectedProducts: number;
  inactiveProducts: number;
  productsNeedingAttention: number;
  mergedDuplicateGroups: number;
  totalLots: number;
  selectedLots: number;
  unlinkedLots: number;
  /** Count of SELECTED lots that have blocking issues (unselected orphans are reported in `unlinkedLots`). */
  lotsNeedingAttention: number;
  negativeStockRows: number;
  negativeStockProducts: number;
  /** Rows with a real zero quantity (left out). */
  zeroStockRows: number;
  /** Rows with an empty quantity cell (no stock; left out). */
  blankStockRows: number;
  /** Rows whose quantity could not be read: kept, and the owner types the quantity (R5-M1). */
  unreadableQuantityRows: number;
  totalStockValueExactUgx: number;
  totalStockValueRoundedUgx: number;
  totalSuppliers: number;
  newSuppliers: number;
  existingSuppliers: number;
}

export interface CleanedMoveIn {
  source: MoveInBundle['source'];
  categories: CategoryMappingEntry[];
  products: CleanedProduct[];
  lots: CleanedLot[];
  suppliers: CleanedSupplier[];
  negativeStock: MoveInBundle['negativeStock'];
  zeroStockRowCount: number;
  blankStockRowCount: number;
  wholesaleCredit12m: MoveInBundle['wholesaleCredit12m'];
  warnings: MoveInBundle['warnings'];
  summary: MoveInReviewSummary;
}

// ---------------------------------------------------------------------------------------------
// Main cleaning pipeline
// ---------------------------------------------------------------------------------------------

export async function cleanMoveInBundle(
  bundle: MoveInBundle,
  options: CleanMoveInOptions = {},
): Promise<CleanedMoveIn> {
  const existing = options.existing ?? {};
  const categoryOverrides = options.categoryOverrides ?? {};
  const asOfDate = bundle.source.asOf ? bundle.source.asOf.slice(0, 10) : null;

  // Build existing lookup indexes (arrays so ambiguous matches are never silently collapsed)
  const existingProductById = new Map<string, ExistingProductRef>();
  const existingProductByBarcode = new Map<string, ExistingProductRef>();
  const existingProductsByNameStrength = new Map<string, ExistingProductRef[]>();
  const existingProductsByName = new Map<string, ExistingProductRef[]>();

  for (const p of existing.products ?? []) {
    existingProductById.set(p.id, p);
    for (const bc of p.barcodes ?? []) {
      const code = bc.trim();
      if (code) existingProductByBarcode.set(code, p);
    }
    const nk = normalizeNameKey(p.brandName);
    if (nk) {
      const nameList = existingProductsByName.get(nk);
      if (nameList) nameList.push(p);
      else existingProductsByName.set(nk, [p]);

      const sk = normalizeNameKey(p.strength);
      if (sk) {
        const key = `${nk}|${sk}`;
        const strList = existingProductsByNameStrength.get(key);
        if (strList) strList.push(p);
        else existingProductsByNameStrength.set(key, [p]);
      }
    }
  }

  const existingGenericByKey = new Map<string, ExistingGenericRef>();
  for (const g of existing.generics ?? []) {
    const k = normalizeNameKey(g.innName);
    if (k && !existingGenericByKey.has(k)) existingGenericByKey.set(k, g);
    for (const syn of g.synonyms ?? []) {
      const sk = normalizeNameKey(syn);
      if (sk && !existingGenericByKey.has(sk)) existingGenericByKey.set(sk, g);
    }
  }

  const existingSupplierByKey = new Map<string, ExistingSupplierRef>();
  for (const s of existing.suppliers ?? []) {
    const k = normalizeNameKey(s.name);
    if (k && !existingSupplierByKey.has(k)) existingSupplierByKey.set(k, s);
  }

  // Step 1: Group products by normalised name (+ strength when present) to merge exact duplicates
  // (same name + same sell price) and flag price-divergent duplicates.
  interface WorkingProduct {
    primary: LegacyProduct;
    mergedKeys: string[];
    mergedCount: number;
    qtySold12m: number;
    lastSoldAt: string | null;
    sameNameDiffPrice: boolean;
    suggestedName: string | null;
  }

  const byNameGroup = new Map<string, LegacyProduct[]>();
  for (const p of bundle.products) {
    const baseKey = normalizeNameKey(p.brandName);
    const groupKey = p.strength ? `${baseKey}|${normalizeNameKey(p.strength)}` : baseKey;
    const list = byNameGroup.get(groupKey);
    if (list) list.push(p);
    else byNameGroup.set(groupKey, [p]);
  }

  const workingProducts: WorkingProduct[] = [];
  const legacyKeyToPrimaryKey = new Map<string, string>();
  let mergedDuplicateGroups = 0;

  for (const group of byNameGroup.values()) {
    const byPrice = new Map<string, LegacyProduct[]>();
    for (const p of group) {
      const pk = p.sellPriceUgx === null ? 'null' : String(p.sellPriceUgx);
      const list = byPrice.get(pk);
      if (list) list.push(p);
      else byPrice.set(pk, [p]);
    }

    const hasDiffPrices = byPrice.size > 1;
    let priceVariantIdx = 0;

    for (const samePriceItems of byPrice.values()) {
      const primary = samePriceItems[0];
      if (!primary) continue;
      priceVariantIdx += 1;
      const mergedKeys = samePriceItems.map((x) => x.legacyKey);
      for (const mk of mergedKeys) {
        legacyKeyToPrimaryKey.set(mk, primary.legacyKey);
      }
      if (samePriceItems.length > 1) mergedDuplicateGroups += 1;

      let qtySold12m = 0;
      let lastSoldAt: string | null = null;
      for (const item of samePriceItems) {
        qtySold12m += item.qtySold12m;
        if (item.lastSoldAt && (!lastSoldAt || item.lastSoldAt > lastSoldAt)) {
          lastSoldAt = item.lastSoldAt;
        }
      }

      workingProducts.push({
        primary,
        mergedKeys,
        mergedCount: samePriceItems.length,
        qtySold12m,
        lastSoldAt,
        sameNameDiffPrice: hasDiffPrices,
        suggestedName:
          hasDiffPrices && priceVariantIdx > 1
            ? `${primary.brandName} (${String(priceVariantIdx)})`
            : null,
      });
    }
  }

  // Step 2: Re-point lots to primary merged product keys and merge lots sharing
  // (productKey, normalizedBatchNo, expiryDate). Preserve fractional lots too!
  interface LotMergeBucket {
    legacyProductKey: string | null;
    orphanSno: string | null;
    batchNo: string | null;
    expiryDate: string | null;
    expiryRaw: string | null;
    expiryRepaired: boolean;
    expiryRepairNote: string | null;
    shelf: string | null;
    supplierName: string | null;
    fractionalQuantity: boolean;
    /** The quantity could not be read: the bucket is this one lot, never merged. */
    unreadableQuantity: boolean;
    quantityRaw: string | null;
    /** Unit cost of an unreadable lot (its parts are empty: the quantity is not known). */
    unitCostUgx: number;
    exactQtySum: number;
    flags: Set<LegacyLotFlag>;
    parts: Array<{ quantity: number; exactCost: number }>;
  }

  const mergedLotBuckets: LotMergeBucket[] = [];
  const lotBucketByKey = new Map<string, LotMergeBucket>();

  for (const lot of bundle.lots) {
    const isFractional = Boolean(lot.fractionalQuantity);
    const exactQty = isFractional ? (lot.exactQuantity ?? lot.quantity) : lot.quantity;
    const remappedProductKey = lot.legacyProductKey
      ? (legacyKeyToPrimaryKey.get(lot.legacyProductKey) ?? lot.legacyProductKey)
      : null;

    // A lot whose quantity could not be read is kept on its own (its quantity is unknown, so it is
    // never merged with another lot): the owner types the quantity or leaves it out (R5-M1).
    if (lot.quantityUnreadable) {
      mergedLotBuckets.push({
        legacyProductKey: remappedProductKey,
        orphanSno: remappedProductKey ? null : (lot.orphanSno ?? null),
        batchNo: lot.batchNo ? lot.batchNo.trim() : null,
        expiryDate: lot.expiryDate,
        expiryRaw: lot.expiryRaw,
        expiryRepaired: lot.expiryRepaired,
        expiryRepairNote: lot.expiryRepairNote ?? null,
        shelf: lot.shelf,
        supplierName: lot.supplierName,
        fractionalQuantity: false,
        unreadableQuantity: true,
        quantityRaw: lot.quantityRaw ?? null,
        unitCostUgx: lot.costPerBaseUnitUgx,
        exactQtySum: 0,
        flags: new Set(lot.flags),
        parts: [],
      });
      continue;
    }
    if (exactQty <= 0) continue;

    const batchKey = (lot.batchNo ?? '').trim().toLowerCase();
    const expiryKey = lot.expiryDate ?? '';
    const exactUnitCost = exactQty > 0 ? lot.costRawTotalExact / exactQty : 0;

    if (remappedProductKey !== null) {
      const mergeKey = `${remappedProductKey}|${batchKey}|${expiryKey}`;
      const existingBucket = lotBucketByKey.get(mergeKey);
      if (existingBucket) {
        existingBucket.parts.push({ quantity: exactQty, exactCost: exactUnitCost });
        existingBucket.exactQtySum += exactQty;
        existingBucket.fractionalQuantity = existingBucket.fractionalQuantity || isFractional;
        existingBucket.expiryRepaired = existingBucket.expiryRepaired || lot.expiryRepaired;
        if (!existingBucket.expiryRepairNote && lot.expiryRepairNote) {
          existingBucket.expiryRepairNote = lot.expiryRepairNote;
        }
        for (const f of lot.flags) existingBucket.flags.add(f);
        if (!existingBucket.shelf && lot.shelf) existingBucket.shelf = lot.shelf;
        if (!existingBucket.supplierName && lot.supplierName) {
          existingBucket.supplierName = lot.supplierName;
        }
        continue;
      }
      const bucket: LotMergeBucket = {
        legacyProductKey: remappedProductKey,
        orphanSno: null,
        batchNo: lot.batchNo ? lot.batchNo.trim() : null,
        expiryDate: lot.expiryDate,
        expiryRaw: lot.expiryRaw,
        expiryRepaired: lot.expiryRepaired,
        expiryRepairNote: lot.expiryRepairNote ?? null,
        shelf: lot.shelf,
        supplierName: lot.supplierName,
        fractionalQuantity: isFractional,
        unreadableQuantity: false,
        quantityRaw: lot.quantityRaw ?? null,
        unitCostUgx: 0,
        exactQtySum: exactQty,
        flags: new Set(lot.flags),
        parts: [{ quantity: exactQty, exactCost: exactUnitCost }],
      };
      lotBucketByKey.set(mergeKey, bucket);
      mergedLotBuckets.push(bucket);
    } else {
      mergedLotBuckets.push({
        legacyProductKey: null,
        orphanSno: lot.orphanSno ?? null,
        batchNo: lot.batchNo ? lot.batchNo.trim() : null,
        expiryDate: lot.expiryDate,
        expiryRaw: lot.expiryRaw,
        expiryRepaired: lot.expiryRepaired,
        expiryRepairNote: lot.expiryRepairNote ?? null,
        shelf: lot.shelf,
        supplierName: lot.supplierName,
        fractionalQuantity: isFractional,
        unreadableQuantity: false,
        quantityRaw: lot.quantityRaw ?? null,
        unitCostUgx: 0,
        exactQtySum: exactQty,
        flags: new Set(lot.flags),
        parts: [{ quantity: exactQty, exactCost: exactUnitCost }],
      });
    }
  }

  // Pre-compute stock quantities per primary product key
  const stockQtyByProductKey = new Map<string, number>();
  const lotCountByProductKey = new Map<string, number>();
  // Products with a lot whose quantity could not be read may well have stock: never left out as
  // "out of stock" or "not sold and no stock" because of it.
  const unreadableStockProductKeys = new Set<string>();
  for (const bucket of mergedLotBuckets) {
    if (!bucket.legacyProductKey) continue;
    if (bucket.unreadableQuantity) unreadableStockProductKeys.add(bucket.legacyProductKey);
    stockQtyByProductKey.set(
      bucket.legacyProductKey,
      (stockQtyByProductKey.get(bucket.legacyProductKey) ?? 0) + bucket.exactQtySum,
    );
    lotCountByProductKey.set(
      bucket.legacyProductKey,
      (lotCountByProductKey.get(bucket.legacyProductKey) ?? 0) + 1,
    );
  }

  // Step 3: Build category map & cleaned products
  const categoryStats = new Map<
    string,
    {
      rawCategory: string;
      count: number;
      kind: ProductKind | null;
      dosageForm: string | null;
      needsChoice: boolean;
    }
  >();

  const cleanedProducts: CleanedProduct[] = [];
  const cleanedProductByKey = new Map<string, CleanedProduct>();

  for (const wp of workingProducts) {
    const p = wp.primary;
    const rawCat = cleanDisplayText(p.rawCategory);
    const catKey = rawCat.toLowerCase();

    const override = categoryOverrides[catKey] ?? categoryOverrides[rawCat];
    const resolvedCat = override
      ? {
          kind: override.kind,
          dosageForm:
            override.dosageForm ?? (override.kind === 'medicine' ? mapDosageForm(rawCat) : null),
          needsChoice: false,
        }
      : defaultCategoryMapping(rawCat, p.rawKind);

    const existingCat = categoryStats.get(catKey);
    if (existingCat) {
      existingCat.count += 1;
    } else {
      categoryStats.set(catKey, {
        rawCategory: rawCat || '(Blank)',
        count: 1,
        kind: resolvedCat.kind,
        dosageForm: resolvedCat.dosageForm,
        needsChoice: resolvedCat.needsChoice,
      });
    }

    // Match existing DawaTill product:
    // 1) Barcode exact match
    // 2) If legacy row has strength -> match ONLY `name|strength` (NEVER fall back to name-only!)
    // 3) If legacy row has NO strength -> auto-match ONLY when exactly 1 existing product shares
    //    the name AND has no conflicting strength; if multiple or strength-bearing, flag ambiguous.
    let matchedExisting: ExistingProductRef | undefined;
    let matchedBy: 'barcode' | 'name' | null = null;
    let ambiguousExisting = false;

    if (p.barcode) {
      matchedExisting = existingProductByBarcode.get(p.barcode.trim());
      if (matchedExisting) matchedBy = 'barcode';
    }
    if (!matchedExisting) {
      const nk = normalizeNameKey(p.brandName);
      const sk = normalizeNameKey(p.strength);
      if (sk) {
        const strMatches = existingProductsByNameStrength.get(`${nk}|${sk}`) ?? [];
        if (strMatches.length === 1) {
          matchedExisting = strMatches[0];
          matchedBy = 'name';
        } else if (strMatches.length > 1) {
          ambiguousExisting = true;
        }
        // If 0 matches on name+strength, treat as a new product — do NOT match a different strength!
      } else {
        const nameMatches = existingProductsByName.get(nk) ?? [];
        if (nameMatches.length === 1) {
          const only = nameMatches[0];
          if (only && !normalizeNameKey(only.strength)) {
            matchedExisting = only;
            matchedBy = 'name';
          } else if (only) {
            // Existing product has a strength, legacy row has none -> ambiguous, don't auto-merge
            ambiguousExisting = true;
          }
        } else if (nameMatches.length > 1) {
          ambiguousExisting = true;
        }
      }
    }

    const productId = matchedExisting ? matchedExisting.id : await moveInProductId(p.legacyKey);

    // Match or prepare generic
    const cleanedGen = cleanGenericName(p.brandName, p.genericName);
    let matchedGenericId: string | null = null;
    let newGenericId: string | null = null;
    if (cleanedGen) {
      const gk = normalizeNameKey(cleanedGen);
      const foundGen = existingGenericByKey.get(gk);
      if (foundGen) {
        matchedGenericId = foundGen.id;
      } else {
        newGenericId = await moveInGenericId(gk);
      }
    }

    const totalStockQty = Math.floor(stockQtyByProductKey.get(p.legacyKey) ?? 0);
    const hasPositiveStock =
      (stockQtyByProductKey.get(p.legacyKey) ?? 0) > 0 ||
      unreadableStockProductKeys.has(p.legacyKey);
    const lotCount = lotCountByProductKey.get(p.legacyKey) ?? 0;

    // Product selection rule (sections 4.3 & 5.1)
    let defaultSelected = true;
    let inactiveGroup: InactiveGroupReason = null;
    if (bundle.source.kind === 'sql-layout-a' && p.hasSalesHistory) {
      if (!hasPositiveStock && wp.qtySold12m <= 0) {
        defaultSelected = false;
        inactiveGroup = 'not_sold_12m_no_stock';
      }
    } else if (bundle.source.kind === 'xlsx-layout-a') {
      if (!hasPositiveStock) {
        defaultSelected = false;
        inactiveGroup = 'out_of_stock';
      }
    }

    const blockingIssues: ProductBlockingIssue[] = [];
    if (p.sellPriceUgx === null || p.sellPriceUgx <= 0) {
      blockingIssues.push('no_selling_price');
    }
    if (resolvedCat.needsChoice || resolvedCat.kind === null) {
      blockingIssues.push('category_not_chosen');
    }
    if (wp.sameNameDiffPrice) {
      blockingIssues.push('same_name_different_price');
    }
    if (ambiguousExisting) {
      blockingIssues.push('ambiguous_existing_match');
    }

    const softNotes = new Set<ProductSoftNote>(p.flags);
    if (hasPackPattern(p.brandName)) {
      softNotes.add('check_selling_unit');
    }
    if (
      p.wholesalePriceUgx !== null &&
      p.sellPriceUgx !== null &&
      p.wholesalePriceUgx > p.sellPriceUgx
    ) {
      softNotes.add('wholesale_higher_than_retail');
    }
    if (wp.mergedCount > 1) {
      softNotes.add('merged_duplicates');
    }
    if (matchedExisting) {
      softNotes.add('already_in_dawatill');
    }

    const cleaned: CleanedProduct = {
      productId,
      legacyKey: p.legacyKey,
      mergedLegacyKeys: wp.mergedKeys,
      sno: p.sno ?? null,
      brandName: p.brandName,
      suggestedName: wp.suggestedName,
      genericName: cleanedGen,
      matchedGenericId,
      newGenericId,
      strength: p.strength,
      rawCategory: rawCat,
      kind: resolvedCat.kind,
      dosageForm: resolvedCat.dosageForm,
      sellingUnit: cleanDisplayText(p.sellingUnit) || 'Each',
      sellPriceUgx: p.sellPriceUgx,
      sellPriceIssue: p.sellPriceIssue ?? null,
      wholesalePriceUgx: p.wholesalePriceUgx,
      barcode: p.barcode,
      shelf: p.shelf,
      lastSoldAt: wp.lastSoldAt,
      qtySold12m: wp.qtySold12m,
      totalStockQty,
      lotCount,
      mergedCount: wp.mergedCount,
      alreadyInDawaTill: Boolean(matchedExisting),
      existingProductId: matchedExisting?.id ?? null,
      matchedBy,
      defaultSelected,
      inactiveGroup,
      blockingIssues,
      softNotes: [...softNotes],
    };

    cleanedProducts.push(cleaned);
    cleanedProductByKey.set(p.legacyKey, cleaned);
  }

  // Step 3b (MUST #2 + SHOULD #2): Ensure EVERY CleanedProduct has a unique `productId`.
  // If multiple products claimed the same existing product ID:
  // - If `existingRef.sellPriceUgx` uniquely matches one variant's price, that single variant keeps
  //   the existing match and losers become new `prd_mv_` products.
  // - If there is NO unique winner, every member gets its own unique deterministic `prd_mv_` ID,
  //   keeps `existingProductId` as a candidate hint for the UI, and gets `ambiguous_existing_match`
  //   so they never slip in silently as new duplicates next to the existing product.
  const byProductId = new Map<string, CleanedProduct[]>();
  for (const cp of cleanedProducts) {
    const list = byProductId.get(cp.productId);
    if (list) list.push(cp);
    else byProductId.set(cp.productId, [cp]);
  }

  const usedIds = new Set<string>(byProductId.keys());
  for (const [sharedId, group] of byProductId) {
    if (group.length <= 1) continue;
    const existingRef = existingProductById.get(sharedId);
    let winner: CleanedProduct | null = null;
    if (existingRef?.sellPriceUgx != null) {
      const priceMatches = group.filter((cp) => cp.sellPriceUgx === existingRef.sellPriceUgx);
      if (priceMatches.length === 1) {
        winner = priceMatches[0] ?? null;
      }
    }

    let variantSeq = 0;
    for (const cp of group) {
      if (cp === winner) continue;
      variantSeq += 1;
      let candidateId = await moveInProductId(cp.legacyKey);
      if (candidateId === sharedId || usedIds.has(candidateId)) {
        candidateId = await moveInProductId(
          `${cp.legacyKey}|price|${String(cp.sellPriceUgx ?? 'null')}|${String(variantSeq)}`,
        );
      }
      usedIds.add(candidateId);
      cp.productId = candidateId;
      cp.alreadyInDawaTill = false;
      cp.matchedBy = null;
      cp.softNotes = cp.softNotes.filter((n) => n !== 'already_in_dawatill');

      if (winner === null && existingRef) {
        // Keep existingProductId as candidate hint and block so the owner resolves it
        cp.existingProductId = sharedId;
        if (!cp.blockingIssues.includes('ambiguous_existing_match')) {
          cp.blockingIssues.push('ambiguous_existing_match');
        }
      } else {
        cp.existingProductId = null;
      }
    }
  }

  // Step 3c (SHOULD #1): Detect barcode conflicts (`product_barcodes.code` is UNIQUE).
  // Flag any cleaned product whose barcode belongs to an existing product it isn't matched to,
  // or is shared by another cleaned product in the same import.
  const cleanedByBarcode = new Map<string, CleanedProduct[]>();
  for (const cp of cleanedProducts) {
    const code = cp.barcode?.trim();
    if (!code) continue;
    const list = cleanedByBarcode.get(code);
    if (list) list.push(cp);
    else cleanedByBarcode.set(code, [cp]);
  }
  for (const cp of cleanedProducts) {
    const code = cp.barcode?.trim();
    if (!code) continue;
    const existingOwner = existingProductByBarcode.get(code);
    const conflictWithExisting =
      existingOwner !== undefined && (!cp.alreadyInDawaTill || existingOwner.id !== cp.productId);
    const conflictWithPeer = (cleanedByBarcode.get(code)?.length ?? 0) > 1;
    if (
      (conflictWithExisting || conflictWithPeer) &&
      !cp.blockingIssues.includes('barcode_conflict')
    ) {
      cp.blockingIssues.push('barcode_conflict');
    }
  }

  // Build final existing-stock map from confirmed existing matches only (not unresolved hints)
  const existingStockByProductId = new Map<string, number>();
  for (const cp of cleanedProducts) {
    if (cp.alreadyInDawaTill && cp.existingProductId) {
      const ref = existingProductById.get(cp.existingProductId);
      if (ref && (ref.stockOnHandBase ?? 0) > 0) {
        existingStockByProductId.set(cp.productId, ref.stockOnHandBase ?? 0);
      }
    }
  }

  // Step 4: Build cleaned lots with content-based `lotKey`
  const cleanedLots: CleanedLot[] = [];
  const seenLotContentKeys = new Map<string, number>();

  for (const bucket of mergedLotBuckets) {
    const prod = bucket.legacyProductKey
      ? (cleanedProductByKey.get(bucket.legacyProductKey) ?? null)
      : null;

    const totalWholeQty = Math.floor(bucket.exactQtySum);
    const weighted = weightedAverageCostUgx(bucket.parts);
    const alreadyHasStock = prod ? (existingStockByProductId.get(prod.productId) ?? 0) > 0 : false;

    const blockingIssues: LotBlockingIssue[] = [];
    const softNotes = new Set<LotSoftNote>(bucket.flags);

    if (!prod) {
      blockingIssues.push('unlinked_stock');
    } else if (!bucket.expiryDate && prod.kind === 'medicine') {
      blockingIssues.push('no_expiry_medicine');
    }
    if (bucket.fractionalQuantity) {
      blockingIssues.push('fractional_quantity');
    }
    if (bucket.unreadableQuantity) {
      blockingIssues.push('unreadable_quantity');
    }

    if (bucket.expiryRepaired) {
      softNotes.add('expiry_repaired');
    }
    if (asOfDate && bucket.expiryDate && bucket.expiryDate < asOfDate) {
      softNotes.add('expired_already');
    }
    if (alreadyHasStock) {
      softNotes.add('already_has_stock');
    }

    const defaultSelected = prod !== null && !alreadyHasStock && prod.defaultSelected;

    // Content-based deterministic key (no global position index)
    const baseLotKey = `${prod?.productId ?? `orphan:${bucket.orphanSno ?? '0'}`}|${(bucket.batchNo ?? '').toLowerCase()}|${bucket.expiryDate ?? ''}`;
    const occ = seenLotContentKeys.get(baseLotKey) ?? 0;
    seenLotContentKeys.set(baseLotKey, occ + 1);
    const lotKey = occ === 0 ? baseLotKey : `${baseLotKey}|${String(occ)}`;

    cleanedLots.push({
      lotKey,
      productId: prod?.productId ?? null,
      legacyProductKey: bucket.legacyProductKey,
      productName: prod?.brandName ?? `(Unlinked sno ${bucket.orphanSno ?? '0'})`,
      productKind: prod?.kind ?? null,
      orphanSno: bucket.orphanSno,
      batchNo: bucket.batchNo,
      expiryDate: bucket.expiryDate,
      expiryRaw: bucket.expiryRaw,
      expiryRepaired: bucket.expiryRepaired,
      expiryRepairNote: bucket.expiryRepairNote,
      quantity: totalWholeQty,
      exactQuantity: bucket.fractionalQuantity ? bucket.exactQtySum : null,
      fractionalQuantity: bucket.fractionalQuantity,
      unreadableQuantity: bucket.unreadableQuantity,
      quantityRaw: bucket.quantityRaw,
      costPerBaseUnitUgx: bucket.unreadableQuantity ? bucket.unitCostUgx : weighted.costUgx,
      costRawTotalExact: weighted.totalExact,
      shelf: bucket.shelf ?? prod?.shelf ?? null,
      supplierName: bucket.supplierName,
      alreadyHasStock,
      defaultSelected,
      blockingIssues,
      softNotes: [...softNotes],
    });
  }

  // Step 5: Build cleaned suppliers (deduped by normalised name)
  const seenSupplierKeys = new Set<string>();
  const cleanedSuppliers: CleanedSupplier[] = [];
  for (const s of bundle.suppliers) {
    const cleanName = cleanDisplayText(s.name);
    if (!cleanName) continue;
    const nk = normalizeNameKey(cleanName);
    if (!nk || seenSupplierKeys.has(nk)) continue;
    seenSupplierKeys.add(nk);

    const matched = existingSupplierByKey.get(nk);
    const supplierId = matched ? matched.id : await moveInSupplierId(nk);
    cleanedSuppliers.push({
      supplierId,
      legacyKey: s.legacyKey,
      name: cleanName,
      phone: cleanDisplayText(s.phone) || null,
      email: cleanDisplayText(s.email) || null,
      address: cleanDisplayText(s.address) || null,
      contactPerson: cleanDisplayText(s.contactPerson) || null,
      tin: cleanDisplayText(s.tin) || null,
      alreadyInDawaTill: Boolean(matched),
      existingSupplierId: matched?.id ?? null,
      defaultSelected: !matched,
    });
  }

  // Step 6: Summary counts & valuation (consistent: needs-attention counts only SELECTED rows)
  const categories: CategoryMappingEntry[] = [...categoryStats.entries()]
    .map(([key, v]) => ({
      rawCategory: v.rawCategory,
      key,
      productCount: v.count,
      kind: v.kind,
      dosageForm: v.dosageForm,
      needsChoice: v.needsChoice,
    }))
    .sort((a, b) => b.productCount - a.productCount || a.rawCategory.localeCompare(b.rawCategory));

  let selectedProducts = 0;
  let inactiveProducts = 0;
  let productsNeedingAttention = 0;
  for (const p of cleanedProducts) {
    if (p.defaultSelected) selectedProducts += 1;
    if (p.inactiveGroup !== null) inactiveProducts += 1;
    if (p.defaultSelected && p.blockingIssues.length > 0) productsNeedingAttention += 1;
  }

  let selectedLots = 0;
  let unlinkedLots = 0;
  let lotsNeedingAttention = 0;
  let totalStockValueExactUgx = 0;
  let totalStockValueRoundedUgx = 0;
  for (const l of cleanedLots) {
    if (l.productId === null) unlinkedLots += 1;
    if (l.defaultSelected) {
      selectedLots += 1;
      totalStockValueExactUgx += l.costRawTotalExact;
      totalStockValueRoundedUgx += l.quantity * l.costPerBaseUnitUgx;
      if (l.blockingIssues.length > 0) lotsNeedingAttention += 1;
    }
  }

  const negProductKeys = new Set(
    bundle.negativeStock.map((n) => n.legacyProductKey ?? n.productName),
  );

  const summary: MoveInReviewSummary = {
    totalProducts: cleanedProducts.length,
    selectedProducts,
    inactiveProducts,
    productsNeedingAttention,
    mergedDuplicateGroups,
    totalLots: cleanedLots.length,
    selectedLots,
    unlinkedLots,
    lotsNeedingAttention,
    negativeStockRows: bundle.negativeStock.length,
    negativeStockProducts: negProductKeys.size,
    zeroStockRows: bundle.zeroStockRowCount,
    blankStockRows: bundle.blankStockRowCount,
    unreadableQuantityRows: bundle.lots.filter((l) => l.quantityUnreadable).length,
    totalStockValueExactUgx,
    totalStockValueRoundedUgx,
    totalSuppliers: cleanedSuppliers.length,
    newSuppliers: cleanedSuppliers.filter((s) => !s.alreadyInDawaTill).length,
    existingSuppliers: cleanedSuppliers.filter((s) => s.alreadyInDawaTill).length,
  };

  return {
    source: bundle.source,
    categories,
    products: cleanedProducts,
    lots: cleanedLots,
    suppliers: cleanedSuppliers,
    negativeStock: bundle.negativeStock,
    zeroStockRowCount: bundle.zeroStockRowCount,
    blankStockRowCount: bundle.blankStockRowCount,
    wholesaleCredit12m: bundle.wholesaleCredit12m,
    warnings: bundle.warnings,
    summary,
  };
}

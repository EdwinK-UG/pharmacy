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
  // Guard short strings so unrelated 3-letter words don't falsely collide.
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
  /** Trimmed raw category label (display). */
  rawCategory: string;
  /** Lowercase trimmed key. */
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

  // Exact Layout A table (section 5.1)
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
      // Standard dosage forms from spreadsheet template (e.g. Inhaler, Gel, Sachet, Solution, Suppository, Patch)
      const mappedForm = mapDosageForm(trimmed);
      if (mappedForm) {
        return { kind: 'medicine', dosageForm: mappedForm, needsChoice: false };
      }
      return { kind: null, dosageForm: null, needsChoice: true };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Existing DawaTill catalogue context (for matching without touching DB in ingest)
// ---------------------------------------------------------------------------------------------

export interface ExistingProductRef {
  id: string;
  brandName: string;
  strength?: string | null;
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
// Review model (cleaned bundle ready for UI review & core planner)
// ---------------------------------------------------------------------------------------------

export type ProductBlockingIssue =
  | 'no_selling_price'
  | 'category_not_chosen'
  | 'same_name_different_price';

export type ProductSoftNote = LegacyProductFlag | 'merged_duplicates' | 'already_in_dawatill';

export type LotBlockingIssue = 'unlinked_stock' | 'no_expiry_medicine';

export type LotSoftNote = LegacyLotFlag | 'already_has_stock';

export type InactiveGroupReason = 'not_sold_12m_no_stock' | 'out_of_stock' | null;

export interface CleanedProduct {
  productId: string;
  legacyKey: string;
  mergedLegacyKeys: string[];
  sno: string | null;
  brandName: string;
  /** Suggested disambiguated name when `same_name_different_price` applies (e.g. `"Name (2)"`). */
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
  /** Default selection state per section 4.3 & 5.1. */
  defaultSelected: boolean;
  inactiveGroup: InactiveGroupReason;
  blockingIssues: ProductBlockingIssue[];
  softNotes: ProductSoftNote[];
}

export interface CleanedLot {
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
  lotsNeedingAttention: number;
  negativeStockRows: number;
  negativeStockProducts: number;
  zeroStockRows: number;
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
  wholesaleCredit12m: MoveInBundle['wholesaleCredit12m'];
  warnings: MoveInBundle['warnings'];
  summary: MoveInReviewSummary;
}

// ---------------------------------------------------------------------------------------------
// Main cleaning pipeline
// ---------------------------------------------------------------------------------------------

/**
 * Turns a raw `MoveInBundle` into a deterministic, review-ready `CleanedMoveIn`:
 * 1. Deduplicates products with the same normalised name + sell price (merging their lots).
 * 2. Flags products with the same normalised name + different sell price (`Name (2)`).
 * 3. Resolves category -> (kind, dosageForm) via defaults + optional overrides.
 * 4. Matches existing DawaTill generics, products (barcode first, then name+strength), and suppliers.
 * 5. Merges lots sharing (product, batchNo, expiryDate) with quantity-weighted rounded cost.
 * 6. Computes blocking issues, soft notes, default selection, and exact/rounded stock totals.
 */
export async function cleanMoveInBundle(
  bundle: MoveInBundle,
  options: CleanMoveInOptions = {},
): Promise<CleanedMoveIn> {
  const existing = options.existing ?? {};
  const categoryOverrides = options.categoryOverrides ?? {};
  const asOfDate = bundle.source.asOf.slice(0, 10);

  // Build existing lookup indexes
  const existingProductByBarcode = new Map<string, ExistingProductRef>();
  const existingProductByNameStrength = new Map<string, ExistingProductRef>();
  const existingProductByName = new Map<string, ExistingProductRef>();
  for (const p of existing.products ?? []) {
    for (const bc of p.barcodes ?? []) {
      const code = bc.trim();
      if (code) existingProductByBarcode.set(code, p);
    }
    const nk = normalizeNameKey(p.brandName);
    if (nk) {
      if (!existingProductByName.has(nk)) existingProductByName.set(nk, p);
      if (p.strength) {
        const sk = `${nk}|${normalizeNameKey(p.strength)}`;
        if (!existingProductByNameStrength.has(sk)) existingProductByNameStrength.set(sk, p);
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
    // Sub-group by sellPriceUgx (null treated as 'null')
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
  // (productKey, normalizedBatchNo, expiryDate).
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
    flags: Set<LegacyLotFlag>;
    parts: Array<{ quantity: number; exactCost: number }>;
  }

  const mergedLotBuckets: LotMergeBucket[] = [];
  const lotBucketByKey = new Map<string, LotMergeBucket>();

  for (const lot of bundle.lots) {
    if (lot.quantity <= 0) continue;
    const remappedProductKey = lot.legacyProductKey
      ? (legacyKeyToPrimaryKey.get(lot.legacyProductKey) ?? lot.legacyProductKey)
      : null;

    const batchKey = (lot.batchNo ?? '').trim().toLowerCase();
    const expiryKey = lot.expiryDate ?? '';
    const exactUnitCost = lot.quantity > 0 ? lot.costRawTotalExact / lot.quantity : 0;

    // Only merge lots that belong to a product (orphan lots stay distinct so owner can link each).
    if (remappedProductKey !== null) {
      const mergeKey = `${remappedProductKey}|${batchKey}|${expiryKey}`;
      const existingBucket = lotBucketByKey.get(mergeKey);
      if (existingBucket) {
        existingBucket.parts.push({ quantity: lot.quantity, exactCost: exactUnitCost });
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
        flags: new Set(lot.flags),
        parts: [{ quantity: lot.quantity, exactCost: exactUnitCost }],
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
        flags: new Set(lot.flags),
        parts: [{ quantity: lot.quantity, exactCost: exactUnitCost }],
      });
    }
  }

  // Pre-compute stock quantities per primary product key
  const stockQtyByProductKey = new Map<string, number>();
  const lotCountByProductKey = new Map<string, number>();
  for (const bucket of mergedLotBuckets) {
    if (!bucket.legacyProductKey) continue;
    const qty = bucket.parts.reduce((s, x) => s + x.quantity, 0);
    stockQtyByProductKey.set(
      bucket.legacyProductKey,
      (stockQtyByProductKey.get(bucket.legacyProductKey) ?? 0) + qty,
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
  const existingStockByProductId = new Map<string, number>();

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

    // Match existing DawaTill product: barcode first, then normalised name (+ strength)
    let matchedExisting: ExistingProductRef | undefined;
    let matchedBy: 'barcode' | 'name' | null = null;
    if (p.barcode) {
      matchedExisting = existingProductByBarcode.get(p.barcode.trim());
      if (matchedExisting) matchedBy = 'barcode';
    }
    if (!matchedExisting) {
      const nk = normalizeNameKey(p.brandName);
      if (p.strength) {
        matchedExisting = existingProductByNameStrength.get(
          `${nk}|${normalizeNameKey(p.strength)}`,
        );
      }
      if (!matchedExisting) {
        matchedExisting = existingProductByName.get(nk);
      }
      if (matchedExisting) matchedBy = 'name';
    }

    const productId = matchedExisting ? matchedExisting.id : await moveInProductId(p.legacyKey);
    if (matchedExisting && (matchedExisting.stockOnHandBase ?? 0) > 0) {
      existingStockByProductId.set(productId, matchedExisting.stockOnHandBase ?? 0);
    }

    // Match or prepare generic (medicines or unknown kind with generic text)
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

    const totalStockQty = stockQtyByProductKey.get(p.legacyKey) ?? 0;
    const lotCount = lotCountByProductKey.get(p.legacyKey) ?? 0;

    // Product selection rule (sections 4.3 & 5.1)
    let defaultSelected = true;
    let inactiveGroup: InactiveGroupReason = null;
    if (bundle.source.kind === 'sql-layout-a' && p.hasSalesHistory) {
      if (totalStockQty <= 0 && wp.qtySold12m <= 0) {
        defaultSelected = false;
        inactiveGroup = 'not_sold_12m_no_stock';
      }
    } else if (bundle.source.kind === 'xlsx-layout-a') {
      if (totalStockQty <= 0) {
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

  // Step 4: Build cleaned lots
  const cleanedLots: CleanedLot[] = [];
  let lotIdx = 0;
  for (const bucket of mergedLotBuckets) {
    lotIdx += 1;
    const prod = bucket.legacyProductKey
      ? (cleanedProductByKey.get(bucket.legacyProductKey) ?? null)
      : null;

    const totalQty = bucket.parts.reduce((s, x) => s + x.quantity, 0);
    const weighted = weightedAverageCostUgx(bucket.parts);
    const alreadyHasStock = prod ? (existingStockByProductId.get(prod.productId) ?? 0) > 0 : false;

    const blockingIssues: LotBlockingIssue[] = [];
    const softNotes = new Set<LotSoftNote>(bucket.flags);

    if (!prod) {
      blockingIssues.push('unlinked_stock');
    } else if (!bucket.expiryDate && prod.kind === 'medicine') {
      blockingIssues.push('no_expiry_medicine');
    }

    if (bucket.expiryRepaired) {
      softNotes.add('expiry_repaired');
    }
    if (bucket.expiryDate && bucket.expiryDate < asOfDate) {
      softNotes.add('expired_already');
    }
    if (alreadyHasStock) {
      softNotes.add('already_has_stock');
    }

    // Default selection: orphan lots and products that already have stock in DawaTill are unticked.
    const defaultSelected = prod !== null && !alreadyHasStock && prod.defaultSelected;

    cleanedLots.push({
      lotKey: `${prod?.productId ?? 'orphan'}|${(bucket.batchNo ?? '').toLowerCase()}|${bucket.expiryDate ?? ''}|${String(lotIdx)}`,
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
      quantity: totalQty,
      costPerBaseUnitUgx: weighted.costUgx,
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

  // Step 6: Summary counts & valuation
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
    }
    if (l.blockingIssues.length > 0) lotsNeedingAttention += 1;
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
    wholesaleCredit12m: bundle.wholesaleCredit12m,
    warnings: bundle.warnings,
    summary,
  };
}

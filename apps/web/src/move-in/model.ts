import type {
  LedgerOpPayloadMap,
  MoveInFailure,
  MoveInLotInput,
  MoveInPlan,
  MoveInPlanInput,
  MoveInProductInput,
  MoveInRunResult,
  MoveInSupplierInput,
  ProductKind,
} from '@dawa/core';
import {
  cleanDisplayText,
  MAX_UNIT_PRICE_UGX,
  normalizeLegacyExpiry,
  normalizeNameKey,
  type CategoryOverride,
  type CleanedLot,
  type CleanedMoveIn,
  type CleanedProduct,
  type LotBlockingIssue,
  type MoveInColumnMap,
  type ProductBlockingIssue,
} from '@dawa/ingest/legacy';
import type { LastBackups } from '../backup/actions.js';

export const BACKUP_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

const COLUMN_MAP_STORAGE_KEY = 'dawa.moveIn.columnMaps.v1';
const PROGRESS_NOTE_STORAGE_KEY = 'dawa.moveIn.progress.v1';
const MAX_SAVED_COLUMN_MAPS = 20;

// ---------------------------------------------------------------------------------------------
// Access & backup gates (Section 2)
// ---------------------------------------------------------------------------------------------

export function hasRecentFileBackup(
  lastFileBackupAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!lastFileBackupAt) return false;
  const parsed = Date.parse(lastFileBackupAt);
  if (!Number.isFinite(parsed)) return false;
  const age = nowMs - parsed;
  return age >= -60_000 && age <= BACKUP_MAX_AGE_MS;
}

export interface MoveInGateInput {
  isOwner: boolean;
  canManageSettings: boolean;
  isTestBuild: boolean;
  lastFileBackupAt: string | null | undefined;
  backedUpNow: boolean;
  nowMs?: number;
}

export function canProceedPastBackupGate(input: MoveInGateInput): boolean {
  if (!input.isOwner || !input.canManageSettings) return false;
  if (input.isTestBuild) return true;
  return input.backedUpNow || hasRecentFileBackup(input.lastFileBackupAt, input.nowMs);
}

/** What the backup box on the first step shows. */
export type BackupGateView = 'checking' | 'recent_backup' | 'back_up_now' | 'set_up_keys';

/**
 * Until the last backup time has been read, the box only says it is checking: offering "Back up
 * now" (or key setup) for that moment would ask for a backup that may already exist, and the
 * button would vanish under the user's finger once the read lands.
 */
export function backupGateView(input: {
  lastBackupsRead: boolean;
  lastFileBackupAt: string | null | undefined;
  backedUpNow: boolean;
  keysReady: boolean;
  nowMs?: number;
}): BackupGateView {
  if (!input.lastBackupsRead) return 'checking';
  if (input.backedUpNow || hasRecentFileBackup(input.lastFileBackupAt, input.nowMs)) {
    return 'recent_backup';
  }
  return input.keysReady ? 'back_up_now' : 'set_up_keys';
}

/**
 * The last backup times for the gate, or none when they cannot be read. A failed read must still
 * end "checking": the box would otherwise keep checking, with no "Back up now" and Continue
 * disabled, and the owner would be stuck. With none, they are offered a backup now.
 */
export async function readLastBackupsOrNone(
  read: () => Promise<LastBackups>,
): Promise<LastBackups> {
  try {
    return await read();
  } catch {
    return { file: null, gdrive: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Local column-mapping memory (header signature -> column indices only; zero file data)
// ---------------------------------------------------------------------------------------------

export function headerSignature(headers: readonly string[]): string {
  return headers.map((h) => h.trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
}

interface StoredColumnMapEntry {
  sig: string;
  map: MoveInColumnMap;
  savedAt: string;
}

export function loadSavedColumnMapping(
  headers: readonly string[],
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): MoveInColumnMap | null {
  if (!storage || headers.length === 0) return null;
  try {
    const raw = storage.getItem(COLUMN_MAP_STORAGE_KEY);
    if (!raw) return null;
    const entries = JSON.parse(raw) as StoredColumnMapEntry[];
    if (!Array.isArray(entries)) return null;
    const sig = headerSignature(headers);
    const hit = entries.find((e) => e && e.sig === sig);
    return hit ? hit.map : null;
  } catch {
    return null;
  }
}

export function saveColumnMapping(
  headers: readonly string[],
  map: MoveInColumnMap,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage || headers.length === 0) return;
  try {
    const sig = headerSignature(headers);
    let entries: StoredColumnMapEntry[] = [];
    const raw = storage.getItem(COLUMN_MAP_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredColumnMapEntry[];
      if (Array.isArray(parsed)) entries = parsed.filter((e) => e && e.sig !== sig);
    }
    entries.unshift({ sig, map, savedAt: new Date().toISOString() });
    if (entries.length > MAX_SAVED_COLUMN_MAPS) entries = entries.slice(0, MAX_SAVED_COLUMN_MAPS);
    storage.setItem(COLUMN_MAP_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

// ---------------------------------------------------------------------------------------------
// Crash-safe progress note (hash + counts only, never file content)
// ---------------------------------------------------------------------------------------------

export interface MoveInProgressNote {
  fileSha256: string;
  completedCommands: number;
  totalCommands: number;
  updatedAt: string;
}

export function loadMoveInProgressNote(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): MoveInProgressNote | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PROGRESS_NOTE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MoveInProgressNote;
    if (!parsed || typeof parsed.fileSha256 !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveMoveInProgressNote(
  note: MoveInProgressNote,
  storage: Pick<Storage, 'setItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(PROGRESS_NOTE_STORAGE_KEY, JSON.stringify(note));
  } catch {
    // Ignore storage failures.
  }
}

export function clearMoveInProgressNote(
  storage: Pick<Storage, 'removeItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.removeItem(PROGRESS_NOTE_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

// ---------------------------------------------------------------------------------------------
// Review state & inline edits
// ---------------------------------------------------------------------------------------------

export interface ProductRowEdit {
  brandName?: string;
  sellPriceUgx?: number | null;
  barcode?: string | null;
  updatePriceFromFile?: boolean;
  acknowledgedDuplicate?: boolean;
}

export interface LotRowEdit {
  productId?: string | null;
  expiryDate?: string | null;
  quantity?: number | null;
  overrideAlreadyHasStock?: boolean;
}

export interface MoveInReviewState {
  selectedProducts: Record<string, boolean>;
  selectedLots: Record<string, boolean>;
  selectedSuppliers: Record<string, boolean>;
  includeInactive: boolean;
  categoryOverrides: Record<string, CategoryOverride>;
  productEdits: Record<string, ProductRowEdit>;
  lotEdits: Record<string, LotRowEdit>;
  guardRefusals: Record<string, string>;
  wholesalePriceListMode: 'new' | 'existing';
  selectedWholesalePriceListId: string | null;
}

export function createInitialReviewState(
  cleaned: CleanedMoveIn,
  existingWholesalePriceListId: string | null = null,
): MoveInReviewState {
  const selectedProducts: Record<string, boolean> = {};
  for (const p of cleaned.products) {
    selectedProducts[p.productId] = p.defaultSelected;
  }
  const selectedLots: Record<string, boolean> = {};
  for (const l of cleaned.lots) {
    selectedLots[l.lotKey] = l.defaultSelected;
  }
  const selectedSuppliers: Record<string, boolean> = {};
  for (const s of cleaned.suppliers) {
    selectedSuppliers[s.supplierId] = s.defaultSelected;
  }
  return {
    selectedProducts,
    selectedLots,
    selectedSuppliers,
    includeInactive: false,
    categoryOverrides: {},
    productEdits: {},
    lotEdits: {},
    guardRefusals: {},
    wholesalePriceListMode: existingWholesalePriceListId ? 'existing' : 'new',
    selectedWholesalePriceListId: existingWholesalePriceListId,
  };
}

/**
 * Preserves user ticks and inline edits when `cleanMoveInBundle` is re-run after changing category
 * overrides.
 */
export function mergeReviewStateAfterReclean(
  prev: MoveInReviewState,
  cleaned: CleanedMoveIn,
): MoveInReviewState {
  const selectedProducts: Record<string, boolean> = {};
  for (const p of cleaned.products) {
    selectedProducts[p.productId] = prev.selectedProducts[p.productId] ?? p.defaultSelected;
  }
  const selectedLots: Record<string, boolean> = {};
  for (const l of cleaned.lots) {
    selectedLots[l.lotKey] = prev.selectedLots[l.lotKey] ?? l.defaultSelected;
  }
  const selectedSuppliers: Record<string, boolean> = {};
  for (const s of cleaned.suppliers) {
    selectedSuppliers[s.supplierId] = prev.selectedSuppliers[s.supplierId] ?? s.defaultSelected;
  }
  return {
    ...prev,
    selectedProducts,
    selectedLots,
    selectedSuppliers,
  };
}

// ---------------------------------------------------------------------------------------------
// Live issue evaluation & Needs-attention grouping
// ---------------------------------------------------------------------------------------------

export type NeedsAttentionGroupKey =
  | 'no_selling_price'
  | 'unlinked_stock'
  | 'no_expiry_medicine'
  | 'category_not_chosen'
  | 'same_name_different_price'
  | 'ambiguous_existing_match'
  | 'barcode_conflict'
  | 'fractional_quantity'
  | 'unreadable_quantity'
  | 'guard_refused';

export interface NeedsAttentionGroup {
  key: NeedsAttentionGroupKey;
  label: string;
  target: 'product' | 'lot' | 'mixed';
  productIds: string[];
  lotKeys: string[];
  /**
   * Rows of this group already fixed in this review (a quantity or price typed). They stay in the
   * list, in place and ticked, so the box being typed in never moves under the cursor: otherwise
   * the first keystroke ("1") makes the row valid, it leaves, and the next keystroke lands in the
   * row below (PR #170 review). They do not count and do not hold the move-in.
   */
  resolvedIds: string[];
  /** Rows still to fix. */
  count: number;
}

export const NEEDS_ATTENTION_LABELS: Record<NeedsAttentionGroupKey, string> = {
  no_selling_price: 'No selling price',
  unlinked_stock: 'Stock not linked to a product',
  no_expiry_medicine: 'No expiry (medicine)',
  category_not_chosen: 'Category not chosen',
  same_name_different_price: 'Same name, different price',
  ambiguous_existing_match: 'Matches existing product — check',
  barcode_conflict: 'Duplicate barcode',
  fractional_quantity: 'Quantity is not a whole number',
  unreadable_quantity: 'Quantity could not be read',
  guard_refused: 'Refused during check run',
};

export function effectiveProductBrandName(p: CleanedProduct, state: MoveInReviewState): string {
  const edit = state.productEdits[p.productId];
  if (edit?.brandName !== undefined) {
    const cleaned = cleanDisplayText(edit.brandName);
    if (cleaned) return cleaned;
  }
  if (
    p.blockingIssues.includes('same_name_different_price') &&
    p.suggestedName &&
    edit?.acknowledgedDuplicate
  ) {
    return p.suggestedName;
  }
  return p.brandName;
}

export function effectiveProductSellPrice(
  p: CleanedProduct,
  state: MoveInReviewState,
): number | null {
  const edit = state.productEdits[p.productId];
  if (edit && edit.sellPriceUgx !== undefined) return edit.sellPriceUgx;
  return p.sellPriceUgx;
}

export function effectiveProductBarcode(
  p: CleanedProduct,
  state: MoveInReviewState,
): string | null {
  const edit = state.productEdits[p.productId];
  if (edit && edit.barcode !== undefined) {
    const trimmed = edit.barcode ? edit.barcode.trim() : '';
    return trimmed || null;
  }
  return p.barcode;
}

export function effectiveProductKind(
  p: CleanedProduct,
  state: MoveInReviewState,
): ProductKind | null {
  const catKey = cleanDisplayText(p.rawCategory).toLowerCase();
  const override = state.categoryOverrides[catKey];
  if (override) return override.kind;
  return p.kind;
}

export function effectiveLotProductId(l: CleanedLot, state: MoveInReviewState): string | null {
  const edit = state.lotEdits[l.lotKey];
  if (edit && edit.productId !== undefined) return edit.productId;
  return l.productId;
}

export function effectiveLotExpiry(l: CleanedLot, state: MoveInReviewState): string | null {
  const edit = state.lotEdits[l.lotKey];
  if (edit && edit.expiryDate !== undefined) return edit.expiryDate;
  return l.expiryDate;
}

export function effectiveLotQuantity(l: CleanedLot, state: MoveInReviewState): number | null {
  const edit = state.lotEdits[l.lotKey];
  if (edit && edit.quantity !== undefined) return edit.quantity;
  // A quantity that is not a whole number, or could not be read at all, waits for the owner.
  return l.fractionalQuantity || l.unreadableQuantity ? null : l.quantity;
}

/**
 * The review summary's plain-words line for stock rows whose quantity could not be read
 * (review R5-M1), or null when there are none.
 */
export function readProblemsText(summary: { unreadableQuantityRows: number }): string | null {
  const n = summary.unreadableQuantityRows;
  if (n <= 0) return null;
  return n === 1
    ? '1 row could not be read: type the quantity, or leave it out.'
    : `${String(n)} rows could not be read: type the quantity, or leave them out.`;
}

/**
 * How many stock rows were left out because they hold no stock: a quantity of 0, or an empty
 * quantity cell. Null when there are none. Shown on the review so the owner sees why fewer
 * batches come in than the file has rows.
 */
export function noStockRowsText(summary: {
  zeroStockRows: number;
  blankStockRows: number;
}): string | null {
  const zero = Math.max(0, summary.zeroStockRows);
  const blank = Math.max(0, summary.blankStockRows);
  const n = zero + blank;
  if (n <= 0) return null;
  const rows =
    n === 1 ? '1 row with no stock left out' : `${String(n)} rows with no stock left out`;
  if (zero > 0 && blank > 0) {
    return `${rows} (${String(zero)} with quantity 0, ${String(blank)} with no quantity)`;
  }
  return `${rows} (${zero > 0 ? 'quantity 0' : 'no quantity'})`;
}

function isValidIsoExpiry(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const res = normalizeLegacyExpiry(trimmed);
  return res.isoDate === trimmed;
}

export interface EvaluatedReview {
  productIssues: Map<string, NeedsAttentionGroupKey[]>;
  lotIssues: Map<string, NeedsAttentionGroupKey[]>;
  groups: NeedsAttentionGroup[];
  /** Products that are ticked and will be created or updated. */
  productsToBring: number;
  /** Products that are ticked, already in DawaTill, and unchanged (no price update). */
  productsAlreadyInDawaTillUnchanged: number;
  /** Products that are unticked. */
  productsLeftOut: number;
  /** Products in the inactive group that are currently unticked. */
  inactiveProductsLeftOut: number;
  /** Ticked products with >= 1 unresolved blocking issue. */
  productsNeedingAttention: number;
  /** Ticked lots whose target product is active (ticked or already in DawaTill). */
  lotsToBring: number;
  /** Ticked lots with >= 1 unresolved blocking issue. */
  lotsNeedingAttention: number;
  /** Ticked suppliers that are new (not already in DawaTill). */
  suppliersToBring: number;
  /** Total cost value (whole UGX) of `lotsToBring`. */
  totalStockValueUgx: number;
  /** Total cost value (before rounding) of `lotsToBring`. */
  totalStockValueExactUgx: number;
  /** True ONLY while a ticked product or ticked lot still has a blocking issue. */
  isBlocked: boolean;
}

function isUsableSellPrice(price: number | null | undefined): boolean {
  return (
    price !== null &&
    price !== undefined &&
    Number.isInteger(price) &&
    price > 0 &&
    price <= MAX_UNIT_PRICE_UGX
  );
}

export function evaluateReview(cleaned: CleanedMoveIn, state: MoveInReviewState): EvaluatedReview {
  const productById = new Map<string, CleanedProduct>();
  for (const p of cleaned.products) productById.set(p.productId, p);

  // Build effective barcode counts across ticked products to detect live conflicts.
  const barcodeCounts = new Map<string, number>();
  for (const p of cleaned.products) {
    if (!state.selectedProducts[p.productId]) continue;
    const bc = effectiveProductBarcode(p, state);
    if (!bc) continue;
    const key = bc.toLowerCase();
    barcodeCounts.set(key, (barcodeCounts.get(key) ?? 0) + 1);
  }

  // Build effective normalised name -> distinct prices across ticked products.
  const namePrices = new Map<string, Set<number>>();
  for (const p of cleaned.products) {
    if (!state.selectedProducts[p.productId]) continue;
    const key = `${normalizeNameKey(effectiveProductBrandName(p, state))}|${normalizeNameKey(p.strength ?? '')}`;
    const price = effectiveProductSellPrice(p, state);
    if (price !== null && price > 0) {
      let set = namePrices.get(key);
      if (!set) {
        set = new Set();
        namePrices.set(key, set);
      }
      set.add(price);
    }
  }

  const productIssues = new Map<string, NeedsAttentionGroupKey[]>();
  const lotIssues = new Map<string, NeedsAttentionGroupKey[]>();
  const groupBuckets = new Map<
    NeedsAttentionGroupKey,
    { productIds: string[]; lotKeys: string[]; resolved: string[] }
  >();
  const bucketFor = (issue: NeedsAttentionGroupKey) => {
    let bucket = groupBuckets.get(issue);
    if (!bucket) {
      bucket = { productIds: [], lotKeys: [], resolved: [] };
      groupBuckets.set(issue, bucket);
    }
    return bucket;
  };
  /** A row fixed in this review keeps its place in the group it came from, ticked. */
  const addResolvedProduct = (pid: string, issue: NeedsAttentionGroupKey) => {
    const bucket = bucketFor(issue);
    if (!bucket.productIds.includes(pid)) bucket.productIds.push(pid);
    if (!bucket.resolved.includes(pid)) bucket.resolved.push(pid);
  };
  const addResolvedLot = (lotKey: string, issue: NeedsAttentionGroupKey) => {
    const bucket = bucketFor(issue);
    if (!bucket.lotKeys.includes(lotKey)) bucket.lotKeys.push(lotKey);
    if (!bucket.resolved.includes(lotKey)) bucket.resolved.push(lotKey);
  };

  const addProductIssue = (pid: string, issue: NeedsAttentionGroupKey) => {
    let list = productIssues.get(pid);
    if (!list) {
      list = [];
      productIssues.set(pid, list);
    }
    if (!list.includes(issue)) list.push(issue);
    const bucket = bucketFor(issue);
    if (!bucket.productIds.includes(pid)) bucket.productIds.push(pid);
  };

  const addLotIssue = (lotKey: string, issue: NeedsAttentionGroupKey) => {
    let list = lotIssues.get(lotKey);
    if (!list) {
      list = [];
      lotIssues.set(lotKey, list);
    }
    if (!list.includes(issue)) list.push(issue);
    const bucket = bucketFor(issue);
    if (!bucket.lotKeys.includes(lotKey)) bucket.lotKeys.push(lotKey);
  };

  let productsToBring = 0;
  let productsAlreadyInDawaTillUnchanged = 0;
  let productsLeftOut = 0;
  let inactiveProductsLeftOut = 0;
  let productsNeedingAttention = 0;

  for (const p of cleaned.products) {
    const selected = Boolean(state.selectedProducts[p.productId]);
    if (!selected) {
      productsLeftOut++;
      if (p.inactiveGroup !== null) inactiveProductsLeftOut++;
      continue;
    }

    const edit = state.productEdits[p.productId];
    const price = effectiveProductSellPrice(p, state);
    const kind = effectiveProductKind(p, state);
    const bc = effectiveProductBarcode(p, state);
    const nameKey = `${normalizeNameKey(effectiveProductBrandName(p, state))}|${normalizeNameKey(p.strength ?? '')}`;

    // Existing product with no price update does not need a sell price or category choice unless modified.
    const willWriteProduct = !p.alreadyInDawaTill || Boolean(edit?.updatePriceFromFile);
    if (willWriteProduct) {
      productsToBring++;
    } else {
      productsAlreadyInDawaTillUnchanged++;
    }

    if (willWriteProduct) {
      if (!isUsableSellPrice(price)) {
        addProductIssue(p.productId, 'no_selling_price');
      } else if (!isUsableSellPrice(p.sellPriceUgx)) {
        addResolvedProduct(p.productId, 'no_selling_price');
      }
      if (!p.alreadyInDawaTill && kind === null) {
        addProductIssue(p.productId, 'category_not_chosen');
      }
    }

    if (
      p.blockingIssues.includes('same_name_different_price') &&
      !edit?.acknowledgedDuplicate &&
      (namePrices.get(nameKey)?.size ?? 0) > 1
    ) {
      addProductIssue(p.productId, 'same_name_different_price');
    }

    if (p.blockingIssues.includes('ambiguous_existing_match') && !edit?.acknowledgedDuplicate) {
      addProductIssue(p.productId, 'ambiguous_existing_match');
    }

    if (bc !== null) {
      const bcCount = barcodeCounts.get(bc.toLowerCase()) ?? 0;
      const unchangedConflictingOriginal =
        p.blockingIssues.includes('barcode_conflict') && edit?.barcode === undefined;
      if (bcCount > 1 || unchangedConflictingOriginal) {
        addProductIssue(p.productId, 'barcode_conflict');
      }
    }

    if (state.guardRefusals[p.productId]) {
      addProductIssue(p.productId, 'guard_refused');
    }

    if ((productIssues.get(p.productId)?.length ?? 0) > 0) {
      productsNeedingAttention++;
    }
  }

  let lotsToBring = 0;
  let lotsNeedingAttention = 0;
  let totalStockValueUgx = 0;
  let totalStockValueExactUgx = 0;

  for (const l of cleaned.lots) {
    const selected = Boolean(state.selectedLots[l.lotKey]);
    if (!selected) continue;

    const pid = effectiveLotProductId(l, state);
    if (!pid) {
      addLotIssue(l.lotKey, 'unlinked_stock');
      lotsNeedingAttention++;
      continue;
    }

    const prod = productById.get(pid);
    // If the lot's product was unticked (and does not already exist in DawaTill), skip the lot
    // so review counts match what will be written.
    if (prod && !state.selectedProducts[prod.productId] && !prod.alreadyInDawaTill) {
      continue;
    }

    const edit = state.lotEdits[l.lotKey];
    if (l.alreadyHasStock && !edit?.overrideAlreadyHasStock) {
      continue;
    }

    const qty = effectiveLotQuantity(l, state);
    // A row stays in the group it came from (its reason in the file), whatever has been typed so
    // far, so it never moves while the owner types in it (PR #170 review).
    const qtyGroup: NeedsAttentionGroupKey = l.unreadableQuantity
      ? 'unreadable_quantity'
      : 'fractional_quantity';
    if (qty === null || !Number.isInteger(qty) || qty <= 0) {
      addLotIssue(l.lotKey, qtyGroup);
    } else if (l.unreadableQuantity || l.fractionalQuantity) {
      addResolvedLot(l.lotKey, qtyGroup);
    }

    const prodKind = prod ? effectiveProductKind(prod, state) : l.productKind;
    const expiry = effectiveLotExpiry(l, state);
    if ((prodKind === 'medicine' || prodKind === null) && !isValidIsoExpiry(expiry)) {
      addLotIssue(l.lotKey, 'no_expiry_medicine');
    }

    if (state.guardRefusals[l.lotKey]) {
      addLotIssue(l.lotKey, 'guard_refused');
    }

    lotsToBring++;
    const safeQty = qty !== null && qty > 0 ? qty : l.quantity;
    totalStockValueUgx += safeQty * l.costPerBaseUnitUgx;
    totalStockValueExactUgx += l.costRawTotalExact;

    if ((lotIssues.get(l.lotKey)?.length ?? 0) > 0) {
      lotsNeedingAttention++;
    }
  }

  let suppliersToBring = 0;
  for (const s of cleaned.suppliers) {
    if (state.selectedSuppliers[s.supplierId] && !s.alreadyInDawaTill) {
      suppliersToBring++;
    }
  }

  const groupOrder: NeedsAttentionGroupKey[] = [
    'guard_refused',
    'category_not_chosen',
    'no_selling_price',
    'no_expiry_medicine',
    'unlinked_stock',
    'same_name_different_price',
    'ambiguous_existing_match',
    'barcode_conflict',
    'fractional_quantity',
    'unreadable_quantity',
  ];

  const groups: NeedsAttentionGroup[] = [];
  for (const key of groupOrder) {
    const b = groupBuckets.get(key);
    if (!b) continue;
    if (b.productIds.length + b.lotKeys.length === 0) continue;
    const count = b.productIds.length + b.lotKeys.length - b.resolved.length;
    const target: 'product' | 'lot' | 'mixed' =
      b.productIds.length > 0 && b.lotKeys.length > 0
        ? 'mixed'
        : b.productIds.length > 0
          ? 'product'
          : 'lot';
    groups.push({
      key,
      label: NEEDS_ATTENTION_LABELS[key],
      target,
      productIds: b.productIds,
      lotKeys: b.lotKeys,
      resolvedIds: b.resolved,
      count,
    });
  }

  return {
    productIssues,
    lotIssues,
    groups,
    productsToBring,
    productsAlreadyInDawaTillUnchanged,
    productsLeftOut,
    inactiveProductsLeftOut,
    productsNeedingAttention,
    lotsToBring,
    lotsNeedingAttention,
    suppliersToBring,
    totalStockValueUgx,
    totalStockValueExactUgx: Math.round(totalStockValueExactUgx),
    isBlocked: productsNeedingAttention > 0 || lotsNeedingAttention > 0,
  };
}

/** Unticks every product and/or lot in the given Needs-attention group. */
export function untickNeedsAttentionGroup(
  cleaned: CleanedMoveIn,
  state: MoveInReviewState,
  groupKey: NeedsAttentionGroupKey,
): MoveInReviewState {
  const evaluated = evaluateReview(cleaned, state);
  const group = evaluated.groups.find((g) => g.key === groupKey);
  if (!group) return state;

  const selectedProducts = { ...state.selectedProducts };
  const selectedLots = { ...state.selectedLots };
  // Rows already fixed in this review are kept.
  const fixed = new Set(group.resolvedIds);
  for (const pid of group.productIds) if (!fixed.has(pid)) selectedProducts[pid] = false;
  for (const lk of group.lotKeys) if (!fixed.has(lk)) selectedLots[lk] = false;

  return {
    ...state,
    selectedProducts,
    selectedLots,
  };
}

/** Toggles all inactive products ("Bring these too" switch, Section 5.1). */
export function setIncludeInactiveProducts(
  cleaned: CleanedMoveIn,
  state: MoveInReviewState,
  include: boolean,
): MoveInReviewState {
  const selectedProducts = { ...state.selectedProducts };
  for (const p of cleaned.products) {
    if (p.inactiveGroup !== null) {
      selectedProducts[p.productId] = include;
    }
  }
  return {
    ...state,
    includeInactive: include,
    selectedProducts,
  };
}

/** Records guard refusals from a dry run onto the review state so they appear in Needs attention. */
export function applyGuardRefusals(
  state: MoveInReviewState,
  failures: readonly MoveInFailure[],
): MoveInReviewState {
  const guardRefusals: Record<string, string> = {};
  for (const f of failures) {
    guardRefusals[f.refKey] = f.message;
  }
  return {
    ...state,
    guardRefusals,
  };
}

// ---------------------------------------------------------------------------------------------
// Convert reviewed state -> MoveInPlanInput (counts MUST match evaluateReview 1-to-1)
// ---------------------------------------------------------------------------------------------

export function buildMoveInPlanInput(
  cleaned: CleanedMoveIn,
  state: MoveInReviewState,
  asOfIso: string,
): MoveInPlanInput {
  const productById = new Map<string, CleanedProduct>();
  for (const p of cleaned.products) productById.set(p.productId, p);

  const products: MoveInProductInput[] = [];
  for (const p of cleaned.products) {
    if (!state.selectedProducts[p.productId]) continue;
    const edit = state.productEdits[p.productId];
    const price = effectiveProductSellPrice(p, state);
    const kind = effectiveProductKind(p, state) ?? 'other';
    const catKey = cleanDisplayText(p.rawCategory).toLowerCase();
    const override = state.categoryOverrides[catKey];
    const dosageForm = override ? (override.dosageForm ?? null) : p.dosageForm;

    products.push({
      productId: p.productId,
      brandName: effectiveProductBrandName(p, state),
      genericName: p.genericName,
      matchedGenericId: p.matchedGenericId,
      newGenericId: p.newGenericId,
      strength: p.strength,
      kind,
      dosageForm,
      sellingUnit: p.sellingUnit,
      sellPriceUgx: price ?? 0,
      wholesalePriceUgx: p.wholesalePriceUgx,
      barcode: effectiveProductBarcode(p, state),
      shelf: p.shelf,
      alreadyInDawaTill: p.alreadyInDawaTill,
      existingProductId: p.existingProductId,
      updatePriceFromFile: Boolean(edit?.updatePriceFromFile),
    });
  }

  const lots: MoveInLotInput[] = [];
  for (const l of cleaned.lots) {
    if (!state.selectedLots[l.lotKey]) continue;
    const pid = effectiveLotProductId(l, state);
    if (!pid) continue;
    const prod = productById.get(pid);
    if (prod && !state.selectedProducts[prod.productId] && !prod.alreadyInDawaTill) continue;

    const edit = state.lotEdits[l.lotKey];
    if (l.alreadyHasStock && !edit?.overrideAlreadyHasStock) continue;

    const qty = effectiveLotQuantity(l, state);
    if (qty === null || !Number.isInteger(qty) || qty <= 0) continue;

    const targetProductId =
      prod?.alreadyInDawaTill && prod.existingProductId ? prod.existingProductId : pid;

    lots.push({
      lotKey: l.lotKey,
      productId: targetProductId,
      batchNo: l.batchNo,
      expiryDate: effectiveLotExpiry(l, state),
      quantity: qty,
      costPerBaseUnitUgx: l.costPerBaseUnitUgx,
      shelf: l.shelf ?? prod?.shelf ?? null,
      overrideAlreadyHasStock: Boolean(edit?.overrideAlreadyHasStock),
    });
  }

  const suppliers: MoveInSupplierInput[] = [];
  for (const s of cleaned.suppliers) {
    if (!state.selectedSuppliers[s.supplierId]) continue;
    suppliers.push({
      supplierId: s.supplierId,
      name: s.name,
      phone: s.phone,
      email: s.email,
      address: s.address,
      contactPerson: s.contactPerson,
      tin: s.tin,
      alreadyInDawaTill: s.alreadyInDawaTill,
    });
  }

  return {
    fileSha256: cleaned.source.fileSha256,
    asOf: asOfIso,
    products,
    lots,
    suppliers,
  };
}

// ---------------------------------------------------------------------------------------------
// Soft-note wording helpers (plain, short English)
// ---------------------------------------------------------------------------------------------

export function describeProductSoftNote(note: string): string {
  switch (note) {
    case 'check_selling_unit':
      return 'Check the selling unit';
    case 'wholesale_higher_than_retail':
      return 'Wholesale price is higher than retail';
    case 'prices_differ_used_newest':
      return 'Prices differed between batches — used the newest';
    case 'merged_duplicates':
      return 'Merged duplicates';
    case 'already_in_dawatill':
      return 'Already in DawaTill';
    default:
      return note;
  }
}

export function describeLotSoftNote(note: string): string {
  switch (note) {
    case 'expiry_repaired':
      return 'Expiry written oddly — repaired';
    case 'expired_already':
      return 'Already expired';
    case 'qty_stocked_lt_available':
    case 'qty_stocked_less_than_available':
      return 'Stocked qty was smaller than available';
    case 'quantity_had_unit':
      return 'Quantity had a word after it (like "12 tabs") — check it';
    case 'excel_error_cell':
      return 'Spreadsheet had an error cell';
    case 'already_has_stock':
      return 'Already has stock in DawaTill — skipped';
    default:
      return note;
  }
}

export function describeProductIssue(issue: ProductBlockingIssue | NeedsAttentionGroupKey): string {
  return NEEDS_ATTENTION_LABELS[issue as NeedsAttentionGroupKey] ?? issue;
}

export function describeLotIssue(issue: LotBlockingIssue | NeedsAttentionGroupKey): string {
  return NEEDS_ATTENTION_LABELS[issue as NeedsAttentionGroupKey] ?? issue;
}

/** Africa/Kampala is UTC+3 all year (no daylight saving). */
const KAMPALA_OFFSET_MS = 3 * 3_600_000;

const DATE_TIME_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/;

/**
 * Formats an ISO UTC timestamp for `<input type="datetime-local">` in Kampala time, whatever time
 * zone this computer is set to, so the time typed and the time shown on the report agree.
 */
export function isoToKampalaDateTimeInput(isoUtc: string | null | undefined): string {
  if (!isoUtc) return '';
  const ms = Date.parse(isoUtc);
  if (Number.isNaN(ms)) return '';
  return new Date(ms + KAMPALA_OFFSET_MS).toISOString().slice(0, 16);
}

/**
 * Reads an `<input type="datetime-local">` value as Kampala time (not this computer's time zone)
 * and returns it as an ISO-8601 UTC string, or null when it is empty or not a real date and time.
 */
export function kampalaDateTimeInputToIso(localValue: string): string | null {
  const m = DATE_TIME_INPUT_RE.exec(localValue.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second = '00'] = m.slice(1);
  const wall = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const ms = Date.parse(wall);
  // Date.parse rolls 31 April over to 1 May: refuse anything that does not round-trip.
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== wall) return null;
  return new Date(ms - KAMPALA_OFFSET_MS).toISOString();
}

export interface MoveInWrittenSummary {
  /** True ONLY when zero commands failed and the run finished cleanly (not aborted). */
  complete: boolean;
  products: number;
  openingCounts: number;
  suppliers: number;
  writtenOps: number;
  failedCount: number;
}

export function isLiveRunComplete(result: MoveInRunResult): boolean {
  return !result.aborted && result.failed.length === 0 && result.finished;
}

/**
 * Computes written counts from a live run result rather than blindly echoing planned counts.
 * When any command is refused, failed counts for that step are subtracted from the plan counts.
 */
export function computeMoveInWrittenSummary(
  plan: MoveInPlan,
  result: MoveInRunResult,
): MoveInWrittenSummary {
  let failedProducts = 0;
  let failedLots = 0;
  let failedSuppliers = 0;
  for (const f of result.failed) {
    if (f.step === 'product') failedProducts += 1;
    else if (f.step === 'opening_stock') failedLots += 1;
    else if (f.step === 'supplier') failedSuppliers += 1;
  }
  return {
    complete: isLiveRunComplete(result),
    products: Math.max(0, plan.counts.products - failedProducts),
    openingCounts: Math.max(0, plan.counts.openingCounts - failedLots),
    suppliers: Math.max(0, plan.counts.suppliers - failedSuppliers),
    writtenOps: result.writtenOps,
    failedCount: result.failed.length,
  };
}

/**
 * Medicines the move-in saved with no medicine class (R1-S3). Pharmacist-on-duty and buyer licence
 * checks only know prescription-only medicines by their class, so they skip these until one is set.
 * Products whose save was refused are left out.
 */
export function unclassifiedMovedInMedicines(plan: MoveInPlan, result: MoveInRunResult): string[] {
  const refused = new Set(result.failed.filter((f) => f.step === 'product').map((f) => f.refKey));
  const names: string[] = [];
  for (const item of plan.commands) {
    if (item.step !== 'product' || item.command.type !== 'product.upserted') continue;
    const { fields } = item.command.payload as LedgerOpPayloadMap['product.upserted'];
    if (fields.kind !== 'medicine' || fields.regClass !== 'Unclassified') continue;
    if (!refused.has(item.refKey)) names.push(fields.brandName ?? item.label);
  }
  return names.sort((a, b) => a.localeCompare(b));
}

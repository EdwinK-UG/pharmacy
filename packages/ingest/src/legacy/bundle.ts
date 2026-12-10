import { sha256Hex } from '@dawa/core';

/**
 * Source-agnostic neutral model for "Move in from another system" (PR 1).
 *
 * Every input adapter (Layout A MySQL dump, Layout A Excel inventory export,
 * generic spreadsheet / CSV) produces a `MoveInBundle`. Cleaning, review,
 * planning and ledger commit work exclusively on this bundle.
 */

export type MoveInSourceKind = 'sql-layout-a' | 'xlsx-layout-a' | 'spreadsheet';

export interface ParseWarning {
  code: string;
  message: string;
  offset?: number;
  row?: number;
  table?: string;
  field?: string;
  raw?: string;
}

export type LegacyProductFlag =
  | 'price_differs_between_batches'
  | 'wholesale_higher_than_retail'
  | 'check_selling_unit';

export type LegacyLotFlag =
  | 'qty_stocked_less_than_available'
  | 'expiry_repaired'
  | 'expiry_invalid'
  | 'expired_already'
  /** The quantity had a unit word after the number ("12 tabs"): read as the number; worth a look. */
  | 'quantity_had_unit';

export type SellPriceIssue = 'missing' | 'zero' | 'non_numeric' | 'negative' | 'too_high';

export interface LegacyProduct {
  /**
   * Stable source key used to derive deterministic DawaTill product IDs.
   * - Layout A (both SQL and Excel): `"layout-a|product|" + sno`
   * - Generic spreadsheet: `"spreadsheet|product|" + normName + ("|" + normStrength if known)`
   */
  legacyKey: string;
  /** Original Layout A `sno` when sourced from Layout A. */
  sno?: string | null;
  /** Cleaned display name (trimmed, inner spaces collapsed, owner capitalisation preserved). */
  brandName: string;
  /** Cleaned generic name, or null when blank or effectively identical to brandName. */
  genericName: string | null;
  /** Explicit strength column from a spreadsheet; never parsed out of names in v1. */
  strength: string | null;
  /** Trimmed raw category / formulation / type string from the source file. */
  rawCategory: string;
  /** Optional explicit Kind column from a spreadsheet. */
  rawKind?: string | null;
  /** Selling unit label (default `"Each"`). */
  sellingUnit: string;
  /** Whole UGX integer retail price per selling unit, or null if missing/invalid/0/>50M. */
  sellPriceUgx: number | null;
  sellPriceRaw?: string | null;
  sellPriceIssue?: SellPriceIssue | null;
  /** Whole UGX integer wholesale price per selling unit (> 0), or null. */
  wholesalePriceUgx: number | null;
  wholesalePriceRaw?: string | null;
  barcode: string | null;
  shelf: string | null;
  /** ISO-8601 UTC timestamp of latest sale <= asOf (Layout A SQL only). */
  lastSoldAt: string | null;
  /** Total quantity sold in the 12 months ending at `source.asOf` (Layout A SQL only). */
  qtySold12m: number;
  /** True when the source file included sales history (Layout A SQL). */
  hasSalesHistory: boolean;
  flags: LegacyProductFlag[];
}

export interface LegacyLot {
  /** Points to `LegacyProduct.legacyKey`, or null if `sno = 0` / unknown product. */
  legacyProductKey: string | null;
  /** Original orphan `sno` value when `legacyProductKey` is null. */
  orphanSno?: string | null;
  /** Batch number, or null when blank (triggers `batchAuto: true` on commit). */
  batchNo: string | null;
  /** Canonical ISO `YYYY-MM-DD`, or null when blank/unparseable. */
  expiryDate: string | null;
  expiryRaw: string | null;
  expiryRepaired: boolean;
  expiryRepairNote?: string | null;
  /** Whole integer quantity on hand in selling/base units (`Math.floor` when fractional). */
  quantity: number;
  /** Exact parsed numeric quantity before flooring when fractional (e.g. `0.5`, `2.5`). */
  exactQuantity?: number | null;
  /** True when the source cell had a fractional quantity that requires owner review. */
  fractionalQuantity?: boolean;
  /**
   * True when the quantity cell held something that is not a quantity ("1O", "#VALUE!"). The row is
   * kept (quantity 0 until the owner types it), never dropped or counted as zero (review R5-M1).
   */
  quantityUnreadable?: boolean;
  /** The quantity cell as it was, when it was not a bare number (unreadable, or with a unit word). */
  quantityRaw?: string | null;
  /** Whole UGX integer cost per base unit (`Math.round`, 0 when missing/invalid). */
  costPerBaseUnitUgx: number;
  /** Exact unrounded `quantity * exactUnitCost` for pre-rounding valuation reporting. */
  costRawTotalExact: number;
  shelf: string | null;
  supplierName: string | null;
  flags: LegacyLotFlag[];
}

export interface LegacySupplier {
  legacyKey: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  contactPerson: string | null;
  tin: string | null;
}

/**
 * Wholesale credit sales summary from the last 12 months (`wsa_credit_details`).
 * For the Done report's "Credit in the old system" sheet ONLY — never written to the ledger.
 */
export interface LegacyWholesaleCreditSummary {
  customerName: string;
  totalCreditUgx: number;
  invoiceCount: number;
}

export interface LegacyNegativeStockRecord {
  legacyProductKey: string | null;
  productName: string;
  batchNo: string | null;
  quantity: number;
}

export interface MoveInSourceMeta {
  kind: MoveInSourceKind;
  fileName: string;
  fileSha256: string;
  /**
   * ISO-8601 UTC timestamp representing when the export was taken from the old system,
   * or null when the file had no timestamp and the caller did not supply one (the wizard
   * must then ask the owner to confirm the "as of" time rather than guessing "now").
   */
  asOf: string | null;
  /** Optional hint (e.g. latest `sales_list` timestamp in UTC) when `asOf` is null. */
  asOfHint?: string | null;
  generatedAt?: string | null;
  serverVersion?: string | null;
}

export interface MoveInBundle {
  source: MoveInSourceMeta;
  products: LegacyProduct[];
  lots: LegacyLot[];
  suppliers: LegacySupplier[];
  warnings: ParseWarning[];
  negativeStock: LegacyNegativeStockRecord[];
  /** Stock rows whose quantity is a real zero (not blank, not unreadable). */
  zeroStockRowCount: number;
  /** Stock rows whose quantity cell is empty. */
  blankStockRowCount: number;
  wholesaleCredit12m: LegacyWholesaleCreditSummary[];
}

// ---------------------------------------------------------------------------------------------
// Deterministic IDs & hashing
// ---------------------------------------------------------------------------------------------

/** SHA-256 hex digest of raw bytes using Web Crypto (works in browser, Worker, and Node 22). */
export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  // Copy into a clean ArrayBuffer-backed Uint8Array so TypeScript's BufferSource check is happy
  // even when `bytes` is a view over a SharedArrayBuffer.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += (arr[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Deterministic product ID: `"prd_mv_" + first 20 hex chars of sha256(legacyKey)`.
 * Layout A SQL and Layout A Excel both use `legacyKey = "layout-a|product|" + sno`,
 * so importing one and later the other maps to the exact same product IDs.
 */
export async function moveInProductId(legacyKey: string): Promise<string> {
  const hash = await sha256Hex(legacyKey);
  return `prd_mv_${hash.slice(0, 20)}`;
}

export async function moveInGenericId(normalizedInn: string): Promise<string> {
  const hash = await sha256Hex(`generic|${normalizedInn}`);
  return `gen_mv_${hash.slice(0, 20)}`;
}

export async function moveInSupplierId(normalizedName: string): Promise<string> {
  const hash = await sha256Hex(`supplier|${normalizedName}`);
  return `sup_mv_${hash.slice(0, 20)}`;
}

export async function moveInLocationId(normalizedShelf: string): Promise<string> {
  const hash = await sha256Hex(`location|${normalizedShelf}`);
  return `loc_mv_${hash.slice(0, 20)}`;
}

export async function moveInPriceListId(kind: string, name: string): Promise<string> {
  const hash = await sha256Hex(`pricelist|${kind}|${name}`);
  return `pl_mv_${hash.slice(0, 20)}`;
}

export async function moveInBarcodeId(productId: string, code: string): Promise<string> {
  const hash = await sha256Hex(`barcode|${productId}|${code}`);
  return `bc_mv_${hash.slice(0, 20)}`;
}

export function moveInSectionId(fileSha256: string): string {
  return `sec_mv_${fileSha256.slice(0, 20)}`;
}

export async function moveInLotIds(
  fileSha256: string,
  productId: string,
  batchKey: string,
  expiryDate: string,
  disambiguator = 0,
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

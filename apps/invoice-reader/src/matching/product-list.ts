import {
  matchInvoiceLine,
  normalizeDescriptionKey,
  parseCsvText,
  parseXlsxBuffer,
  type LearnedSupplierAlias,
  type MatchableProduct,
  type ProductMatchResult,
} from '@dawa/ingest';
import type {
  ClientProduct,
  LearnedAlias,
  ProductListColumnMapping,
  ReaderInvoiceLine,
} from '../model/types.js';
import { parsePackBaseQty } from './pack-size.js';

export { parsePackBaseQty, type PackSizeParseResult } from './pack-size.js';

/** Hard size limit on uploaded product-list files (ADR-036 §9). */
export const MAX_PRODUCT_LIST_BYTES = 10 * 1024 * 1024;

export interface ParsedTablePreview {
  headers: string[];
  rows: string[][];
  headerFingerprint: string;
  suggestedMapping: ProductListColumnMapping;
}

export interface InvalidPackSizeEntry {
  rowNumber: number;
  productCode: string;
  name: string;
  rawValue: string;
}

export interface ProductImportBuildResult {
  products: ClientProduct[];
  invalidPackSizes: InvalidPackSizeEntry[];
}

export function normalizeSupplierKey(supplierName: string): string {
  return supplierName.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function makeAliasId(supplierName: string, description: string): string {
  return `${normalizeSupplierKey(supplierName)}::${normalizeDescriptionKey(description)}`;
}

export function computeHeaderFingerprint(headers: readonly string[]): string {
  return headers.map((h) => h.trim().toLowerCase()).join('|');
}

function guessCol(headers: readonly string[], pattern: RegExp): number | null {
  const idx = headers.findIndex((h) => pattern.test(h.trim()));
  return idx >= 0 ? idx : null;
}

export function guessProductListMapping(headers: readonly string[]): ProductListColumnMapping {
  const productCodeCol =
    guessCol(headers, /\b(sku|item\s*code|prod(?:uct)?\s*code|^code$|part\s*no|id)\b/i) ?? 0;
  let nameCol =
    guessCol(
      headers,
      /\b(brand|item\s*name|prod(?:uct)?\s*name|description|^name$|medicine|drug)\b/i,
    ) ?? (headers.length > 1 ? 1 : 0);
  if (nameCol === productCodeCol && headers.length > 1) {
    nameCol = productCodeCol === 0 ? 1 : 0;
  }

  return {
    headerFingerprint: computeHeaderFingerprint(headers),
    productCodeCol,
    nameCol,
    genericNameCol: guessCol(headers, /\b(generic|inn|active|ingredient)\b/i),
    strengthCol: guessCol(headers, /\b(strength|dose|conc(?:entration)?)\b/i),
    dosageFormCol: guessCol(headers, /\b(form|dosage\s*form|type)\b/i),
    packBaseQtyCol: guessCol(
      headers,
      /\b(pack(?:\s*size|\s*qty)?|units?\s*per\s*pack|base\s*qty)\b/i,
    ),
    barcodeCol: guessCol(headers, /\b(barcode|gtin|ean|upc)\b/i),
  };
}

/**
 * Parses an untrusted CSV or XLSX product list buffer into plain string rows (no formulas).
 * Enforces the 10 MB size cap.
 */
export function parseUntrustedProductTable(
  filename: string,
  bytes: Uint8Array,
): ParsedTablePreview {
  if (bytes.byteLength > MAX_PRODUCT_LIST_BYTES) {
    throw new Error('This file is larger than 10 MB. Please export a smaller product list.');
  }
  const lower = filename.toLowerCase();
  let rawRows: string[][];
  if (lower.endsWith('.xlsx')) {
    const copy = bytes.slice().buffer;
    rawRows = parseXlsxBuffer(copy);
  } else if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(bytes);
    rawRows = parseCsvText(text);
  } else {
    throw new Error('Please choose a CSV or Excel (.xlsx) file.');
  }

  const nonEmpty = rawRows
    .map((r) => r.map((cell) => String(cell ?? '').trim()))
    .filter((r) => r.some((c) => c.length > 0));

  if (nonEmpty.length < 2) {
    throw new Error('This file has no product rows to import.');
  }

  const headers = nonEmpty[0] ?? [];
  const rows = nonEmpty.slice(1);
  return {
    headers,
    rows,
    headerFingerprint: computeHeaderFingerprint(headers),
    suggestedMapping: guessProductListMapping(headers),
  };
}

/**
 * Converts parsed string rows + column mapping into deduplicated `ClientProduct[]` and
 * reports any rows whose pack size could not be parsed cleanly (never concatenating digits).
 */
export function buildClientProductsWithReport(
  rows: readonly (readonly string[])[],
  mapping: ProductListColumnMapping,
): ProductImportBuildResult {
  const byCode = new Map<string, ClientProduct>();
  const invalidPackSizes: InvalidPackSizeEntry[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const productCode = (row[mapping.productCodeCol] ?? '').trim();
    const name = (row[mapping.nameCol] ?? '').trim();
    if (!productCode || !name) continue;

    const genericName =
      mapping.genericNameCol !== null ? (row[mapping.genericNameCol] ?? '').trim() || null : null;
    const strength =
      mapping.strengthCol !== null ? (row[mapping.strengthCol] ?? '').trim() || null : null;
    const dosageForm =
      mapping.dosageFormCol !== null ? (row[mapping.dosageFormCol] ?? '').trim() || null : null;

    let packBaseQty: number | null = null;
    if (mapping.packBaseQtyCol !== null) {
      const rawPack = (row[mapping.packBaseQtyCol] ?? '').trim();
      const parsed = parsePackBaseQty(rawPack);
      if (parsed.invalid) {
        invalidPackSizes.push({
          rowNumber: i + 2, // 1-based header + data row
          productCode,
          name,
          rawValue: rawPack,
        });
      } else {
        packBaseQty = parsed.value;
      }
    }

    const barcodeRaw = mapping.barcodeCol !== null ? (row[mapping.barcodeCol] ?? '').trim() : '';
    const barcodes = barcodeRaw
      ? barcodeRaw
          .split(/[;,\s]+/)
          .map((b) => b.trim())
          .filter((b) => b.length >= 6)
      : [];

    byCode.set(productCode, {
      productCode,
      name,
      genericName,
      strength,
      dosageForm,
      packBaseQty,
      barcodes,
    });
  }
  return { products: [...byCode.values()], invalidPackSizes };
}

/** Convenience wrapper returning only the parsed products. */
export function buildClientProducts(
  rows: readonly (readonly string[])[],
  mapping: ProductListColumnMapping,
): ClientProduct[] {
  return buildClientProductsWithReport(rows, mapping).products;
}

/**
 * Re-uploading a product list replaces the saved list and drops any learned aliases
 * whose `productCode` no longer exists (ADR-036 §6). Returns the surviving aliases and dropped count.
 */
export function pruneOrphanedAliases(
  aliases: readonly LearnedAlias[],
  products: readonly ClientProduct[],
): { kept: LearnedAlias[]; droppedCount: number } {
  const validCodes = new Set(products.map((p) => p.productCode));
  const kept: LearnedAlias[] = [];
  let droppedCount = 0;
  for (const a of aliases) {
    if (validCodes.has(a.productCode)) {
      kept.push(a);
    } else {
      droppedCount += 1;
    }
  }
  return { kept, droppedCount };
}

export function toMatchableProducts(products: readonly ClientProduct[]): MatchableProduct[] {
  return products.map((p) => ({
    id: p.productCode,
    brandName: p.name,
    genericName: p.genericName,
    strength: p.strength,
    dosageForm: p.dosageForm,
    barcodes: p.barcodes,
    units:
      p.packBaseQty && p.packBaseQty > 1
        ? [
            { level: 'pack', baseQty: p.packBaseQty, name: 'pack' },
            { level: 'unit', baseQty: 1, name: 'unit' },
          ]
        : [{ level: 'unit', baseQty: 1, name: 'unit' }],
  }));
}

export function toIngestAliases(aliases: readonly LearnedAlias[]): LearnedSupplierAlias[] {
  return aliases.map((a) => ({
    supplierId: a.supplierKey,
    normalizedDescription: a.normalizedDescription,
    productId: a.productCode,
    unitLevel: 'pack',
  }));
}

/** Matches one invoice line against the pharmacy's uploaded product list and learned aliases. */
export function matchLineToClientList(
  line: Pick<ReaderInvoiceLine, 'description' | 'packText' | 'packBaseQty'>,
  supplierName: string,
  products: readonly ClientProduct[],
  aliases: readonly LearnedAlias[],
): {
  bestProduct: ClientProduct | null;
  result: ProductMatchResult;
} {
  if (products.length === 0) {
    return {
      bestProduct: null,
      result: { bestMatch: null, candidates: [], suggestions: [] },
    };
  }
  const matchable = toMatchableProducts(products);
  const ingestAliases = toIngestAliases(aliases);
  const supplierKey = normalizeSupplierKey(supplierName);

  const result = matchInvoiceLine({
    supplierId: supplierKey,
    description: line.description,
    packBaseQty: line.packBaseQty ?? 1,
    catalogue: matchable,
    aliases: ingestAliases,
  });

  const bestCode = result.bestMatch?.productId ?? null;
  const bestProduct = bestCode ? (products.find((p) => p.productCode === bestCode) ?? null) : null;
  return { bestProduct, result };
}

/** Simple case-insensitive substring search for the inline product chooser. */
export function searchClientProducts(
  products: readonly ClientProduct[],
  query: string,
  limit = 12,
): ClientProduct[] {
  const q = query.trim().toLowerCase();
  if (!q) return products.slice(0, limit);
  const terms = q.split(/\s+/).filter(Boolean);
  const hits: ClientProduct[] = [];
  for (const p of products) {
    const hay =
      `${p.productCode} ${p.name} ${p.genericName ?? ''} ${p.strength ?? ''} ${p.barcodes.join(' ')}`.toLowerCase();
    if (terms.every((t) => hay.includes(t))) {
      hits.push(p);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

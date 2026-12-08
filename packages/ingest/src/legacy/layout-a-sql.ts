import type {
  LegacyLot,
  LegacyLotFlag,
  LegacyNegativeStockRecord,
  LegacyProduct,
  LegacySupplier,
  LegacyWholesaleCreditSummary,
  MoveInBundle,
  ParseWarning,
} from './bundle.js';
import { sha256BytesHex } from './bundle.js';
import { cleanDisplayText, cleanGenericName, normalizeNameKey } from './clean.js';
import { normalizeLegacyExpiry } from './expiry.js';
import {
  parseCostUgx,
  parseMoneyUgx,
  parseQuantityInt,
  parseSellPriceUgx,
  parseWholesalePriceUgx,
} from './money.js';
import {
  readDumpTables,
  type SqlDumpHeader,
  type SqlDumpSource,
  type TableSchema,
} from './sql-dump.js';

/**
 * Legacy Layout A MySQL dump adapter (section 3).
 *
 * Recognises Layout A by its `CREATE TABLE` fingerprint (`medicine_list`, `inventory`, `supplier`
 * and their columns — never by database name). Streams only the needed tables, ignores staff,
 * retail customers, and all other tables without buffering them, and computes per-product
 * 12-month sales activity on the fly without retaining `sales_list` rows.
 */

export const UNRECOGNISED_DUMP_MESSAGE =
  "This file's layout isn't one we know yet. Export your products and stock to Excel from the old system and use the template instead.";

const LAYOUT_A_TABLES = new Set([
  'medicine_list',
  'inventory',
  'supplier',
  'types',
  'sales_list',
  'wsa_credit_details',
]);

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  medicine_list: ['sno', 'trade_name', 'generic_name', 'type', 'sell_price', 'wsell'],
  inventory: ['pid', 'sno', 'batch', 'cost_price', 'quantity', 'expiry_date'],
  supplier: ['id', 'name'],
};

export function isLayoutASchema(schemas: ReadonlyMap<string, TableSchema>): boolean {
  for (const [tableName, requiredCols] of Object.entries(REQUIRED_COLUMNS)) {
    const schema = schemas.get(tableName);
    if (!schema) return false;
    const colSet = new Set(schema.columns.map((c) => c.toLowerCase()));
    for (const col of requiredCols) {
      if (!colSet.has(col)) return false;
    }
  }
  return true;
}

/** Subtracts 12 calendar months from an ISO-8601 UTC timestamp. */
export function subtract12MonthsUtc(isoUtc: string): number {
  const d = new Date(isoUtc);
  if (Number.isNaN(d.getTime())) return 0;
  const year = d.getUTCFullYear() - 1;
  const month = d.getUTCMonth();
  const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), maxDay);
  return Date.UTC(
    year,
    month,
    day,
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds(),
  );
}

function parseSqlTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('0000-00-00')) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(trimmed);
  if (m) {
    const ms = Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      m[4] ? Number(m[4]) : 0,
      m[5] ? Number(m[5]) : 0,
      m[6] ? Number(m[6]) : 0,
    );
    return Number.isNaN(ms) ? null : ms;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export interface ReadLayoutASqlOptions {
  fileName: string;
  /**
   * "As of" ISO-8601 UTC timestamp. If omitted, uses the dump's `-- Generation Time` header
   * or falls back to `nowIso` / current time.
   */
  asOf?: string;
  /** Pre-computed file SHA-256 hex digest (if omitted and source is Uint8Array/Blob, computed automatically). */
  fileSha256?: string;
  chunkSize?: number;
  onProgress?: (bytesRead: number, totalBytes: number | null) => void;
}

/**
 * Parses a Layout A MySQL dump into a neutral `MoveInBundle`.
 * Throws an `Error` with `UNRECOGNISED_DUMP_MESSAGE` if the table/column fingerprint doesn't match.
 */
export async function readLayoutASqlDump(
  source: SqlDumpSource,
  options: ReadLayoutASqlOptions,
): Promise<MoveInBundle> {
  const schemas = new Map<string, TableSchema>();
  const warnings: ParseWarning[] = [];
  let header: SqlDumpHeader = {
    generationTimeRaw: null,
    generationTimeIso: null,
    serverVersion: null,
  };

  // Compute file SHA-256 if not supplied
  let fileSha256 = options.fileSha256 ?? '';
  if (!fileSha256) {
    if (source instanceof Uint8Array) {
      fileSha256 = await sha256BytesHex(source);
    } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
      fileSha256 = await sha256BytesHex(new Uint8Array(await source.arrayBuffer()));
    }
  }

  // Raw staging while streaming (sales_list and wsa_credit_details are aggregated on the fly!)
  const rawProductsBySno = new Map<string, LegacyProduct>();
  const rawInventoryRows: Array<{
    sno: string;
    batch: string | null;
    costRaw: string | null;
    qtyRaw: string | null;
    expiryRaw: string | null;
  }> = [];
  const suppliers: LegacySupplier[] = [];

  // Sales activity per sno — we keep only (lastSoldMs, qty12m) or defer 12m window check
  // until we know `asOf` (if `asOf` wasn't passed, we get it from header on the very first chunk!).
  let resolvedAsOf = options.asOf ?? '';
  let asOfMs = resolvedAsOf ? Date.parse(resolvedAsOf) : Number.NaN;
  let windowStartMs = Number.isFinite(asOfMs) ? subtract12MonthsUtc(resolvedAsOf) : Number.NaN;

  const salesBySno = new Map<string, { lastSoldMs: number | null; qtySold12m: number }>();
  const creditByCustomer = new Map<string, { name: string; totalUgx: number; count: number }>();

  const ensureAsOfResolved = () => {
    if (!Number.isFinite(asOfMs)) {
      resolvedAsOf = header.generationTimeIso ?? new Date().toISOString();
      asOfMs = Date.parse(resolvedAsOf);
      windowStartMs = subtract12MonthsUtc(resolvedAsOf);
    }
  };

  // Collect chunks for SHA-256 only if source was a stream/iterable without precomputed hash
  const hashChunks: Uint8Array[] | null = !fileSha256 ? [] : null;

  for await (const ev of readDumpTables(source, {
    tables: LAYOUT_A_TABLES,
    chunkSize: options.chunkSize,
    onProgress: options.onProgress,
    onWarning: (w) => warnings.push(w),
    onSchema: (s) => schemas.set(s.name, s),
    onHeader: (h) => {
      header = h;
      if (!options.asOf && h.generationTimeIso && !Number.isFinite(asOfMs)) {
        resolvedAsOf = h.generationTimeIso;
        asOfMs = Date.parse(resolvedAsOf);
        windowStartMs = subtract12MonthsUtc(resolvedAsOf);
      }
    },
    onChunk: hashChunks ? (c) => hashChunks.push(new Uint8Array(c)) : undefined,
  })) {
    const row = ev.row;
    if (ev.table === 'medicine_list') {
      const sno = cleanDisplayText(row.sno);
      const brandName = cleanDisplayText(row.trade_name);
      if (!sno || !brandName) continue;

      const legacyKey = `layout-a|product|${sno}`;
      const genericName = cleanGenericName(brandName, row.generic_name);
      const rawCategory = cleanDisplayText(row.type);
      const sellParsed = parseSellPriceUgx(row.sell_price);
      const wholesalePriceUgx = parseWholesalePriceUgx(row.wsell);
      const shelf = cleanDisplayText(row.bin) || null;

      rawProductsBySno.set(sno, {
        legacyKey,
        sno,
        brandName,
        genericName,
        strength: null,
        rawCategory,
        sellingUnit: 'Each',
        sellPriceUgx: sellParsed.priceUgx,
        sellPriceRaw: row.sell_price ?? null,
        sellPriceIssue: sellParsed.issue,
        wholesalePriceUgx,
        wholesalePriceRaw: row.wsell ?? null,
        barcode: null,
        shelf,
        lastSoldAt: null,
        qtySold12m: 0,
        hasSalesHistory: true,
        flags: [],
      });
    } else if (ev.table === 'inventory') {
      rawInventoryRows.push({
        sno: cleanDisplayText(row.sno),
        batch: row.batch ?? null,
        costRaw: row.cost_price ?? null,
        qtyRaw: row.quantity ?? null,
        expiryRaw: row.expiry_date ?? null,
      });
    } else if (ev.table === 'supplier') {
      const name = cleanDisplayText(row.name);
      if (!name) continue;
      suppliers.push({
        legacyKey: `supplier|${normalizeNameKey(name)}`,
        name,
        phone: cleanDisplayText(row.phone) || null,
        email: cleanDisplayText(row.email) || null,
        address: cleanDisplayText(row.address) || null,
        contactPerson: cleanDisplayText(row.contact_person) || null,
        tin: cleanDisplayText(row.tin) || null,
      });
    } else if (ev.table === 'sales_list') {
      ensureAsOfResolved();
      const sno = cleanDisplayText(row.sno);
      if (!sno) continue;
      const qty = parseQuantityInt(row.quantity);
      const dtMs = parseSqlTimestampMs(row.datetime);
      if (dtMs === null) continue;

      let agg = salesBySno.get(sno);
      if (!agg) {
        agg = { lastSoldMs: null, qtySold12m: 0 };
        salesBySno.set(sno, agg);
      }
      if (dtMs <= asOfMs && (agg.lastSoldMs === null || dtMs > agg.lastSoldMs)) {
        agg.lastSoldMs = dtMs;
      }
      if (qty !== null && qty > 0 && dtMs >= windowStartMs && dtMs <= asOfMs) {
        agg.qtySold12m += qty;
      }
    } else if (ev.table === 'wsa_credit_details') {
      ensureAsOfResolved();
      // Aggregate last 12 months credit sales per wholesale business customer for the Done report ONLY.
      const customerRaw =
        row.customer ?? row.customer_name ?? row.client ?? row.name ?? row.company ?? null;
      const customerName = cleanDisplayText(customerRaw);
      if (!customerName) continue;
      const dtMs = parseSqlTimestampMs(row.datetime ?? row.date ?? row.created_at);
      if (dtMs !== null && (dtMs < windowStartMs || dtMs > asOfMs)) continue;
      const amtRaw = row.amount ?? row.total ?? row.credit_amount ?? row.balance ?? null;
      const amt = parseMoneyUgx(amtRaw);
      if (amt.value === null || amt.value <= 0) continue;

      const key = normalizeNameKey(customerName);
      const existing = creditByCustomer.get(key);
      if (existing) {
        existing.totalUgx += amt.value;
        existing.count += 1;
      } else {
        creditByCustomer.set(key, { name: customerName, totalUgx: amt.value, count: 1 });
      }
    }
  }

  ensureAsOfResolved();

  if (!isLayoutASchema(schemas)) {
    throw new Error(UNRECOGNISED_DUMP_MESSAGE);
  }

  if (!fileSha256 && hashChunks) {
    const total = hashChunks.reduce((s, c) => s + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of hashChunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    fileSha256 = await sha256BytesHex(merged);
  }

  // Attach aggregated sales stats to products
  const products: LegacyProduct[] = [];
  for (const [sno, prod] of rawProductsBySno) {
    const sales = salesBySno.get(sno);
    if (sales) {
      prod.lastSoldAt = sales.lastSoldMs !== null ? new Date(sales.lastSoldMs).toISOString() : null;
      prod.qtySold12m = sales.qtySold12m;
    }
    products.push(prod);
  }

  // Convert inventory rows into active lots (> 0), negative stock records (< 0), and zero count
  const lots: LegacyLot[] = [];
  const negativeStock: LegacyNegativeStockRecord[] = [];
  let zeroStockRowCount = 0;

  for (const inv of rawInventoryRows) {
    const qty = parseQuantityInt(inv.qtyRaw);
    if (qty === null || qty === 0) {
      zeroStockRowCount += 1;
      continue;
    }
    const prod = inv.sno && inv.sno !== '0' ? (rawProductsBySno.get(inv.sno) ?? null) : null;

    if (qty < 0) {
      negativeStock.push({
        legacyProductKey: prod?.legacyKey ?? null,
        productName: prod?.brandName ?? `(Unlinked sno ${inv.sno || '0'})`,
        batchNo: cleanDisplayText(inv.batch) || null,
        quantity: qty,
      });
      continue;
    }

    // qty > 0 -> active lot
    const cost = parseCostUgx(inv.costRaw);
    const expiry = normalizeLegacyExpiry(inv.expiryRaw);
    const flags: LegacyLotFlag[] = [];
    if (expiry.repaired) flags.push('expiry_repaired');
    if (expiry.isoDate === null) flags.push('expiry_invalid');

    lots.push({
      legacyProductKey: prod?.legacyKey ?? null,
      orphanSno: prod ? null : inv.sno || '0',
      batchNo: cleanDisplayText(inv.batch) || null,
      expiryDate: expiry.isoDate,
      expiryRaw: inv.expiryRaw,
      expiryRepaired: expiry.repaired,
      expiryRepairNote: expiry.note,
      quantity: qty,
      costPerBaseUnitUgx: cost.costUgx,
      costRawTotalExact: qty * cost.exactCost,
      shelf: prod?.shelf ?? null,
      supplierName: null,
      flags,
    });
  }

  const wholesaleCredit12m: LegacyWholesaleCreditSummary[] = [...creditByCustomer.values()]
    .map((c) => ({
      customerName: c.name,
      totalCreditUgx: c.totalUgx,
      invoiceCount: c.count,
    }))
    .sort((a, b) => b.totalCreditUgx - a.totalCreditUgx);

  return {
    source: {
      kind: 'sql-layout-a',
      fileName: options.fileName,
      fileSha256,
      asOf: resolvedAsOf,
      generatedAt: header.generationTimeIso,
      serverVersion: header.serverVersion,
    },
    products,
    lots,
    suppliers,
    warnings,
    negativeStock,
    zeroStockRowCount,
    wholesaleCredit12m,
  };
}

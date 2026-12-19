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
import { cleanDisplayText, cleanGenericName, normalizeNameKey } from './clean.js';
import { DEFAULT_LEGACY_TIME_ZONE, localDateTimeToUtcMs, normalizeLegacyExpiry } from './expiry.js';
import {
  parseCostUgx,
  parseMoneyUgx,
  parseQuantity,
  parseSellPriceUgx,
  parseWholesalePriceUgx,
  quantityNote,
  unreadableQuantityWarning,
} from './money.js';
import { IncrementalSha256 } from './sha256.js';
import {
  readDumpEntries,
  readDumpHeader,
  type SqlDumpHeader,
  type SqlDumpSource,
  type TableSchema,
} from './sql-dump.js';

/**
 * Legacy Layout A MySQL dump adapter (section 3).
 *
 * Recognises Layout A by its `CREATE TABLE` fingerprint (`medicine_list`, `inventory`, `supplier`
 * and their columns — never by database name). Streams only the needed tables in constant memory
 * (incremental SHA-256, no `arrayBuffer()` buffering), ignores staff, retail customers, and all
 * other tables, and computes per-product 12-month sales activity on the fly without retaining
 * `sales_list` rows.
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

/**
 * Parses a MySQL wall-clock `datetime` string into UTC epoch ms using `timeZone`
 * (default `Africa/Kampala`, UTC+3). Explicit `Z` or `±hh:mm` offsets are honoured directly.
 */
function parseSqlTimestampMs(
  raw: string | null | undefined,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('0000-00-00')) return null;

  // Explicit timezone offset present
  const withTz =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(
      trimmed,
    );
  if (withTz) {
    const parsed = Date.parse(trimmed.replace(' ', 'T'));
    return Number.isNaN(parsed) ? null : parsed;
  }

  // Wall-clock local datetime (standard MySQL `DATETIME` without timezone)
  const local = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(
    trimmed,
  );
  if (local) {
    return localDateTimeToUtcMs(
      Number(local[1]),
      Number(local[2]),
      Number(local[3]),
      local[4] ? Number(local[4]) : 0,
      local[5] ? Number(local[5]) : 0,
      local[6] ? Number(local[6]) : 0,
      timeZone,
    );
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export interface ReadLayoutASqlOptions {
  fileName: string;
  /**
   * "As of" ISO-8601 UTC timestamp. If omitted, uses the dump's `-- Generation Time` header
   * or trailing `-- Dump completed on` footer. If neither is present, `source.asOf` is returned
   * as `null` (never silently guessed as "now") along with `asOfHint` from the latest sale.
   */
  asOf?: string;
  /** IANA time zone of the old system's clock (default `Africa/Kampala`, UTC+3). */
  timeZone?: string;
  /** Pre-computed file SHA-256 hex digest (if omitted, computed incrementally while streaming). */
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
  const timeZone = options.timeZone ?? DEFAULT_LEGACY_TIME_ZONE;
  const schemas = new Map<string, TableSchema>();
  const warnings: ParseWarning[] = [];
  let header: SqlDumpHeader = {
    generationTimeRaw: null,
    generationTimeIso: null,
    serverVersion: null,
  };

  // For seekable sources (Uint8Array / Blob), inspect head 16 KB + tail 4 KB in O(1) BEFORE
  // streaming so footer-only mysqldump timestamps (`-- Dump completed on ...`) are known before
  // `sales_list` rows arrive — with zero full-file buffering.
  let resolvedAsOf: string | null = options.asOf ?? null;
  if (
    !resolvedAsOf &&
    (source instanceof Uint8Array || (typeof Blob !== 'undefined' && source instanceof Blob))
  ) {
    header = await readDumpHeader(source, timeZone);
    if (header.generationTimeIso) {
      resolvedAsOf = header.generationTimeIso;
    }
  }

  /** A dump time read from the footer: applied after the last row (see `onFooter`). */
  let footerAsOf: string | null = null;
  let asOfMs = resolvedAsOf ? Date.parse(resolvedAsOf) : Number.NaN;
  let windowStartMs =
    Number.isFinite(asOfMs) && resolvedAsOf ? subtract12MonthsUtc(resolvedAsOf) : Number.NaN;

  // True constant-memory streaming SHA-256 (never buffers the whole file)
  const hasher = options.fileSha256 ? null : new IncrementalSha256();

  const rawProductsBySno = new Map<string, LegacyProduct>();
  const rawInventoryRows: Array<{
    sno: string;
    batch: string | null;
    costRaw: string | null;
    qtyRaw: string | null;
    expiryRaw: string | null;
  }> = [];
  const suppliers: LegacySupplier[] = [];

  // Sales activity per sno — computed on the fly whenever `asOf` is known (all Uint8Array/Blob
  // sources and phpMyAdmin dumps with a header timestamp). Only for one-pass streams lacking a
  // header timestamp are sale timestamps deferred until EOF so a footer timestamp can be applied.
  const salesBySno = new Map<string, { lastSoldMs: number | null; qtySold12m: number }>();
  const deferredSalesBySno = new Map<string, Array<{ dtMs: number; qty: number }>>();
  let latestSaleMsOverall: number | null = null;

  const creditByCustomer = new Map<string, { name: string; totalUgx: number; count: number }>();
  const deferredCredits: Array<{ name: string; dtMs: number; amountUgx: number }> = [];

  // Batches of entries in file order (T27 PERF-1): one await per ~1,000 rows, not one per row.
  for await (const batch of readDumpEntries(source, {
    tables: LAYOUT_A_TABLES,
    chunkSize: options.chunkSize,
    timeZone,
    onProgress: options.onProgress,
    onHeader: (h) => {
      header = {
        generationTimeRaw: header.generationTimeRaw ?? h.generationTimeRaw,
        generationTimeIso: header.generationTimeIso ?? h.generationTimeIso,
        serverVersion: header.serverVersion ?? h.serverVersion,
      };
      if (!resolvedAsOf && h.generationTimeIso) {
        resolvedAsOf = h.generationTimeIso;
        asOfMs = Date.parse(resolvedAsOf);
        windowStartMs = subtract12MonthsUtc(resolvedAsOf);
      }
    },
    onFooter: (f) => {
      header = {
        generationTimeRaw: header.generationTimeRaw ?? f.generationTimeRaw,
        generationTimeIso: header.generationTimeIso ?? f.generationTimeIso,
        serverVersion: header.serverVersion ?? f.serverVersion,
      };
      // The footer ends the file, but rows are handed over in batches, so it can be seen while
      // the last batch is still to come. Its time is applied once every row is in, never to the
      // last rows alone (PR #193 review).
      if (!resolvedAsOf && f.generationTimeIso) footerAsOf = f.generationTimeIso;
    },
    onChunk: hasher ? (c) => hasher.update(c) : undefined,
  })) {
    for (const ev of batch) {
      if (ev.kind === 'warning') {
        warnings.push(ev.warning);
        continue;
      }
      if (ev.kind === 'schema') {
        schemas.set(ev.schema.name, ev.schema);
        continue;
      }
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
        const sno = cleanDisplayText(row.sno);
        if (!sno) continue;
        const parsedQty = parseQuantity(row.quantity);
        const qty = parsedQty.exact;
        const dtMs = parseSqlTimestampMs(row.datetime, timeZone);
        if (dtMs === null) continue;

        if (latestSaleMsOverall === null || dtMs > latestSaleMsOverall) {
          latestSaleMsOverall = dtMs;
        }

        if (Number.isFinite(asOfMs)) {
          let agg = salesBySno.get(sno);
          if (!agg) {
            agg = { lastSoldMs: null, qtySold12m: 0 };
            salesBySno.set(sno, agg);
          }
          if (dtMs <= asOfMs && (agg.lastSoldMs === null || dtMs > agg.lastSoldMs)) {
            agg.lastSoldMs = dtMs;
          }
          if (qty !== null && qty > 0 && dtMs >= windowStartMs && dtMs <= asOfMs) {
            agg.qtySold12m += Math.trunc(qty);
          }
        } else {
          const list = deferredSalesBySno.get(sno);
          const q = qty !== null && qty > 0 ? Math.trunc(qty) : 0;
          if (list) list.push({ dtMs, qty: q });
          else deferredSalesBySno.set(sno, [{ dtMs, qty: q }]);
        }
      } else if (ev.table === 'wsa_credit_details') {
        // Aggregate last 12 months credit sales per wholesale business customer for Done report ONLY.
        // Skip rows with no valid date; do not fall back to `balance` (which is a running balance).
        const customerRaw =
          row.customer ?? row.customer_name ?? row.client ?? row.name ?? row.company ?? null;
        const customerName = cleanDisplayText(customerRaw);
        if (!customerName) continue;
        const dtMs = parseSqlTimestampMs(row.datetime ?? row.date ?? row.created_at, timeZone);
        if (dtMs === null) continue;
        const amtRaw = row.amount ?? row.total ?? row.credit_amount ?? null;
        const amt = parseMoneyUgx(amtRaw);
        if (amt.value === null || amt.value <= 0) continue;

        if (Number.isFinite(asOfMs)) {
          if (dtMs < windowStartMs || dtMs > asOfMs) continue;
          const key = normalizeNameKey(customerName);
          const existing = creditByCustomer.get(key);
          if (existing) {
            existing.totalUgx += amt.value;
            existing.count += 1;
          } else {
            creditByCustomer.set(key, { name: customerName, totalUgx: amt.value, count: 1 });
          }
        } else {
          deferredCredits.push({ name: customerName, dtMs, amountUgx: amt.value });
        }
      }
    }
  }

  if (!isLayoutASchema(schemas)) {
    throw new Error(UNRECOGNISED_DUMP_MESSAGE);
  }
  if (!resolvedAsOf && footerAsOf) {
    resolvedAsOf = footerAsOf;
    asOfMs = Date.parse(resolvedAsOf);
    windowStartMs = subtract12MonthsUtc(resolvedAsOf);
  }

  // Finalize any deferred sales/credits if `asOf` arrived via footer or fall back to latestSaleMsOverall
  // solely for the 12-month activity window (while keeping `source.asOf` null when timestamp was absent).
  const effectiveWindowEndMs = Number.isFinite(asOfMs) ? asOfMs : latestSaleMsOverall;
  const effectiveWindowStartMs =
    effectiveWindowEndMs !== null
      ? subtract12MonthsUtc(new Date(effectiveWindowEndMs).toISOString())
      : null;

  if (
    deferredSalesBySno.size > 0 &&
    effectiveWindowEndMs !== null &&
    effectiveWindowStartMs !== null
  ) {
    for (const [sno, entries] of deferredSalesBySno) {
      let lastSoldMs: number | null = null;
      let qtySold12m = 0;
      for (const e of entries) {
        if (e.dtMs <= effectiveWindowEndMs && (lastSoldMs === null || e.dtMs > lastSoldMs)) {
          lastSoldMs = e.dtMs;
        }
        if (e.qty > 0 && e.dtMs >= effectiveWindowStartMs && e.dtMs <= effectiveWindowEndMs) {
          qtySold12m += e.qty;
        }
      }
      // Merged into what was counted on the fly, never written over it: rows read before the
      // dump time was known and rows read after it both count (PR #193 review).
      const counted = salesBySno.get(sno);
      if (!counted) {
        salesBySno.set(sno, { lastSoldMs, qtySold12m });
      } else {
        if (
          lastSoldMs !== null &&
          (counted.lastSoldMs === null || lastSoldMs > counted.lastSoldMs)
        ) {
          counted.lastSoldMs = lastSoldMs;
        }
        counted.qtySold12m += qtySold12m;
      }
    }
  }

  if (
    deferredCredits.length > 0 &&
    effectiveWindowEndMs !== null &&
    effectiveWindowStartMs !== null
  ) {
    for (const c of deferredCredits) {
      if (c.dtMs < effectiveWindowStartMs || c.dtMs > effectiveWindowEndMs) continue;
      const key = normalizeNameKey(c.name);
      const existing = creditByCustomer.get(key);
      if (existing) {
        existing.totalUgx += c.amountUgx;
        existing.count += 1;
      } else {
        creditByCustomer.set(key, { name: c.name, totalUgx: c.amountUgx, count: 1 });
      }
    }
  }

  const fileSha256 = options.fileSha256 ?? hasher?.digestHex() ?? '';

  if (rawProductsBySno.size === 0) {
    warnings.push({
      code: 'empty_medicine_list',
      message: 'The medicine_list table had no readable product rows.',
      table: 'medicine_list',
    });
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

  // Convert inventory rows into active lots (> 0, including fractional > 0), negative stock (< 0), and zero count
  const lots: LegacyLot[] = [];
  const negativeStock: LegacyNegativeStockRecord[] = [];
  let zeroStockRowCount = 0;
  let blankStockRowCount = 0;

  for (const [i, inv] of rawInventoryRows.entries()) {
    // Blank, zero and unreadable are told apart (review R5-M1): only a real zero is "zero stock".
    const parsedQty = parseQuantity(inv.qtyRaw);
    if (parsedQty.blank) {
      blankStockRowCount += 1;
      continue;
    }
    if (parsedQty.exact === 0) {
      zeroStockRowCount += 1;
      continue;
    }
    const prod = inv.sno && inv.sno !== '0' ? (rawProductsBySno.get(inv.sno) ?? null) : null;

    if (parsedQty.exact !== null && parsedQty.exact < 0) {
      negativeStock.push({
        legacyProductKey: prod?.legacyKey ?? null,
        productName: prod?.brandName ?? `(Unlinked sno ${inv.sno || '0'})`,
        batchNo: cleanDisplayText(inv.batch) || null,
        quantity: parsedQty.value ?? Math.trunc(parsedQty.exact),
      });
      continue;
    }

    // exact > 0 -> active lot (preserve fractional quantities for owner review!). A value that is
    // not a quantity keeps its row, at 0 until the owner types the quantity in the review.
    const qtyRaw = inv.qtyRaw === null || inv.qtyRaw === undefined ? '' : String(inv.qtyRaw);
    if (parsedQty.unreadable) {
      warnings.push(unreadableQuantityWarning(i + 1, 'qty', qtyRaw, 'inventory'));
    }
    const exactQty = parsedQty.exact ?? 0;
    const qtyWhole = Math.floor(exactQty);
    const cost = parseCostUgx(inv.costRaw);
    const expiry = normalizeLegacyExpiry(inv.expiryRaw);
    const flags: LegacyLotFlag[] = [];
    if (parsedQty.unitWord) flags.push('quantity_had_unit');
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
      quantity: qtyWhole,
      exactQuantity: parsedQty.fractional ? exactQty : null,
      fractionalQuantity: parsedQty.fractional,
      ...quantityNote(parsedQty, qtyRaw),
      costPerBaseUnitUgx: cost.costUgx,
      costRawTotalExact: exactQty * cost.exactCost,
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
      asOfHint:
        resolvedAsOf === null && latestSaleMsOverall !== null
          ? new Date(latestSaleMsOverall).toISOString()
          : null,
      generatedAt: header.generationTimeIso,
      serverVersion: header.serverVersion,
    },
    products,
    lots,
    suppliers,
    warnings,
    negativeStock,
    zeroStockRowCount,
    blankStockRowCount,
    wholesaleCredit12m,
  };
}

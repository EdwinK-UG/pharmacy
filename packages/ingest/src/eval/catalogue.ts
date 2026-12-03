import type { MatchableProduct } from '../matcher.js';
import { parseCsvText } from '../tabular.js';

const HEADS: Record<string, string[]> = {
  id: ['id', 'product_id', 'productid', 'sku', 'code'],
  brand: ['brand_name', 'brand', 'name', 'product', 'product_name', 'description'],
  generic: ['generic_name', 'generic', 'inn'],
  strength: ['strength'],
  form: ['dosage_form', 'form'],
  pack: ['pack_base_qty', 'pack', 'base_qty'],
};

/**
 * Reads a catalogue CSV for the evaluation (`--catalogue`). Columns, any order, header names
 * case-insensitive: `id` (optional, defaults to the row number), `brand_name` (or name/product),
 * `generic_name`, `strength`, `dosage_form`, `pack_base_qty`.
 */
export function parseCatalogueCsv(text: string): MatchableProduct[] {
  const rows = parseCsvText(text);
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  const col = (key: keyof typeof HEADS): number =>
    header.findIndex((h) => (HEADS[key] ?? []).includes(h));
  const iId = col('id');
  const iBrand = col('brand');
  const iGeneric = col('generic');
  const iStrength = col('strength');
  const iForm = col('form');
  const iPack = col('pack');
  if (iBrand < 0) throw new Error('Catalogue CSV needs a brand_name (or name/product) column');
  const out: MatchableProduct[] = [];
  for (const [n, row] of rows.slice(1).entries()) {
    const brand = (row[iBrand] ?? '').trim();
    if (!brand) continue;
    const baseQty = iPack >= 0 ? Number.parseInt(row[iPack] ?? '', 10) || 1 : 1;
    out.push({
      id: iId >= 0 && (row[iId] ?? '').trim() ? (row[iId] ?? '').trim() : `row-${String(n + 1)}`,
      brandName: brand,
      genericName: iGeneric >= 0 ? (row[iGeneric] ?? '').trim() || null : null,
      strength: iStrength >= 0 ? (row[iStrength] ?? '').trim() || null : null,
      dosageForm: iForm >= 0 ? (row[iForm] ?? '').trim() || null : null,
      barcodes: [],
      units: [{ level: 'unit', baseQty, name: 'Unit' }],
    });
  }
  return out;
}

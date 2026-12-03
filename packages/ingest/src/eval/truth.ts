/**
 * Ground truth for the reader evaluation: one JSON per invoice (the format the product owner's
 * private set uses; the synthetic fixtures under `fixtures/synthetic-invoices` use it too).
 *
 * Optional extras the harness understands: a line's `product_id` (catalogue id, NDA number or
 * non-drug id the description should match) and `catalogue`-independent `supplier` labels.
 */
export interface TruthImage {
  file: string;
  page?: number;
  role?: string;
}

export interface TruthLine {
  description: string;
  pack?: string | null;
  qty?: number | null;
  free_qty?: number | null;
  batch?: string | null;
  /** `YYYY-MM` */
  expiry?: string | null;
  expiry_raw?: string | null;
  unit_price?: number | null;
  amount?: number | null;
  row_no?: number | null;
  page?: number | null;
  /** Fields the person who wrote the truth is not sure of: not scored. */
  uncertain?: string[];
  /** Optional: what the description should be matched to (catalogue id, NDA number, non-drug id). */
  product_id?: string | null;
}

export interface TruthInvoice {
  supplier: string;
  invoice_number?: string | null;
  invoice_date?: string | null;
  currency?: string | null;
  images: TruthImage[];
  line_items: TruthLine[];
  /**
   * How much of the invoice the truth covers: "not transcribed ..." (no lines; the batch and expiry
   * columns may still be known) or "partly transcribed ..." (only some pages). Precision is not
   * counted on lines the truth does not cover.
   */
  line_items_status?: string | null;
  totals?: { grand_total?: number | null } | null;
  has_batch_numbers?: boolean;
  pen_marks?: unknown;
  layout_notes?: string | null;
}

export function parseTruthInvoice(json: unknown, label = 'truth'): TruthInvoice {
  if (typeof json !== 'object' || json === null) throw new Error(`${label}: not an object`);
  const o = json as Record<string, unknown>;
  if (typeof o['supplier'] !== 'string') throw new Error(`${label}: "supplier" must be a string`);
  if (!Array.isArray(o['images']) || o['images'].length === 0) {
    throw new Error(`${label}: "images" must list at least one image`);
  }
  if (!Array.isArray(o['line_items'])) throw new Error(`${label}: "line_items" must be an array`);
  for (const im of o['images'] as Array<Record<string, unknown>>) {
    if (typeof im['file'] !== 'string') throw new Error(`${label}: every image needs a "file"`);
  }
  for (const [i, li] of (o['line_items'] as Array<Record<string, unknown>>).entries()) {
    if (typeof li['description'] !== 'string') {
      throw new Error(`${label}: line_items[${String(i)}] needs a "description"`);
    }
  }
  return json as TruthInvoice;
}

import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';

/**
 * The goods received note as a record (ADR-022, part D): what the 2014 licensing regulations ask a
 * wholesale/retail pharmacy to keep for each receipt, in one place a person can read and export.
 * Every field here is stored on the GRN or its lines (nothing is derived from the product master
 * later, so a renamed product never rewrites an old receipt).
 */
export interface GrnRecordLine {
  /** The line as the supplier's invoice named it. */
  description: string;
  /** The catalogue product with its strength and form, as of today (for identification). */
  product: string;
  packText: string;
  batchNo: string;
  /** YYYY-MM-DD */
  expiryDate: string;
  receivedQty: number;
  freeQty: number;
  unitLevel: string;
  unitCostUgx: number;
  lineTotalUgx: number;
  discrepancyReason: string | null;
}

export interface GrnRecord {
  grnId: string;
  grnNo: string;
  supplier: string;
  invoiceNo: string;
  invoiceDate: string;
  /** Who posted (verified) the receipt: the person's name, or the id if the user is gone. */
  receivedBy: string;
  /** When it was posted (ISO UTC). */
  receivedAt: string;
  totalUgx: number;
  lines: GrnRecordLine[];
}

export async function loadGrnRecord(
  db: Kysely<LedgerDatabase>,
  grnId: string,
): Promise<GrnRecord | null> {
  const grn = await db
    .selectFrom('grns')
    .innerJoin('suppliers', 'suppliers.id', 'grns.supplier_id')
    .leftJoin('users', 'users.id', 'grns.verified_by')
    .select([
      'grns.id as id',
      'grns.grn_no as grn_no',
      'suppliers.name as supplier',
      'grns.invoice_no as invoice_no',
      'grns.invoice_date as invoice_date',
      'grns.verified_by as verified_by',
      'users.display_name as user_name',
      'grns.posted_at as posted_at',
      'grns.total_ugx as total_ugx',
    ])
    .where('grns.id', '=', grnId)
    .executeTakeFirst();
  if (!grn) return null;
  const lines = await db
    .selectFrom('grn_lines')
    .leftJoin('products', 'products.id', 'grn_lines.product_id')
    .select([
      'grn_lines.id as id',
      'grn_lines.description as description',
      'products.brand_name as brand_name',
      'products.strength_value as strength_value',
      'products.strength_unit as strength_unit',
      'products.dosage_form as dosage_form',
      'grn_lines.pack_text as pack_text',
      'grn_lines.batch_no as batch_no',
      'grn_lines.expiry_date as expiry_date',
      'grn_lines.received_qty as received_qty',
      'grn_lines.free_qty as free_qty',
      'grn_lines.unit_level as unit_level',
      'grn_lines.unit_cost_ugx as unit_cost_ugx',
      'grn_lines.line_total_ugx as line_total_ugx',
      'grn_lines.discrepancy_reason as discrepancy_reason',
    ])
    .where('grn_lines.grn_id', '=', grnId)
    .orderBy('grn_lines.id', 'asc')
    .execute();
  return {
    grnId: grn.id,
    grnNo: grn.grn_no,
    supplier: grn.supplier,
    invoiceNo: grn.invoice_no,
    invoiceDate: grn.invoice_date,
    receivedBy: grn.user_name ?? grn.verified_by,
    receivedAt: grn.posted_at,
    totalUgx: grn.total_ugx,
    lines: lines.map((l) => ({
      description: l.description,
      product: [
        l.brand_name ?? l.description,
        l.strength_value ? `${l.strength_value}${l.strength_unit ?? ''}` : '',
        l.dosage_form ?? '',
      ]
        .filter((p) => p !== '')
        .join(' '),
      packText: l.pack_text ?? '',
      batchNo: l.batch_no,
      expiryDate: l.expiry_date,
      receivedQty: l.received_qty,
      freeQty: l.free_qty,
      unitLevel: l.unit_level,
      unitCostUgx: l.unit_cost_ugx,
      lineTotalUgx: l.line_total_ugx,
      discrepancyReason: l.discrepancy_reason,
    })),
  };
}

/**
 * A CSV cell. Text that starts with `=`, `+`, `-` or `@` would run as a formula in a spreadsheet,
 * and descriptions now come from invoices read by a model, so such text gets a leading apostrophe.
 * Numbers are written as numbers.
 */
const cell = (v: string | number): string => {
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * One GRN as a CSV an inspector or a bookkeeper can open (one row per line, the receipt's fields
 * repeated on each). A test build puts its stamp on the first row (ADR-016).
 */
export function grnRecordCsv(record: GrnRecord, testStamp?: string | null): string {
  const head = [
    'GRN',
    'Supplier',
    'Invoice no',
    'Invoice date',
    'Received by',
    'Received at',
    'Product',
    'Invoice description',
    'Pack',
    'Batch',
    'Expiry',
    'Received qty',
    'Free qty',
    'Unit',
    'Unit cost UGX',
    'Line total UGX',
    'Discrepancy',
  ];
  const rows = record.lines.map((l) =>
    [
      record.grnNo,
      record.supplier,
      record.invoiceNo,
      record.invoiceDate,
      record.receivedBy,
      record.receivedAt,
      l.product,
      l.description,
      l.packText,
      l.batchNo,
      l.expiryDate,
      l.receivedQty,
      l.freeQty,
      l.unitLevel,
      l.unitCostUgx,
      l.lineTotalUgx,
      l.discrepancyReason ?? '',
    ]
      .map(cell)
      .join(','),
  );
  return [...(testStamp ? [cell(testStamp)] : []), head.join(','), ...rows].join('\n') + '\n';
}

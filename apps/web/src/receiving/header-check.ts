import type { CloudHeaderField, CloudInvoiceHeader } from '@dawa/cloud-reading';

/**
 * Cloud reading Max (ADR-040): the invoice details (supplier, number, date, total) that the check
 * changed or called unclear. Shown amber with the reason, like changed line values, so a total the
 * check "corrected" can never look as if it simply matched the lines.
 */
export interface HeaderCheck {
  fields: CloudHeaderField[];
  notes: string[];
}

/**
 * The header check of a cloud read. `previous` is the check of the pages already on screen, when
 * this read is the next page of the same invoice. Null when nothing needs a look.
 */
export function headerCheckFrom(
  header: CloudInvoiceHeader,
  previous: HeaderCheck | null = null,
): HeaderCheck | null {
  const fields = new Set<CloudHeaderField>(previous?.fields ?? []);
  for (const f of header.uncertain ?? []) fields.add(f);
  const notes = [...(previous?.notes ?? []), ...(header.reviewNotes ?? [])];
  if (fields.size === 0 && notes.length === 0) return null;
  const order: CloudHeaderField[] = ['supplier', 'invoiceNo', 'invoiceDate', 'total'];
  return { fields: order.filter((f) => fields.has(f)), notes };
}

/** Whether a header field is shown amber. */
export function headerNeedsCheck(check: HeaderCheck | null, field: CloudHeaderField): boolean {
  return check?.fields.includes(field) ?? false;
}

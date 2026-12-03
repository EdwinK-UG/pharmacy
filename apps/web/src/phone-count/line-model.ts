import { NO_EXPIRY_DATE, type CountLine } from '@dawa/core';
import { parseOptionalUgx, parseQty, readExpiry } from '../stock/opening-model.js';
import type { CountLineValues } from '../stock/CountLineFields.js';

/** One line being typed on the phone, turned into a line of the count file (or a plain reason why not). */

export interface DraftItem {
  /** Set for a product of the count pack. */
  productId?: string;
  /** Set for an item the phone did not know. */
  newItem?: { name: string; strength?: string; form?: string; ndaNo?: string };
  barcode: string;
  /** A product that may have no expiry (pack product of a non-medicine kind, or any new item). */
  mayHaveNoExpiry: boolean;
  /** Unit level -> units of base (pack products only); used to read the cost per unit. */
}

export type BuildLineResult =
  | { ok: true; line: CountLine; expired: boolean }
  | { ok: false; error: string };

export function buildLine(args: {
  item: DraftItem;
  values: CountLineValues;
  lineId: string;
  countedAt: string;
  todayIso: string;
}): BuildLineResult {
  const { item, values } = args;
  const qty = parseQty(values.qty);
  if (qty === null) return { ok: false, error: 'Quantity must be a whole number above zero.' };
  const exp = readExpiry(values.expiry, args.todayIso, item.mayHaveNoExpiry && values.noExpiry);
  if (!exp.iso) return { ok: false, error: exp.problem ?? 'Expiry is required.' };
  const cost = parseOptionalUgx(values.cost);
  if (cost === 'bad')
    return { ok: false, error: 'Cost must be a whole UGX amount, or left empty.' };
  if (item.newItem && item.newItem.name.trim().length < 2) {
    return { ok: false, error: 'Type the name of the item (at least 2 letters).' };
  }
  if (!item.productId && !item.newItem) return { ok: false, error: 'Pick the item first.' };
  const line: CountLine = {
    lineId: args.lineId,
    countedAt: args.countedAt,
    barcode: item.barcode,
    ...(item.productId ? { productId: item.productId } : {}),
    ...(item.newItem
      ? {
          newItem: {
            name: item.newItem.name.trim(),
            ...(item.newItem.strength ? { strength: item.newItem.strength } : {}),
            ...(item.newItem.form ? { form: item.newItem.form } : {}),
            ...(item.newItem.ndaNo ? { ndaNo: item.newItem.ndaNo } : {}),
          },
        }
      : {}),
    unitLevel: values.unitLevel,
    unitQty: qty,
    expiry: exp.iso,
    batchNo: values.batch.trim(),
    costPerUnitUgx: cost,
  };
  return { ok: true, line, expired: exp.iso !== NO_EXPIRY_DATE && exp.expired };
}

/** What a line says, for noticing that it changed after it was sent. */
export function lineSignature(l: CountLine): string {
  return JSON.stringify([
    l.productId ?? null,
    l.newItem ?? null,
    l.barcode,
    l.unitLevel,
    l.unitQty,
    l.expiry,
    l.batchNo,
    l.costPerUnitUgx,
  ]);
}

/** Signatures of every line, as they were when the count was sent. */
export function signatures(lines: ReadonlyArray<CountLine>): Record<string, string> {
  return Object.fromEntries(lines.map((l) => [l.lineId, lineSignature(l)]));
}

/** Lines never sent, or changed since they were sent (a deleted line is not "unsent"). */
export function unsentLines(
  lines: ReadonlyArray<CountLine>,
  sent: Readonly<Record<string, string>> | undefined,
): CountLine[] {
  return lines.filter((l) => sent?.[l.lineId] !== lineSignature(l));
}

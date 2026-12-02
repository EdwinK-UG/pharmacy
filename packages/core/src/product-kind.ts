import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';

/**
 * What a product IS (P1b). A pharmacy sells many things that are not medicines: cannulas,
 * syringes, gloves, gauze, test kits, condoms, sunscreen, supplements. Only a medicine has a
 * generic, a strength, a dose label and a mandatory expiry; the others may have no expiry at all.
 */
export const PRODUCT_KINDS = [
  'medicine',
  'medical_device_consumable',
  'cosmetic_personal_care',
  'supplement',
  'other',
] as const;
export type ProductKind = (typeof PRODUCT_KINDS)[number];

export const PRODUCT_KIND_LABELS: Record<ProductKind, string> = {
  medicine: 'Medicine',
  medical_device_consumable: 'Medical device / consumable',
  cosmetic_personal_care: 'Cosmetic / personal care',
  supplement: 'Supplement',
  other: 'Other',
};

export function isProductKind(v: string): v is ProductKind {
  return (PRODUCT_KINDS as readonly string[]).includes(v);
}

/** Every kind except `medicine`: no generic, strength or dose label, expiry optional. */
export function isNonMedicine(kind: string | null | undefined): boolean {
  return kind !== undefined && kind !== null && kind !== 'medicine' && isProductKind(kind);
}

/**
 * The expiry stored for stock that has none (a cannula, a box of gloves). It is a real, far-away
 * date, so everything that compares dates keeps working with no special case: it is never expired,
 * never inside an alert window, always passes a shelf-life check, and FEFO sorts it AFTER every
 * dated batch (and, among such batches, oldest received first: batch ids are time-ordered).
 * The screens print it as "No expiry" and the expiry reports leave it out.
 */
export const NO_EXPIRY_DATE = '9999-12-31';

export function hasExpiry(expiryDate: string): boolean {
  return expiryDate !== NO_EXPIRY_DATE;
}

/** `06/2028`, or `No expiry`. */
export function expiryText(expiryDate: string): string {
  if (!hasExpiry(expiryDate)) return 'No expiry';
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(expiryDate);
  return m?.[1] && m[2] ? `${m[2]}/${m[1]}` : expiryDate;
}

/**
 * A MEDICINE always needs a real expiry (FEFO and the expiry block depend on it): the command bus
 * refuses stock with no expiry for any product that is not marked as a non-medicine kind.
 */
export async function guardExpiryForKind(
  trx: Transaction<LedgerDatabase>,
  productId: string,
  expiryDate: string,
  what: string,
): Promise<void> {
  if (hasExpiry(expiryDate)) return;
  const product = await trx
    .selectFrom('products')
    .select(['kind', 'brand_name'])
    .where('id', '=', productId)
    .executeTakeFirst();
  if (!product || !isNonMedicine(product.kind)) {
    throw new Error(
      `${what}: ${product?.brand_name ?? productId} is a medicine, so it needs an expiry date. Only a medical device, cosmetic, supplement or other non-medicine item may have no expiry.`,
    );
  }
}

/**
 * SQL for a product's report category: its therapeutic class when it has one, else the name of its
 * kind (a cannula is "Medical devices / consumables", not "Uncategorised"). `p` is the products alias.
 */
export const PRODUCT_CATEGORY_SQL =
  "COALESCE(NULLIF(p.therapeutic_class, ''), CASE p.kind WHEN 'medical_device_consumable' THEN 'Medical devices / consumables' WHEN 'cosmetic_personal_care' THEN 'Cosmetics / personal care' WHEN 'supplement' THEN 'Supplements' WHEN 'other' THEN 'Other items' ELSE 'Uncategorised' END)";

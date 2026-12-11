/** The fields of a cart line a discount touches (see `CartLine` in RetailPos.tsx). */
export interface DiscountableLine {
  lineKey: string;
  qty: number;
  unitPriceUgx: number;
  discountUgx: number;
  discountReason?: string | null;
}

/**
 * Puts an approved discount on the line it was asked for, found by its key, never by its place in
 * the cart: the approval dialog is async, and lines can move meanwhile (a scan, a FEFO regroup).
 * The amount is capped at the line's gross as it is NOW. Null when that line is no longer in the
 * cart (it was rebuilt or removed): the caller asks for the discount again.
 */
export function applyLineDiscount<L extends DiscountableLine>(
  cart: readonly L[],
  lineKey: string,
  discountUgx: number,
  reason: string | null,
): L[] | null {
  if (!cart.some((l) => l.lineKey === lineKey)) return null;
  return cart.map((l) =>
    l.lineKey === lineKey
      ? {
          ...l,
          discountUgx: Math.max(0, Math.min(Math.trunc(discountUgx), l.qty * l.unitPriceUgx)),
          discountReason: reason,
        }
      : l,
  );
}

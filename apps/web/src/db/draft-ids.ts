/**
 * `parked_carts` rows holding the in-progress wholesale order. Kept under a distinct prefix so
 * the retail POS never mistakes the wholesale draft for one of its parked carts.
 */
export const WHOLESALE_DRAFT_CART_ID = 'wholesale-draft';

export function isWholesaleDraftId(id: string): boolean {
  return id.startsWith('wholesale-');
}

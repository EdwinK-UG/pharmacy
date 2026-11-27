/** Integer Ugandan Shillings (no decimals). */
export type Ugx = number & { readonly __brand: 'Ugx' };

/** Integer quantity in a product's smallest base unit (e.g. tablet, ml). */
export type BaseQty = number & { readonly __brand: 'BaseQty' };

export function ugx(amount: number): Ugx {
  if (!Number.isSafeInteger(amount)) {
    throw new RangeError(`UGX amount must be a safe integer, received: ${String(amount)}`);
  }
  return amount as Ugx;
}

export function baseQty(qty: number): BaseQty {
  if (!Number.isSafeInteger(qty)) {
    throw new RangeError(`BaseQty must be a safe integer, received: ${String(qty)}`);
  }
  return qty as BaseQty;
}

export function formatUgx(amount: Ugx): string {
  return `UGX ${amount.toLocaleString('en-UG')}`;
}

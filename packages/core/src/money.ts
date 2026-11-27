/** Integer Ugandan Shillings (no decimals). */
export type Ugx = number & { readonly __brand: 'Ugx' };

export const ZERO_UGX = 0 as Ugx;

export type UgxRoundingStep = 0 | 50 | 100 | 500;

export function ugx(amount: number): Ugx {
  if (!Number.isSafeInteger(amount)) {
    throw new RangeError(`UGX amount must be a safe integer, received: ${String(amount)}`);
  }
  return amount as Ugx;
}

export function addUgx(a: Ugx, b: Ugx): Ugx {
  return ugx((a as number) + (b as number));
}

export function subUgx(a: Ugx, b: Ugx): Ugx {
  return ugx((a as number) - (b as number));
}

export function mulUgx(unitPrice: Ugx, qty: number): Ugx {
  if (!Number.isSafeInteger(qty)) {
    throw new RangeError(`Quantity multiplier must be a safe integer, received: ${String(qty)}`);
  }
  return ugx((unitPrice as number) * qty);
}

export function sumUgx(amounts: readonly Ugx[]): Ugx {
  let total = 0;
  for (const a of amounts) {
    total += a as number;
  }
  return ugx(total);
}

/**
 * Computes an integer UGX discount from basis points (e.g. 1000 bps = 10.00%, 250 bps = 2.50%)
 * using exact integer half-up rounding (zero floating-point money).
 */
export function percentBpsUgx(amount: Ugx, bps: number): Ugx {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10_000) {
    throw new RangeError(`Basis points must be an integer in [0, 10000], received: ${String(bps)}`);
  }
  const numerator = BigInt(amount) * BigInt(bps);
  const absNum = numerator < 0n ? -numerator : numerator;
  const rounded = (absNum + 5000n) / 10_000n;
  const signed = numerator < 0n ? -rounded : rounded;
  return ugx(Number(signed));
}

/**
 * Rounds an integer UGX amount half-up to the nearest step (0 = no rounding, 50, 100, or 500 UGX).
 * Returns both the rounded total and the signed rounding delta (rounded - original).
 */
export function roundUgx(amount: Ugx, step: UgxRoundingStep): { rounded: Ugx; roundingDelta: Ugx } {
  if (step === 0) {
    return { rounded: amount, roundingDelta: ZERO_UGX };
  }
  const n = amount as number;
  const sign = n < 0 ? -1 : 1;
  const abs = Math.abs(n);
  const rem = abs % step;
  const roundedAbs = rem * 2 >= step ? abs + (step - rem) : abs - rem;
  const rounded = ugx(sign * roundedAbs);
  return { rounded, roundingDelta: subUgx(rounded, amount) };
}

/**
 * Divides an integer UGX amount by a positive integer divisor using exact BigInt
 * half-up rounding (zero floating-point money).
 */
export function divRoundHalfUpUgx(amount: Ugx, divisor: number): Ugx {
  if (!Number.isSafeInteger(divisor) || divisor <= 0) {
    throw new RangeError(`Divisor must be a positive safe integer, received: ${String(divisor)}`);
  }
  const num = BigInt(amount);
  const den = BigInt(divisor);
  const absNum = num < 0n ? -num : num;
  const quotient = (absNum + den / 2n) / den;
  const signed = num < 0n ? -quotient : quotient;
  return ugx(Number(signed));
}

export function formatUgx(amount: Ugx): string {
  return `UGX ${(amount as number).toLocaleString('en-UG')}`;
}

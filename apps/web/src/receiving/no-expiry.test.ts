import { describe, expect, it } from 'vitest';
import { noExpiryAfterRematch, showNoExpiryTick } from './no-expiry.js';

const optional = new Set(['cannula', 'gloves']);

describe('Receive: "No expiry" never gets stuck', () => {
  it('is cleared when the line is re-matched to a medicine, or to nothing', () => {
    expect(noExpiryAfterRematch(true, 'paracetamol', optional)).toBe(false);
    expect(noExpiryAfterRematch(true, null, optional)).toBe(false);
  });

  it('is kept when the new product may have no expiry, and never set by a re-match', () => {
    expect(noExpiryAfterRematch(true, 'gloves', optional)).toBe(true);
    expect(noExpiryAfterRematch(false, 'gloves', optional)).toBe(false);
    expect(noExpiryAfterRematch(undefined, 'gloves', optional)).toBeUndefined();
  });

  it('shows the tick for a non-medicine, and for any line that already has it set', () => {
    expect(showNoExpiryTick({ matchedProductId: 'cannula' }, optional)).toBe(true);
    expect(showNoExpiryTick({ matchedProductId: 'paracetamol' }, optional)).toBe(false);
    expect(showNoExpiryTick({ matchedProductId: null }, optional)).toBe(false);
    // Already ticked but the product is a medicine (or unmatched): the tick stays so it can be undone.
    expect(showNoExpiryTick({ matchedProductId: 'paracetamol', noExpiry: true }, optional)).toBe(
      true,
    );
    expect(showNoExpiryTick({ matchedProductId: null, noExpiry: true }, optional)).toBe(true);
  });
});

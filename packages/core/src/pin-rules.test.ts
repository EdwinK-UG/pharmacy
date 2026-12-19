import { describe, expect, it } from 'vitest';
import { isShortPinFor, LONG_PIN_LENGTH, needsLongPin, pinProblemFor } from './pin-rules.js';

describe('PIN length by role', () => {
  it('asks the owner and pharmacists for 6 digits', () => {
    expect(LONG_PIN_LENGTH).toBe(6);
    expect(needsLongPin('owner')).toBe(true);
    expect(needsLongPin('pharmacist')).toBe(true);
    expect(pinProblemFor('1234', 'owner')).toMatch(/6-digit/);
    expect(pinProblemFor('12345', 'pharmacist')).toMatch(/6-digit/);
    expect(pinProblemFor('123456', 'owner')).toBeNull();
  });

  it('keeps 4 to 6 digits for other roles', () => {
    expect(needsLongPin('cashier')).toBe(false);
    expect(pinProblemFor('1234', 'cashier')).toBeNull();
    expect(pinProblemFor('123', 'cashier')).toMatch(/4 to 6/);
    expect(pinProblemFor('12a4', 'dispenser')).toMatch(/digits only/);
  });

  it('spots a short PIN that still signs in', () => {
    expect(isShortPinFor('owner', '1234')).toBe(true);
    expect(isShortPinFor('owner', '123456')).toBe(false);
    expect(isShortPinFor('stock_clerk', '1234')).toBe(false);
  });
});

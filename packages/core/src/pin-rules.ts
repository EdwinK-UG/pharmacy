import { pinProblem } from './credentials.js';
import { PASSWORD_ROLES, type Role } from './permissions.js';

/** The owner and pharmacists sign in and approve with a 6-digit PIN. */
export const LONG_PIN_LENGTH = 6;

/** Does this role use the 6-digit PIN? */
export function needsLongPin(role: Role): boolean {
  return PASSWORD_ROLES.includes(role);
}

/**
 * The PIN rule for one role: every PIN has 4 to 6 digits, and the owner's and pharmacists' have 6.
 * Used wherever a PIN is set (first run, adding a user, a PIN reset, My PIN, restore).
 */
export function pinProblemFor(pin: string, role: Role): string | null {
  const basic = pinProblem(pin);
  if (basic) return basic;
  if (needsLongPin(role) && pin.length < LONG_PIN_LENGTH) {
    return `The owner and pharmacists use a ${String(LONG_PIN_LENGTH)}-digit PIN`;
  }
  return null;
}

/** A PIN that worked but is shorter than this role now uses: the person is asked to change it. */
export function isShortPinFor(role: Role, pin: string): boolean {
  return needsLongPin(role) && pin.length < LONG_PIN_LENGTH;
}

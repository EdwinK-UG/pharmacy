/**
 * The owner and pharmacists now use a 6-digit PIN. Someone who still signs in with a shorter one is
 * asked to change it until they do. Someone who signs in with the PIN from before PINs were kept on
 * each till is asked to choose a new one too. Kept in memory: it is set again at each sign-in.
 */
import { isShortPinFor, LONG_PIN_LENGTH, type Role } from '@dawa/core';
import { useSyncExternalStore } from 'react';

interface PinNotice {
  userId: string;
  /** Digits of a PIN shorter than this role uses, or 0 when only the till part applies. */
  digits: number;
  /** Signed in with the PIN shared by every till, not one set on this till. */
  shared: boolean;
}

let shortFor: PinNotice | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** Called after every PIN sign-in with the PIN that worked. */
export function noteSignInPin(userId: string, role: Role, pin: string, onThisDevice = true): void {
  const short = isShortPinFor(role, pin);
  const next =
    short || !onThisDevice
      ? { userId, digits: short ? pin.length : 0, shared: !onThisDevice }
      : null;
  if (next === null && shortFor === null) return;
  shortFor = next;
  notify();
}

/** Called after the person sets a new PIN. */
export function clearShortPin(): void {
  if (shortFor === null) return;
  shortFor = null;
  notify();
}

export function shortPinText(digits: number): string {
  return `Your PIN has ${String(digits)} digits. The owner and pharmacists now use a ${String(LONG_PIN_LENGTH)}-digit PIN. Change it in Users, under My PIN.`;
}

export const SHARED_PIN_TEXT =
  'PINs are now kept on each till. Please choose a new PIN in Users, under My PIN.';

/** What to tell this person about their PIN, or null. */
export function pinNoticeText(notice: { digits: number; shared: boolean }): string {
  return notice.digits > 0 ? shortPinText(notice.digits) : SHARED_PIN_TEXT;
}

function snapshot(): PinNotice | null {
  return shortFor;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Why this person is asked to change their PIN, or null. */
export function useShortPin(userId: string | null | undefined): PinNotice | null {
  const v = useSyncExternalStore(subscribe, snapshot, snapshot);
  return v !== null && v.userId === userId ? v : null;
}

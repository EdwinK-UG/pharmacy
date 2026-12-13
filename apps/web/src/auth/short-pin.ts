/**
 * The owner and pharmacists now use a 6-digit PIN. Someone who still signs in with a shorter one is
 * asked to change it until they do. Kept in memory: it is set again at each sign-in.
 */
import { isShortPinFor, LONG_PIN_LENGTH, type Role } from '@dawa/core';
import { useSyncExternalStore } from 'react';

let shortFor: { userId: string; digits: number } | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** Called after every PIN sign-in with the PIN that worked. */
export function noteSignInPin(userId: string, role: Role, pin: string): void {
  const next = isShortPinFor(role, pin) ? { userId, digits: pin.length } : null;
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

function snapshot(): { userId: string; digits: number } | null {
  return shortFor;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The digits of the short PIN this person signed in with, or null. */
export function useShortPin(userId: string | null | undefined): number | null {
  const v = useSyncExternalStore(subscribe, snapshot, snapshot);
  return v !== null && v.userId === userId ? v.digits : null;
}

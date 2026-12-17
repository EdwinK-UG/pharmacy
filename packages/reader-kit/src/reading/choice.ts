import type { CloudAllowance } from '@dawa/cloud-reading';
import type { ReadingMode } from '@dawa/core';
import { useSyncExternalStore } from 'react';

/**
 * The reading choice made at the capture button (ADR-022): it applies to this page session, over
 * the shop setting and this computer's saved choice, until the person makes it their default. Also
 * remembers the allowance the cloud reader last reported, for the status chip.
 */
interface State {
  session: ReadingMode | null;
  allowance: CloudAllowance | null;
}
let state: State = { session: null, allowance: null };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  for (const l of listeners) l();
};

export const getSessionChoice = (): ReadingMode | null => state.session;
export const setSessionChoice = (m: ReadingMode | null): void => set({ session: m });
export const setLastAllowance = (a: CloudAllowance | null): void => set({ allowance: a });
export const getLastAllowance = (): CloudAllowance | null => state.allowance;

export function useReadingChoiceState(): State {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state,
  );
}

/** Test hook. */
export function resetReadingChoice(): void {
  state = { session: null, allowance: null };
}

/** The chip's words. Pure so it is tested. */
export function statusLabel(
  mode: ReadingMode,
  online: boolean,
  allowance: CloudAllowance | null,
): { text: string; tone: 'ok' | 'low' | 'neutral' } {
  if (mode === 'offline') return { text: 'Offline reading', tone: 'neutral' };
  if (!online) return { text: 'Offline: no internet', tone: 'low' };
  if (allowance && !allowance.entitled && allowance.limit !== undefined) {
    const left = Math.max(0, allowance.limit - (allowance.used ?? 0));
    return { text: `Trial: ${String(left)} left this month`, tone: left === 0 ? 'low' : 'neutral' };
  }
  return { text: 'Cloud reading', tone: 'ok' };
}

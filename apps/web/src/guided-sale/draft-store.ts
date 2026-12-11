/**
 * The guided-sale notes for the customer at the counter now: which conditions, which steps were
 * ticked, which danger signs, which suggestions were added or put aside. Kept outside React state
 * so the sale code can take it at checkout without the panel being mounted, so nothing re-renders
 * the till, and so the notes survive the panel leaving the screen (another page, a folded panel).
 *
 * The notes follow the cart: parking a cart parks its notes under the parked cart's id, and
 * opening that cart again brings them back. Parked notes live in memory only, so a reload starts
 * the parked customer's guide again (the cart itself is kept in the database).
 */
import { emptyGuidedSaleDraft, type GuidedSaleDraft } from '@dawa/core';

export interface GuidedCounterState {
  draft: GuidedSaleDraft;
  /** Which of the combined danger signs are ticked (indexes into the combined list). */
  dangerTicks: ReadonlySet<number>;
  /** Changes every time a different customer's notes come to the counter. */
  generation: number;
}

const NO_TICKS: ReadonlySet<number> = new Set();

let state: GuidedCounterState = {
  draft: emptyGuidedSaleDraft(),
  dangerTicks: NO_TICKS,
  generation: 0,
};
let ownerUserId: string | null = null;
let folded = false;
const parked = new Map<string, { draft: GuidedSaleDraft; dangerTicks: ReadonlySet<number> }>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

/** Has the dispenser started anything for this customer? */
export function guidedDraftStarted(d: GuidedSaleDraft): boolean {
  return (
    d.conditions.length > 0 ||
    d.ticked.size > 0 ||
    d.currentStep > 0 ||
    d.dangerSigns > 0 ||
    d.suggestions.some((s) => s.outcome !== 'shown')
  );
}

function setCounter(draft: GuidedSaleDraft, dangerTicks: ReadonlySet<number>): void {
  state = { draft, dangerTicks, generation: state.generation + 1 };
  emit();
}

export function getGuidedState(): GuidedCounterState {
  return state;
}

export function getGuidedDraft(): GuidedSaleDraft {
  return state.draft;
}

export function subscribeGuidedDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Replace the draft with a new object (never mutate the old one). */
export function updateGuidedDraft(fn: (d: GuidedSaleDraft) => GuidedSaleDraft): void {
  state = { ...state, draft: fn(state.draft) };
  emit();
}

/** Tick or untick one danger sign; the draft keeps the count. */
export function toggleGuidedDangerSign(index: number): void {
  const next = new Set(state.dangerTicks);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  state = { ...state, dangerTicks: next, draft: { ...state.draft, dangerSigns: next.size } };
  emit();
}

/** Clear the danger ticks (the conditions changed, so the list of signs changed). */
export function clearGuidedDangerSigns(): void {
  if (state.dangerTicks.size === 0 && state.draft.dangerSigns === 0) return;
  state = { ...state, dangerTicks: NO_TICKS, draft: { ...state.draft, dangerSigns: 0 } };
  emit();
}

/** A new customer at the counter: empty notes. */
export function resetGuidedDraft(): void {
  setCounter(emptyGuidedSaleDraft(), NO_TICKS);
}

/**
 * The person signed in at the till. A different person starts a new customer; the same person
 * coming back to the Sell page keeps the notes they were working on.
 */
export function claimGuidedDraft(userId: string): void {
  if (ownerUserId === userId) return;
  ownerUserId = userId;
  parked.clear();
  resetGuidedDraft();
}

/** Park the notes with the cart that was just parked under `cartId`; the counter starts empty. */
export function parkGuidedDraft(cartId: string): void {
  if (guidedDraftStarted(state.draft)) {
    parked.set(cartId, { draft: state.draft, dangerTicks: state.dangerTicks });
  }
  resetGuidedDraft();
}

/** Bring back the notes of the parked cart `cartId` (empty if it had none). */
export function resumeGuidedDraft(cartId: string): void {
  const back = parked.get(cartId);
  parked.delete(cartId);
  setCounter(back?.draft ?? emptyGuidedSaleDraft(), back?.dangerTicks ?? NO_TICKS);
}

/** The notes for the sale just completed; the next customer starts with an empty draft. */
export function takeGuidedDraft(): GuidedSaleDraft {
  const taken = state.draft;
  resetGuidedDraft();
  return taken;
}

/** Whether the dispenser folded the panel away; remembered while the app is open. */
export function getGuidedFolded(): boolean {
  return folded;
}

export function setGuidedFolded(value: boolean): void {
  folded = value;
}

/** For tests: forget everything. */
export function resetGuidedStoreForTests(): void {
  ownerUserId = null;
  folded = false;
  parked.clear();
  resetGuidedDraft();
}

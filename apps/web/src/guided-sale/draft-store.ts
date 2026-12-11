/**
 * The guided-sale notes for the customer at the counter now: which condition, which steps were
 * ticked, which suggestions were added or put aside. Kept outside React state so the sale code can
 * take it at checkout without the panel being mounted, and so nothing re-renders the till.
 */
import { emptyGuidedSaleDraft, type GuidedSaleDraft } from '@dawa/core';

let draft: GuidedSaleDraft = emptyGuidedSaleDraft();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function getGuidedDraft(): GuidedSaleDraft {
  return draft;
}

export function subscribeGuidedDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Replace the draft with a new object (never mutate the old one). */
export function updateGuidedDraft(fn: (d: GuidedSaleDraft) => GuidedSaleDraft): void {
  draft = fn(draft);
  emit();
}

export function resetGuidedDraft(): void {
  draft = emptyGuidedSaleDraft();
  emit();
}

/** The notes for the sale just completed; the next customer starts with an empty draft. */
export function takeGuidedDraft(): GuidedSaleDraft {
  const taken = draft;
  resetGuidedDraft();
  return taken;
}

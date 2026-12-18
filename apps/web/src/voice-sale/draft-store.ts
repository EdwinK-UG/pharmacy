/**
 * In-memory pending voice-sale audit record held between "Add to cart" and `sale.completed`.
 *
 * Holds ONLY structured IDs, integer quantities, match ranks, and fixed-enum flags:
 * NEVER stores audio, transcripts, spoken words, patient data, or prices.
 * Cleared on sign-out/user switch, lock, empty cart, or after hand-off to `sale.completed`.
 */
import type { VoiceSaleDraftRecord } from '@dawa/core';

let currentOwnerId: string | null = null;
let currentDraft: VoiceSaleDraftRecord | null = null;

/** Replaces or merges the pending voice-sale audit lines for the active cashier. */
export function recordPendingVoiceDraft(userId: string, draft: VoiceSaleDraftRecord): void {
  if (currentOwnerId !== userId || !currentDraft) {
    currentOwnerId = userId;
    currentDraft = {
      input: draft.input,
      lines: [...draft.lines],
    };
    return;
  }
  currentDraft = {
    input: draft.input === 'on_device_speech' ? 'on_device_speech' : currentDraft.input,
    lines: [...currentDraft.lines, ...draft.lines].slice(0, 40),
  };
}

/** Ensures a different cashier never inherits the previous person's voice-sale draft. */
export function claimVoiceDraft(userId: string | null): void {
  if (!userId || currentOwnerId !== userId) {
    currentOwnerId = userId;
    currentDraft = null;
  }
}

/** Hands the pending draft to `sale.completed` once and clears memory. */
export function takeVoiceDraft(userId: string): VoiceSaleDraftRecord | null {
  if (!currentDraft || currentOwnerId !== userId || currentDraft.lines.length === 0) {
    currentDraft = null;
    return null;
  }
  const taken = currentDraft;
  currentDraft = null;
  return taken;
}

export function clearVoiceDraft(): void {
  currentDraft = null;
}

export function peekVoiceDraft(): VoiceSaleDraftRecord | null {
  return currentDraft;
}

export function resetVoiceDraftForTests(): void {
  currentOwnerId = null;
  currentDraft = null;
}

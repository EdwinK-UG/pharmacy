/**
 * In-memory pending voice-sale audit record held between "Add to cart" and `sale.completed`.
 *
 * Holds ONLY structured IDs, integer quantities, match ranks, and fixed-enum flags:
 * NEVER stores audio, transcripts, spoken words, patient data, or prices.
 * Cleared on sign-out/user switch, lock, empty cart, or after hand-off to `sale.completed`.
 */
import type { VoiceSaleDraftRecord } from '@dawa/core';

const parked = new Map<string, VoiceSaleDraftRecord>();
type CartItem = { productId: string; qty: number; unitBaseQty: number };
export function parkVoiceDraft(cartId: string): void {
  if (currentDraft) parked.set(cartId, currentDraft);
  currentDraft = null;
}
export function resumeVoiceDraft(cartId: string): void {
  currentDraft = parked.get(cartId) ?? null;
  parked.delete(cartId);
}

// Never attribute removed quantities to a later sale. Drop the entire product
// when edits make it impossible to identify which confirmation survived.
export function reconcileVoiceDraft(cart: readonly CartItem[]): void {
  if (!currentDraft) return;
  const remaining = new Map<string, number>();
  for (const item of cart)
    remaining.set(
      item.productId,
      (remaining.get(item.productId) ?? 0) + item.qty * item.unitBaseQty,
    );
  for (const line of currentDraft.lines)
    remaining.set(line.productId, (remaining.get(line.productId) ?? 0) - line.finalQtyBase);
  const lines = currentDraft.lines.filter((l) => (remaining.get(l.productId) ?? -1) >= 0);
  currentDraft = lines.length ? { ...currentDraft, lines } : null;
}

let currentOwnerId: string | null = null;
let currentDraft: VoiceSaleDraftRecord | null = null;

/** Replaces or merges the pending voice-sale audit lines for the active cashier. */
export function recordPendingVoiceDraft(userId: string, draft: VoiceSaleDraftRecord): void {
  claimVoiceDraft(userId);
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
    parked.clear();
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
  parked.clear();
  currentOwnerId = null;
  currentDraft = null;
}

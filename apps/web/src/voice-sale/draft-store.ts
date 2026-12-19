/**
 * In-memory pending voice-sale audit record held between "Add to cart" and `sale.completed`.
 *
 * Holds ONLY structured IDs, integer quantities, match ranks, and fixed-enum flags:
 * NEVER stores audio, transcripts, spoken words, patient data, or prices.
 * Cleared on sign-out/user switch, lock, empty cart, or after hand-off to `sale.completed`.
 */
import type { VoiceSaleDraftRecord } from '@dawa/core';

const parked = new Map<string, VoiceSaleDraftRecord>();
type CartItem = {
  productId: string;
  qty: number;
  unitBaseQty: number;
  unitLevel?: string;
  requestUnitLevel?: string;
  voiceProduct?: string;
  dosageShorthand?: string;
  labelInstructions?: string | null;
};

export function parkVoiceDraft(cartId: string): void {
  if (currentDraft) parked.set(cartId, currentDraft);
  currentDraft = null;
}
export function resumeVoiceDraft(cartId: string): void {
  currentDraft = parked.get(cartId) ?? null;
  parked.delete(cartId);
}

// Only count actual sale units in the same request. Omit ambiguous FEFO splits,
// manual substitutes and edited groups, even if another unit covers the total.
export function reconcileVoiceDraft(
  cart: readonly CartItem[],
  previous: readonly CartItem[] = [],
  extending = false,
): void {
  if (!currentDraft) return;
  const key = (product: string, level: string) => JSON.stringify([product, level]);
  const totals = (items: readonly CartItem[]) => {
    const result = new Map<string, { base: number; dose: string }>();
    for (const l of items) {
      if (!l.voiceProduct || !l.unitLevel || (l.requestUnitLevel ?? l.unitLevel) !== l.unitLevel)
        continue;
      const k = key(l.productId, l.unitLevel);
      result.set(k, {
        base: (result.get(k)?.base ?? 0) + l.qty * l.unitBaseQty,
        dose: JSON.stringify([l.dosageShorthand, l.labelInstructions]),
      });
    }
    return result;
  };
  const before = totals(previous),
    after = totals(cart);
  const required = new Map<string, number>();
  for (const l of currentDraft.lines) {
    const k = key(l.productId, l.finalUnitLevel);
    required.set(k, (required.get(k) ?? 0) + l.finalQtyBase);
  }
  const lines = currentDraft.lines.filter((l) => {
    const k = key(l.productId, l.finalUnitLevel),
      a = before.get(k),
      b = after.get(k);
    return (
      b &&
      b.base >= (required.get(k) ?? Infinity) &&
      (!a || (a.dose === b.dose && (a.base === b.base || (extending && b.base > a.base))))
    );
  });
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
    lines: [...currentDraft.lines, ...draft.lines],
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

export function noteVoiceRecheck(userId: string, approverUserId: string | null): void {
  if (currentDraft && currentOwnerId === userId) {
    currentDraft = {
      ...currentDraft,
      lines: currentDraft.lines.map((l) => ({ ...l, approverUserId })),
    };
  }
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

import { useEffect, useRef } from 'react';

/**
 * An approval (a manager's PIN for a discount, a credit override) is given to ONE person at ONE
 * till session. It must not outlive a user switch: otherwise the next cashier would sell on the
 * previous cashier's manager approval (M10 review). These two functions are the whole rule and
 * are unit-tested; the hook applies them in the POS and the invoice builder.
 */

/** True when the signed-in person changed (or the till was locked): carried approvers must go. */
export function approverMustClear(
  previousUserId: string | null | undefined,
  nextUserId: string | null,
): boolean {
  return previousUserId !== undefined && previousUserId !== nextUserId;
}

/** A carried approver is only usable for someone else: never the person who is acting. */
export function usableCarriedApprover(
  approverUserId: string | null,
  signedInUserId: string | null,
): string | null {
  if (!approverUserId || !signedInUserId || approverUserId === signedInUserId) return null;
  return approverUserId;
}

/** Calls `clear` whenever the signed-in user changes (including lock and unlock). */
export function useClearApproverOnUserChange(userId: string | null, clear: () => void): void {
  const previous = useRef<string | null | undefined>(undefined);
  const clearRef = useRef(clear);
  clearRef.current = clear;
  useEffect(() => {
    if (approverMustClear(previous.current, userId)) clearRef.current();
    previous.current = userId;
  }, [userId]);
}

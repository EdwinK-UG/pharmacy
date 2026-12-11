/**
 * Opening an item's form on the count screen.
 *
 * The fields show at once and the cursor goes to Quantity right after (the next tick). What the
 * system already holds for the item (for the "already counted" warning) is read from the database
 * after that, and when it arrives it is only shown:
 *
 * - it never moves the cursor. The person may already be typing the expiry, the batch or the cost;
 *   a jump to Quantity at that moment put what they typed into the quantity ("106/2028" refused
 *   the line; "1" then a cost of "9000" would have saved a quantity of 19000);
 * - it is dropped when another item has been opened in the meantime (after a close it is shown
 *   to no one: the warning needs an open form, and the next open clears it).
 */

export interface OpenCountFormSteps<S> {
  /** Shows the item's fields (state updates only). False: the item is unknown, nothing opens. */
  show: () => boolean;
  /** Runs `fn` once the fields are on screen (`window.setTimeout(fn, 0)` in the app). */
  defer: (fn: () => void) => void;
  /** Puts the cursor in Quantity (the app: unless it is already in a field of this form). */
  focusQty: () => void;
  /** What the system already holds for the item. */
  load: () => Promise<S>;
  /** Shows that (null: nothing known yet). */
  apply: (state: S | null) => void;
  /** This form is still the one open. */
  isCurrent: () => boolean;
}

export async function openCountForm<S>(steps: OpenCountFormSteps<S>): Promise<void> {
  if (!steps.show()) return;
  steps.apply(null);
  steps.defer(() => {
    if (steps.isCurrent()) steps.focusQty();
  });
  let state: S;
  try {
    state = await steps.load();
  } catch (err) {
    // No warning is better than no form: the count itself does not need it. Logged, so a missing
    // "already counted" warning can be traced.
    console.warn('[dawa] opening count: could not read what is already held:', err);
    return;
  }
  if (steps.isCurrent()) steps.apply(state);
}

/** What `focusQtyUnlessInForm` needs of the DOM (an `HTMLElement` / `HTMLFormElement`). */
export interface Focusable {
  focus: () => void;
}
export interface Container {
  contains: (node: Node | null) => boolean;
}

/**
 * Cursor to Quantity, unless the person is already in a field of this form (they tapped Expiry
 * before the cursor moved): their field keeps it. True when the cursor was moved.
 */
export function focusQtyUnlessInForm(
  qty: Focusable | null,
  form: Container | null,
  active: Node | null,
): boolean {
  if (!qty) return false;
  if (form && active && form.contains(active)) return false;
  qty.focus();
  return true;
}

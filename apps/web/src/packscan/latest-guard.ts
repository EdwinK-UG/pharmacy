/**
 * Only the newest request may deliver its result. `next()` starts one; a result is used only while
 * `isCurrent(token)`; `invalidate()` (the clerk moved on) cancels whatever is still running.
 */
export function createLatestGuard() {
  let n = 0;
  return {
    next: (): number => ++n,
    isCurrent: (token: number): boolean => token === n,
    invalidate: (): void => {
      n++;
    },
  };
}

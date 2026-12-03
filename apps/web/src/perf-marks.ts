/**
 * Start-up timing marks (PERF1). User Timing marks cost nothing measurable and let the cold-start
 * measurement (`e2e-testbuild/cold-start.spec.ts`) and a developer's DevTools show where the time
 * between "page requested" and "ready to sell" goes. Never throws; a browser without the API skips.
 */
export function perfMark(name: string): void {
  try {
    performance.mark(`dawa:${name}`);
  } catch {
    // no User Timing: nothing to record
  }
}

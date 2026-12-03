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

export interface StartupReadout {
  /** Page start to the sign-in screen showing the names (ms), or null if not recorded. */
  signInMs: number | null;
  /** Page start to the Sell search being ready (the catalogue read and the index built), or null. */
  sellReadyMs: number | null;
  /** The code loaded and the database opened (ms). */
  databaseOpenMs: number | null;
}

/** What this start-up measured (the Speed check shows it, so the pilot PC's real numbers can be read). */
export function startupReadout(): StartupReadout {
  const at = (name: string): number | null => {
    try {
      const m = performance.getEntriesByName(`dawa:${name}`, 'mark')[0];
      return m ? Math.round(m.startTime) : null;
    } catch {
      return null;
    }
  };
  return {
    signInMs: at('login-ready'),
    sellReadyMs: at('index-built'),
    databaseOpenMs: at('ledger-ready'),
  };
}

import { useEffect, useState } from 'react';
import { hasSampleData, loadSampleData } from '../test-data/sample-data.js';

/** One load per page, even if React runs the effect twice. */
let loading: Promise<void> | null = null;

/**
 * The public DEMO build (S2): on first open, once the visitor is signed in, load the sample data
 * (real NDA product names, practice prices, stock and sales) by calling the existing sample-data
 * entry point. Nothing about how the data is made lives here. All data stays in this browser.
 */
export function DemoBootstrap({ onLoaded }: { onLoaded: () => Promise<void> | void }) {
  const [state, setState] = useState<'checking' | 'loading' | 'done' | 'error'>('checking');
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!__DAWA_DEMO__) return;
    let cancelled = false;
    loading ??= (async () => {
      if (await hasSampleData()) return;
      if (!cancelled) setState('loading');
      // The public demo keeps the quick 500-product set (best-sellers first); test builds load it all.
      await loadSampleData({ limit: 500 });
      await onLoaded();
    })();
    loading
      .then(() => {
        if (!cancelled) setState('done');
      })
      .catch((e: unknown) => {
        loading = null;
        if (!cancelled) {
          setMessage(e instanceof Error ? e.message : String(e));
          setState('error');
        }
      });
    return () => {
      cancelled = true;
    };
    // `onLoaded` is stable enough for a one-off start-up step; `attempt` is the retry button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  if (!__DAWA_DEMO__ || state === 'done' || state === 'checking') return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Setting up the demo"
      data-testid="demo-setup"
      className="ds-fullscreen text-fg-1"
      style={{ zIndex: 90 }}
    >
      <div className="ds-glass w-full max-w-md space-y-3 p-6" data-level="3">
        {state === 'loading' ? (
          <>
            <h2 className="text-lg font-semibold">Setting up the demo pharmacy</h2>
            <p className="text-sm text-fg-2">
              Loading sample products, stock and sales. This takes a moment, and only happens once.
              Everything stays in this browser.
            </p>
          </>
        ) : (
          <>
            <h2 className="text-lg font-semibold">The demo data could not be loaded</h2>
            <p role="alert" data-testid="demo-setup-error" className="text-sm text-fg-2">
              {message}
            </p>
            <button
              type="button"
              className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white"
              onClick={() => {
                setState('checking');
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          </>
        )}
      </div>
    </div>
  );
}

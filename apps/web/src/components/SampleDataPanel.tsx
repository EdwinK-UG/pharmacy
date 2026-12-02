import { useEffect, useState } from 'react';
import {
  hasSampleData,
  loadSampleData,
  SAMPLE_SIZES,
  type SampleSize,
} from '../test-data/sample-data.js';
import { ERASE_CONFIRM_PHRASE, requestErase } from '../test-data/erase.js';

/**
 * The "Load sample data" card. Rendered only in test builds (staging, preview); a production page
 * never contains it (ADR-016).
 */
export function SampleDataPanel({ onLoaded }: { onLoaded: () => Promise<void> | void }) {
  const [loaded, setLoaded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<SampleSize | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [erasing, setErasing] = useState(false);
  const [typed, setTyped] = useState('');

  useEffect(() => {
    let cancelled = false;
    void hasSampleData().then(
      (v) => !cancelled && setLoaded(v),
      () => !cancelled && setLoaded(false),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  async function run(size: SampleSize) {
    setBusy(size);
    setMessage(null);
    try {
      const s = await loadSampleData(size);
      setLoaded(true);
      await onLoaded();
      setMessage({
        tone: 'ok',
        text: `Loaded ${String(s.products)} products, ${String(s.batches)} stock batches and ${String(s.sales)} sales.`,
      });
    } catch (e) {
      setMessage({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  const btn =
    'rounded-lg px-3.5 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed';
  return (
    <section
      data-testid="sample-data-panel"
      className="rounded-xl border-2 border-dashed border-red-300 bg-red-50/50 p-6"
    >
      <h2 className="text-base font-semibold text-red-900">Sample data (test build only)</h2>
      <p className="mt-1 text-xs text-red-900/80">
        Fills this browser with real products from the NDA register, and made-up prices, stock,
        batches (marked DEMO) and sales, so you can try selling, reports and alerts. It never exists
        in the real app. It can be loaded once; to start again, use &ldquo;Erase practice data and
        start again&rdquo; below.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="load-sample-data"
          disabled={busy !== null || loaded !== false}
          onClick={() => void run('standard')}
          className={`${btn} bg-red-700 text-white`}
        >
          {busy === 'standard' ? 'Loading…' : `Load sample data (${SAMPLE_SIZES.standard.label})`}
        </button>
        <button
          type="button"
          data-testid="load-sample-data-large"
          disabled={busy !== null || loaded !== false}
          onClick={() => void run('large')}
          className={`${btn} border border-red-700 text-red-800`}
        >
          {busy === 'large' ? 'Loading…' : `Load the large set (${SAMPLE_SIZES.large.label})`}
        </button>
      </div>
      <div className="mt-4 border-t border-red-200 pt-3">
        {!erasing ? (
          <button
            type="button"
            data-testid="erase-practice-data"
            onClick={() => setErasing(true)}
            className={`${btn} border border-red-700 text-red-800`}
          >
            Erase practice data and start again
          </button>
        ) : (
          <div data-testid="erase-practice-confirm" className="space-y-2">
            <p className="text-xs text-red-900">
              This deletes EVERYTHING in this browser for this site: products, stock, sales, users,
              settings and the sample data, then restarts at the first-run screen. It cannot be
              undone. Type <strong>{ERASE_CONFIRM_PHRASE}</strong> to confirm.
            </p>
            <div className="flex flex-wrap gap-2">
              <input
                data-testid="erase-practice-input"
                aria-label={`Type ${ERASE_CONFIRM_PHRASE} to confirm`}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                className="rounded-lg border border-red-300 px-3 py-2 text-sm"
              />
              <button
                type="button"
                data-testid="erase-practice-go"
                disabled={typed.trim() !== ERASE_CONFIRM_PHRASE}
                onClick={() => {
                  try {
                    requestErase(typed);
                  } catch (e) {
                    setMessage({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
                  }
                }}
                className={`${btn} bg-red-700 text-white`}
              >
                Erase everything now
              </button>
              <button
                type="button"
                onClick={() => {
                  setErasing(false);
                  setTyped('');
                }}
                className={`${btn} border border-slate-300 text-slate-700`}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
      {busy && (
        <p data-testid="sample-data-busy" className="mt-2 text-xs text-red-900">
          Working. Keep this page open
          {busy === 'large' ? '; the large set can take a few minutes' : ''}.
        </p>
      )}
      {loaded === true && !message && (
        <p className="mt-2 text-xs text-red-900">Sample data is already loaded in this browser.</p>
      )}
      {message && (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          data-testid="sample-data-message"
          className={`mt-2 text-xs ${message.tone === 'error' ? 'text-red-700' : 'text-teal-800'}`}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import {
  hasSampleData,
  loadSampleData,
  SAMPLE_SIZES,
  type SampleSize,
} from '../test-data/sample-data.js';

/**
 * The "Load sample data" card. Rendered only in test builds (staging, preview); a production page
 * never contains it (ADR-016).
 */
export function SampleDataPanel({ onLoaded }: { onLoaded: () => Promise<void> | void }) {
  const [loaded, setLoaded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<SampleSize | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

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
        in the real app. It can be loaded once; to start again, clear this site&rsquo;s data in your
        browser settings.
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

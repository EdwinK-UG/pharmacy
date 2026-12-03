import { derivePassphraseKey, newKdfParams } from '@dawa/backup';
import { addDaysIso, hashSecret, toKampalaIsoDate, verifySecret } from '@dawa/core';
import {
  generateSyntheticProducts,
  PharmacySearchIndex,
  SYNTHETIC_BENCHMARK_QUERIES,
} from '@dawa/search';
import { defaultParams, runReport } from '../reports/runner.js';
import { useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { startupReadout } from '../perf-marks.js';

/**
 * "Speed check" for the pilot (M14, docs/pilot/RUNBOOK.md §9). The owner presses one button on
 * the pilot PC and gets the slow things timed on THAT PC: a PIN check, a 20,000-product search, the backup key
 * derivation and the biggest report groupings. Read-only: it writes nothing to the ledger.
 */
interface Row {
  what: string;
  ms: number;
  note: string;
  /** What the PC should manage; a row over its limit is flagged. */
  limitMs: number;
}

const median = (xs: number[]): number =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

async function time<T>(fn: () => Promise<T>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

/** How long THIS start-up took on this PC: the sign-in screen and the Sell search (cold start, PERF1). */
function StartupLine() {
  const r = startupReadout();
  const s = (ms: number | null) => (ms === null ? 'not recorded' : `${(ms / 1000).toFixed(1)} s`);
  return (
    <p data-testid="speed-check-startup" className="text-sm text-slate-700">
      <strong>This start-up:</strong> database open {s(r.databaseOpenMs)}, sign-in screen showing{' '}
      {s(r.signInMs)}, Sell search ready {s(r.sellReadyMs)} (counted from when the app began to
      load). Close the app and open it again to measure a fresh start.
    </p>
  );
}

export function SpeedCheck() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [ledgerSize, setLedgerSize] = useState<{ sales: number; products: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Reports are permission-checked (reports.view, costs.view): they run as the signed-in owner.
  const { user } = useAuth();

  const run = async () => {
    setBusy(true);
    setRows(null);
    setLedgerSize(null);
    setError(null);
    try {
      const out: Row[] = [];
      // 1. a PIN check at the real cost (a sign-in or approval pays this once)
      const hash = await hashSecret('0000');
      const pins: number[] = [];
      for (let i = 0; i < 3; i += 1) pins.push(await time(() => verifySecret('0000', hash)));
      out.push({
        what: 'PIN check (sign-in or approval)',
        ms: median(pins),
        note: 'median of 3',
        limitMs: 500,
      });

      // 2. search: a 20,000-product index built in memory (nothing is written) and queried the
      // way the POS does; the budget is under 50 ms for 19 keystrokes in 20
      const products = generateSyntheticProducts(20_000);
      const t0Index = performance.now();
      const index = new PharmacySearchIndex(products);
      const buildMs = performance.now() - t0Index;
      out.push({
        what: 'Search index for 20,000 products (built once at start-up)',
        ms: buildMs,
        note: 'start-up cost',
        limitMs: 5_000,
      });
      const searches: number[] = [];
      for (let round = 0; round < 6; round += 1) {
        for (const q of SYNTHETIC_BENCHMARK_QUERIES) {
          const t0 = performance.now();
          index.search(q, 20);
          searches.push(performance.now() - t0);
        }
      }
      searches.sort((a, b) => a - b);
      out.push({
        what: 'Search in 20,000 products, slowest 1 in 20 (p95)',
        ms: searches[Math.min(searches.length - 1, Math.ceil(searches.length * 0.95) - 1)] ?? 0,
        note: `${String(searches.length)} searches, budget 50 ms`,
        limitMs: 50,
      });

      // 3. the backup key derivation (paid when keys are set up and when a backup is restored)
      const kdf = newKdfParams();
      out.push({
        what: 'Backup passphrase (Argon2id, 64 MiB × 3)',
        ms: await time(() => derivePassphraseKey('speed check', kdf)),
        note: 'paid once at set-up and once per restore',
        limitMs: 10_000,
      });

      // 4. the heaviest report groupings over the last 2 years
      const { db } = await getAppLedger();
      const count = async (table: 'sales' | 'products'): Promise<number> =>
        Number(
          (
            await db
              .selectFrom(table)
              .select((eb) => eb.fn.countAll<number>().as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        );
      setLedgerSize({ sales: await count('sales'), products: await count('products') });
      const today = toKampalaIsoDate(Date.now());
      const base = { ...defaultParams(today), fromDay: addDaysIso(today, -730), toDay: today };
      for (const groupBy of ['day', 'product', 'category', 'staff'] as const) {
        const ms = await time(() =>
          runReport(db, 'sales', { ...base, salesGroupBy: groupBy }, user?.id ?? null),
        );
        out.push({
          what: `Sales by ${groupBy}, last 2 years, on your current data`,
          ms,
          note: 'on this ledger, as it is today',
          limitMs: 5_000,
        });
      }
      out.push({
        what: 'Stock valuation by product, on your current data',
        ms: await time(() =>
          runReport(
            db,
            'stock-valuation',
            { ...base, valuationGroupBy: 'product' },
            user?.id ?? null,
          ),
        ),
        note: 'on this ledger, as it is today',
        limitMs: 5_000,
      });
      setRows(out);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="speed-check"
      className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <h3 className="text-base font-semibold">Speed check (pilot)</h3>
      <p className="text-sm text-slate-700">
        Times the slow jobs on this computer, for the pilot notes. It changes nothing and takes up
        to a minute. Close other programs first.
      </p>
      <StartupLine />
      <button
        type="button"
        data-testid="speed-check-run"
        disabled={busy}
        onClick={() => void run()}
        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium disabled:opacity-50"
      >
        {busy ? 'Measuring…' : 'Run the speed check'}
      </button>
      {error && (
        <p role="alert" data-testid="speed-check-error" className="text-sm text-red-700">
          The speed check stopped: {error}
        </p>
      )}
      {rows && ledgerSize && (
        <p
          data-testid="speed-check-scope"
          className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          The PIN, search and passphrase rows are timed on test data and show this PC&rsquo;s real
          speed. The <strong>report rows</strong> are timed on <strong>your current data</strong>:{' '}
          {ledgerSize.sales.toLocaleString('en-US')} sale(s) and{' '}
          {ledgerSize.products.toLocaleString('en-US')} product(s). A new pharmacy has little data,
          so a green report row now does not prove two years of trading will be fast. The go / no-go
          decision is the stopwatch cold start (RUNBOOK &sect;11).
        </p>
      )}
      {rows && (
        <table className="w-full text-sm" data-testid="speed-check-table">
          <thead>
            <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
              <th className="py-1">What</th>
              <th className="text-right">Time</th>
              <th className="pl-3">Note</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.what} className="border-b border-slate-100">
                <td className="py-1">{r.what}</td>
                <td
                  className={`text-right font-mono ${r.ms > r.limitMs ? 'font-semibold text-red-700' : ''}`}
                >
                  {r.ms >= 1000
                    ? `${(r.ms / 1000).toFixed(1)} s`
                    : `${String(Math.round(r.ms))} ms`}
                </td>
                <td className="pl-3 text-xs text-slate-500">
                  {r.note}
                  {r.ms > r.limitMs
                    ? ` (slower than ${String(r.limitMs / 1000)} s: tell the vendor)`
                    : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

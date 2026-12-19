import { formatUgx, listRecentInvoices, ugx, type RecentInvoiceRow } from '@dawa/core';
import { formatKampalaDate } from '@dawa/print';
import { useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { errorMessage } from './ledger-ctx.js';

/**
 * The newest invoices, any customer and any payment state (T56). A walk-in cash invoice has no
 * account to pick in Receivables, and a paid one is no longer open there, so this is where either
 * opens again to print the invoice or its delivery note.
 */
export function RecentInvoices({
  version,
  onView,
}: {
  /** Bumps when something on this desk changed, so a new invoice shows. */
  version: number;
  onView: (documentId: string) => void;
}) {
  const [rows, setRows] = useState<RecentInvoiceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { db } = await getAppLedger();
        const next = await listRecentInvoices(db);
        if (live) {
          setRows(next);
          setError(null);
        }
      } catch (err) {
        if (live) setError(errorMessage(err));
      }
    })();
    return () => {
      live = false;
    };
  }, [version]);

  return (
    <section>
      <h3 className="mb-1 font-semibold">Recent invoices</h3>
      {error && (
        <div role="alert" className="mb-2 text-sm text-red-700">
          {error}
        </div>
      )}
      <table className="w-full text-sm" data-testid="ws-recent-invoices">
        <tbody>
          {(rows ?? []).map((r) => (
            <tr key={r.documentId} className="border-b border-slate-100">
              <td className="py-1">{formatKampalaDate(r.createdAt)}</td>
              <td className="font-mono">{r.number}</td>
              <td>{r.customerName}</td>
              <td className="text-right font-mono">{formatUgx(ugx(r.totalUgx))}</td>
              <td className="text-xs text-slate-600">
                {r.outstandingUgx > 0 ? `owes ${formatUgx(ugx(r.outstandingUgx))}` : 'paid'}
              </td>
              <td className="text-right">
                <button
                  type="button"
                  data-testid="ws-recent-view"
                  onClick={() => onView(r.documentId)}
                  className="rounded border border-slate-300 px-2 py-0.5 text-xs"
                >
                  View / print
                </button>
              </td>
            </tr>
          ))}
          {rows !== null && rows.length === 0 && (
            <tr>
              <td className="py-2 text-slate-500">No invoices yet.</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

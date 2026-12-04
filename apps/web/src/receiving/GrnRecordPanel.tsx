import { formatUgx, grnRecordCsv, loadGrnRecord, ugx, type GrnRecord } from '@dawa/core';
import { useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { describeSaved, saveFile } from '../files/save-file.js';
import { testStamp } from '../test-build.js';

/**
 * One posted goods received note, opened in place: supplier, invoice number and date, then each
 * line's product, pack, batch, expiry, quantity received and free, unit cost, and who received it
 * and when (ADR-022, part D). "Download CSV" exports the same record.
 */
export function GrnRecordPanel({ grnId }: { grnId: string }) {
  const [record, setRecord] = useState<GrnRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = async () => {
    if (record) return;
    try {
      const { db } = await getAppLedger();
      setRecord(await loadGrnRecord(db, grnId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const download = async () => {
    if (!record) return;
    const stamp = testStamp();
    const name = `${stamp ? 'TEST-' : ''}${record.grnNo}.csv`;
    try {
      const file = await saveFile(name, grnRecordCsv(record, stamp), 'text/csv');
      setSaved(`Saved ${describeSaved(file)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <details
      className="mt-1"
      data-testid={`grn-record-${grnId}`}
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open) void load();
      }}
    >
      <summary className="cursor-pointer text-slate-500 underline">Open the record</summary>
      {error && (
        <p role="alert" className="mt-1 text-red-700">
          {error}
        </p>
      )}
      {record && (
        <div className="mt-1 space-y-1">
          <p className="text-slate-600">
            {record.supplier} · invoice {record.invoiceNo} dated {record.invoiceDate} · received by{' '}
            <span data-testid="grn-record-by">{record.receivedBy}</span> on{' '}
            {record.receivedAt.slice(0, 10)}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left" data-testid="grn-record-lines">
              <thead className="text-slate-500">
                <tr>
                  <th className="pr-2">Product</th>
                  <th className="pr-2">Pack</th>
                  <th className="pr-2">Batch</th>
                  <th className="pr-2">Expiry</th>
                  <th className="pr-2 text-right">Received</th>
                  <th className="pr-2 text-right">Free</th>
                  <th className="pr-2 text-right">Unit cost</th>
                </tr>
              </thead>
              <tbody>
                {record.lines.map((l, i) => (
                  <tr key={`${l.batchNo}-${String(i)}`} className="border-t border-slate-100">
                    <td className="pr-2">{l.product}</td>
                    <td className="pr-2">{l.packText}</td>
                    <td className="pr-2 font-mono">{l.batchNo}</td>
                    <td className="pr-2 font-mono">{l.expiryDate}</td>
                    <td className="pr-2 text-right">{l.receivedQty}</td>
                    <td className="pr-2 text-right">{l.freeQty}</td>
                    <td className="pr-2 text-right font-mono">{formatUgx(ugx(l.unitCostUgx))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            data-testid="grn-record-csv"
            className="rounded border border-slate-300 px-2 py-0.5"
            onClick={() => void download()}
          >
            Download CSV
          </button>
          {saved && <span className="ml-2 text-emerald-700">{saved}</span>}
        </div>
      )}
    </details>
  );
}

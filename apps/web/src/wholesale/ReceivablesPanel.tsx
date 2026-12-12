import {
  allocatePaymentOldestFirst,
  customerBalanceUgx,
  formatUgx,
  generateUlid,
  listOpenInvoices,
  toKampalaIsoDate,
  ugx,
  type OpenInvoiceRow,
} from '@dawa/core';
import type { CustomerLedgerTable } from '@dawa/db';
import { formatKampalaDate } from '@dawa/print';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { formatDay } from '../reports/format.js';
import type { WsCustomer } from './data.js';
import { DocumentPreview } from './DocumentPreview.js';
import { RecentInvoices } from './RecentInvoices.js';
import { deskContext, errorMessage } from './ledger-ctx.js';

/**
 * Receivables: balances, open invoices (overdue flagged), payments and customer statements. Any of
 * the customer's invoices opens again here to view or print the invoice or its delivery note
 * (R4-S5), so a desk that missed the moment after issuing still has the driver's note. With no
 * customer picked, the newest invoices of every customer, walk-in and paid ones too, open the same
 * way (T56).
 */
export function ReceivablesPanel({
  customers,
  version,
  onLedgerChanged,
}: {
  customers: readonly WsCustomer[];
  version: number;
  onLedgerChanged: () => void;
}) {
  const [customerId, setCustomerId] = useState('');
  const [open, setOpen] = useState<OpenInvoiceRow[]>([]);
  const [statement, setStatement] = useState<CustomerLedgerTable[]>([]);
  const [balance, setBalance] = useState(0);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'cash' | 'momo_mtn' | 'momo_airtel' | 'card'>('cash');
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [viewDocId, setViewDocId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!customerId) {
      setOpen([]);
      setStatement([]);
      setBalance(0);
      return;
    }
    const { db } = await getAppLedger();
    setOpen(await listOpenInvoices(db, customerId, toKampalaIsoDate(Date.now())));
    setBalance(await customerBalanceUgx(db, customerId));
    setStatement(
      await db
        .selectFrom('customer_ledger')
        .selectAll()
        .where('customer_id', '=', customerId)
        .orderBy('at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    );
  }, [customerId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  // A second click or Enter while the payment is being recorded must not record it twice.
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const receive = async () => {
    if (submittingRef.current) return;
    setError(null);
    setNotice(null);
    const value = Number.parseInt(amount, 10);
    if (!customerId || !Number.isSafeInteger(value) || value <= 0) {
      setError('Enter a payment amount.');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const { handle, ctx } = await deskContext();
      // Cash goes into a till: it is counted in the open shift of THIS device so the Z-report's
      // expected cash includes it (final review A, item 8).
      let shiftId: string | null = null;
      if (method === 'cash') {
        const shift = await handle.db
          .selectFrom('shifts')
          .select('id')
          .where('status', '=', 'open')
          .where('device_id', '=', handle.deviceId)
          .orderBy('opened_at', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (!shift) {
          setError(
            'A cash payment must go into an open shift. Open a shift on the Retail POS first, then record the payment.',
          );
          return;
        }
        shiftId = shift.id;
      }
      const { allocations, unallocatedUgx } = allocatePaymentOldestFirst(
        open.map((o) => ({
          documentId: o.documentId,
          outstandingUgx: o.outstandingUgx,
          createdAt: o.createdAt,
        })),
        value,
      );
      await handle.bus.dispatch(
        {
          type: 'wholesale.payment_received',
          payload: {
            paymentId: `rcpt-${generateUlid()}`,
            customerId,
            method,
            amountUgx: value,
            ref: ref.trim() || null,
            receivedAt: new Date().toISOString(),
            ...(shiftId ? { shiftId } : {}),
            allocations,
          },
        },
        ctx,
      );
      setAmount('');
      setRef('');
      setNotice(
        unallocatedUgx > 0
          ? `Payment recorded. ${formatUgx(ugx(unallocatedUgx))} kept as credit on the account.`
          : 'Payment recorded.',
      );
      onLedgerChanged();
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (viewDocId) {
    return (
      <DocumentPreview
        documentId={viewDocId}
        closeLabel="Close"
        onClose={() => setViewDocId(null)}
      />
    );
  }

  let running = 0;
  return (
    <div className="space-y-4" data-testid="ws-receivables">
      <div className="flex items-end gap-3">
        <label className="text-sm">
          <span className="block text-xs uppercase tracking-wider text-slate-500">Customer</span>
          <select
            data-testid="ws-recv-customer"
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
            className="mt-1 rounded-lg border border-slate-300 px-2 py-2"
          >
            <option value="">Select…</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <div className="text-sm">
          Balance{' '}
          <strong data-testid="ws-recv-balance" className="font-mono">
            {formatUgx(ugx(balance))}
          </strong>
        </div>
      </div>
      {customerId && (
        <>
          <section>
            <h3 className="mb-1 font-semibold">Open invoices</h3>
            <table className="w-full text-sm" data-testid="ws-open-invoices">
              <tbody>
                {open.map((o) => (
                  <tr key={o.documentId} className="border-b border-slate-100">
                    <td className="py-1 font-mono">{o.number}</td>
                    <td>due {o.dueDate ? formatDay(o.dueDate) : '—'}</td>
                    <td className="text-right font-mono">{formatUgx(ugx(o.outstandingUgx))}</td>
                    <td>
                      {o.overdue && (
                        <span className="rounded bg-red-100 px-1 text-xs text-red-800">
                          overdue
                        </span>
                      )}
                    </td>
                    <td className="text-right">
                      <button
                        type="button"
                        data-testid="ws-recv-view"
                        onClick={() => setViewDocId(o.documentId)}
                        className="rounded border border-slate-300 px-2 py-0.5 text-xs"
                      >
                        View / print
                      </button>
                    </td>
                  </tr>
                ))}
                {open.length === 0 && (
                  <tr>
                    <td className="py-2 text-slate-500">Nothing outstanding.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          <section className="flex flex-wrap items-end gap-2">
            <input
              data-testid="ws-pay-amount"
              type="number"
              min={1}
              placeholder="Amount received"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-40 rounded border border-slate-300 px-2 py-1.5 text-right font-mono text-sm"
            />
            <select
              data-testid="ws-pay-method"
              value={method}
              onChange={(e) => setMethod(e.target.value as typeof method)}
              className="rounded border border-slate-300 px-2 py-1.5 text-sm"
            >
              <option value="cash">Cash</option>
              <option value="momo_mtn">MTN MoMo</option>
              <option value="momo_airtel">Airtel Money</option>
              <option value="card">Card</option>
            </select>
            <input
              placeholder="Reference"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              className="w-36 rounded border border-slate-300 px-2 py-1.5 text-sm"
            />
            <button
              type="button"
              data-testid="ws-pay-submit"
              disabled={submitting}
              onClick={() => void receive()}
              className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-2 text-sm font-medium text-white"
            >
              Receive payment (oldest invoice first)
            </button>
          </section>
          {error && (
            <div role="alert" data-testid="ws-pay-error" className="text-sm text-red-700">
              {error}
            </div>
          )}
          {notice && (
            <div data-testid="ws-pay-notice" className="text-sm text-teal-700">
              {notice}
            </div>
          )}
          <section>
            <h3 className="mb-1 font-semibold">Statement</h3>
            <table className="w-full text-sm" data-testid="ws-statement">
              <thead>
                <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
                  <th className="py-1">Date</th>
                  <th>Type</th>
                  <th className="text-right">Debit</th>
                  <th className="text-right">Credit</th>
                  <th className="text-right">Balance</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {statement.map((r) => {
                  running += r.debit - r.credit;
                  return (
                    <tr key={r.id} className="border-b border-slate-100">
                      <td className="py-1">{formatKampalaDate(r.at)}</td>
                      <td>{r.kind.replace('_', ' ')}</td>
                      <td className="text-right font-mono">
                        {r.debit > 0 ? formatUgx(ugx(r.debit)) : ''}
                      </td>
                      <td className="text-right font-mono">
                        {r.credit > 0 ? formatUgx(ugx(r.credit)) : ''}
                      </td>
                      <td className="text-right font-mono">{formatUgx(ugx(running))}</td>
                      <td className="text-right">
                        {r.kind === 'invoice' && (
                          <button
                            type="button"
                            data-testid="ws-stmt-view"
                            onClick={() => setViewDocId(r.doc_id)}
                            className="rounded border border-slate-300 px-2 py-0.5 text-xs"
                          >
                            View / print
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        </>
      )}
      {!customerId && <RecentInvoices version={version} onView={setViewDocId} />}
    </div>
  );
}

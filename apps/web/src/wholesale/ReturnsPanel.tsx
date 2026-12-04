import {
  formatExpiryMmYyyy,
  formatUgx,
  generateUlid,
  listReturnableLines,
  loadSettings,
  AUTO_DOCUMENT_NUMBER,
  returnLineCreditUgx,
  ugx,
  type ReturnableLine,
  type ReturnExcess,
} from '@dawa/core';
import type { SalesDocumentsTable } from '@dawa/db';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { useAuth } from '../auth/context.js';
import { runWithApproval } from '../auth/with-approval.js';
import type { WsCustomer } from './data.js';
import { deskContext, errorMessage } from './ledger-ctx.js';

const WALK_IN = '__walkin__';

/** Q23: how the excess is paid back. Cash comes out of an open shift; the others leave the till alone. */
const REFUND_METHODS = [
  ['cash', 'Cash from the till'],
  ['momo_mtn', 'MTN MoMo'],
  ['momo_airtel', 'Airtel Money'],
  ['card', 'Card'],
] as const;
type RefundMethod = (typeof REFUND_METHODS)[number][0];

interface QuarantineRow {
  batchId: string;
  productId: string;
  brand: string;
  batchNo: string;
  expiry: string;
  qtyBase: number;
}

/**
 * Customer returns: checked against the batches actually sold on that invoice, a reason is
 * required, and goods go to quarantine until inspected (PLAN §10.4).
 */
export function ReturnsPanel({
  customers,
  version,
  onLedgerChanged,
}: {
  customers: readonly WsCustomer[];
  version: number;
  onLedgerChanged: () => void;
}) {
  const [customerKey, setCustomerKey] = useState('');
  const [invoices, setInvoices] = useState<SalesDocumentsTable[]>([]);
  const [invoiceId, setInvoiceId] = useState('');
  const [lines, setLines] = useState<ReturnableLine[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  // Q23: what to do with the part of the credit the invoice no longer owes. The owner's setting
  // (default: pay back) pre-selects the choice; it can be changed per return.
  const [defaultExcess, setDefaultExcess] = useState<ReturnExcess>('pay_back');
  const [excessChoice, setExcessChoice] = useState<ReturnExcess | null>(null);
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('cash');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [quarantine, setQuarantine] = useState<QuarantineRow[]>([]);
  const { requestApproval } = useAuth();

  useEffect(() => {
    void (async () => {
      const { db } = await getAppLedger();
      setDefaultExcess((await loadSettings(db)).wholesale.returnExcess);
    })();
  }, [version]);

  const loadInvoices = useCallback(async () => {
    if (!customerKey) {
      setInvoices([]);
      return;
    }
    const { db } = await getAppLedger();
    let q = db.selectFrom('sales_documents').selectAll().where('kind', '=', 'invoice');
    q =
      customerKey === WALK_IN
        ? q.where('customer_id', 'is', null)
        : q.where('customer_id', '=', customerKey);
    setInvoices(await q.orderBy('created_at', 'desc').limit(30).execute());
  }, [customerKey]);

  const loadQuarantine = useCallback(async () => {
    const { db } = await getAppLedger();
    const rows = await db
      .selectFrom('batches')
      .innerJoin('stock_levels', 'stock_levels.batch_id', 'batches.id')
      .innerJoin('products', 'products.id', 'batches.product_id')
      .select([
        'batches.id as batchId',
        'batches.product_id as productId',
        'products.brand_name as brand',
        'batches.batch_no as batchNo',
        'batches.expiry_date as expiry',
        'stock_levels.qty_base as qtyBase',
      ])
      .where('batches.status', '=', 'quarantined')
      .where('stock_levels.qty_base', '>', 0)
      .execute();
    setQuarantine(rows);
  }, []);

  useEffect(() => {
    void loadInvoices();
    void loadQuarantine();
  }, [loadInvoices, loadQuarantine, version]);

  useEffect(() => {
    void (async () => {
      if (!invoiceId) {
        setLines([]);
        return;
      }
      const { db } = await getAppLedger();
      const l = await listReturnableLines(db, invoiceId);
      setLines(l);
      const products = await db.selectFrom('products').select(['id', 'brand_name']).execute();
      setNames(new Map(products.map((p) => [p.id, p.brand_name])));
      setQtys({});
      // Q23 "pay back by the original method": pre-select what the invoice was mostly paid with
      // (cash when it was paid in cash, on credit or by insurance); the owner can still change it.
      const doc = await db
        .selectFrom('sales_documents')
        .select('sale_id')
        .where('id', '=', invoiceId)
        .executeTakeFirst();
      const paid = doc?.sale_id
        ? await db
            .selectFrom('payments')
            .select(['method', 'amount'])
            .where('sale_id', '=', doc.sale_id)
            .execute()
        : [];
      const biggest = [...paid]
        .filter((p) => REFUND_METHODS.some(([m]) => m === p.method))
        .sort((a, b) => b.amount - a.amount)[0];
      setRefundMethod((biggest?.method as RefundMethod | undefined) ?? 'cash');
    })();
  }, [invoiceId, version]);

  /** What the typed quantities are worth, how much of it the invoice still owes, and the excess. */
  const plan = (() => {
    const inv = invoices.find((i) => i.id === invoiceId);
    if (!inv) return null;
    let totalCredit = 0;
    for (const l of lines) {
      const qty = Number.parseInt(qtys[l.lineId] ?? '', 10) || 0;
      if (qty <= 0) continue;
      totalCredit += returnLineCreditUgx({
        lineNetUgx: l.lineNetUgx,
        soldQtyBase: l.soldQtyBase,
        alreadyReturnedBase: l.returnedQtyBase,
        returnQtyBase: qty * l.unitBaseQty,
      });
    }
    const outstanding = inv.total_ugx - inv.paid_ugx - inv.credited_ugx;
    const applied = Math.max(0, Math.min(totalCredit, outstanding));
    const walkIn = !inv.customer_id;
    const handling: ReturnExcess = walkIn ? 'pay_back' : (excessChoice ?? defaultExcess);
    return { totalCredit, applied, excess: totalCredit - applied, walkIn, handling };
  })();

  // A second click or Enter while the return is being posted must not post it twice.
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const submit = async () => {
    if (submittingRef.current) return;
    setError(null);
    setNotice(null);
    if (reason.trim() === '') {
      setError('A return reason is required.');
      return;
    }
    const picked = lines
      .map((l) => ({ l, qty: Number.parseInt(qtys[l.lineId] ?? '', 10) || 0 }))
      .filter((x) => x.qty > 0);
    if (picked.length === 0) {
      setError('Enter a quantity to return.');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const { handle, ctx } = await deskContext();
      const { db } = handle;
      const inv = invoices.find((i) => i.id === invoiceId);
      if (!inv) return;
      const nowMs = Date.now();
      const creditNoteId = `cn-${generateUlid(nowMs)}`;
      const payloadLines = picked.map(({ l, qty }, i) => ({
        lineId: `rl-${generateUlid(nowMs)}-${String(i)}`,
        originalLineId: l.lineId,
        quarantineBatchId: `qb-${generateUlid(nowMs)}-${String(i)}`,
        movementId: `mov-${generateUlid(nowMs)}-${String(i)}`,
        unitLevel: l.unitLevel,
        qty,
        qtyBase: qty * l.unitBaseQty,
        creditUgx: returnLineCreditUgx({
          lineNetUgx: l.lineNetUgx,
          soldQtyBase: l.soldQtyBase,
          alreadyReturnedBase: l.returnedQtyBase,
          returnQtyBase: qty * l.unitBaseQty,
        }),
      }));
      const totalCredit = payloadLines.reduce((a, l) => a + l.creditUgx, 0);
      // Q23: what the invoice still owes is cancelled first; the rest (the excess) is paid back,
      // unless this return keeps it as account credit. A walk-in has no account, so always paid back.
      const outstanding = inv.total_ugx - inv.paid_ugx - inv.credited_ugx;
      const excess = totalCredit - Math.max(0, Math.min(totalCredit, outstanding));
      const handling: ReturnExcess = inv.customer_id ? (excessChoice ?? defaultExcess) : 'pay_back';
      const refund = handling === 'pay_back' ? excess : 0;
      // Cash handed back comes out of a till: it must be paid from a shift open on THIS device so
      // the Z-report nets it. A non-cash refund, or none, needs no shift.
      const openShift = await db
        .selectFrom('shifts')
        .select('id')
        .where('status', '=', 'open')
        .where('device_id', '=', handle.deviceId)
        .orderBy('opened_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (refund > 0 && refundMethod === 'cash' && !openShift) {
        setError(
          'A cash refund must be paid from an open shift. Open a shift on the Retail POS first, then post the return.',
        );
        return;
      }
      const posted = await handle.bus.dispatch(
        {
          type: 'wholesale.return_posted',
          payload: {
            creditNoteId,
            number: AUTO_DOCUMENT_NUMBER,
            originalDocumentId: invoiceId,
            customerId: inv.customer_id,
            reason: reason.trim(),
            createdAt: new Date(nowMs).toISOString(),
            cashRefundUgx: refund,
            excessHandling: handling,
            refundMethod,
            shiftId: refundMethod === 'cash' ? (openShift?.id ?? null) : null,
            lines: payloadLines,
          },
        },
        { ...ctx, nowMs },
      );
      setNotice(
        `Credit note ${posted.payload.number} for ${formatUgx(ugx(totalCredit))}. Goods are in quarantine.`,
      );
      setReason('');
      setExcessChoice(null);
      setQtys({});
      onLedgerChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const inspect = async (row: QuarantineRow, action: 'release' | 'writeoff') => {
    setError(null);
    try {
      // Releasing or writing off quarantined stock is a role permission (stock.adjust /
      // stock.writeoff). Someone who may only request it is asked for an approver's PIN.
      const { handle, ctx } = await deskContext();
      const done = await runWithApproval(requestApproval, (approverUserId): Promise<unknown> => {
        const withApprover = approverUserId ? { ...ctx, approverUserId } : ctx;
        return action === 'release'
          ? handle.bus.dispatch(
              {
                type: 'batch.status_changed',
                payload: {
                  batchId: row.batchId,
                  status: 'available',
                  reason: 'Inspected: fit for sale',
                },
              },
              withApprover,
            )
          : handle.bus.dispatch(
              {
                type: 'stock.moved',
                payload: {
                  movementId: `mov-${generateUlid()}`,
                  batchId: row.batchId,
                  productId: row.productId,
                  qtyBase: -row.qtyBase,
                  movementType: 'dispose',
                  refType: 'quarantine_writeoff',
                  reason: 'Inspected: not fit for sale',
                },
              },
              withApprover,
            );
      });
      if (done) onLedgerChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-6" data-testid="ws-returns">
      <section className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">
            <span className="block text-xs uppercase tracking-wider text-slate-500">Customer</span>
            <select
              data-testid="ws-ret-customer"
              value={customerKey}
              onChange={(e) => {
                setCustomerKey(e.target.value);
                setInvoiceId('');
              }}
              className="mt-1 rounded-lg border border-slate-300 px-2 py-2"
            >
              <option value="">Select…</option>
              <option value={WALK_IN}>Walk-in</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            <span className="block text-xs uppercase tracking-wider text-slate-500">Invoice</span>
            <select
              data-testid="ws-ret-invoice"
              value={invoiceId}
              onChange={(e) => setInvoiceId(e.target.value)}
              className="mt-1 rounded-lg border border-slate-300 px-2 py-2"
            >
              <option value="">Select…</option>
              {invoices.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.number} · {formatUgx(ugx(i.total_ugx))}
                </option>
              ))}
            </select>
          </label>
        </div>
        {lines.length > 0 && (
          <>
            <table className="w-full text-sm" data-testid="ws-ret-lines">
              <thead>
                <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
                  <th className="py-1">Item</th>
                  <th>Batch</th>
                  <th>Expiry</th>
                  <th className="text-right">Sold</th>
                  <th className="text-right">Returnable</th>
                  <th className="w-24">Return qty</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const maxUnits = Math.floor(l.returnableQtyBase / l.unitBaseQty);
                  return (
                    <tr key={l.lineId} className="border-b border-slate-100">
                      <td className="py-1">{names.get(l.productId) ?? l.productId}</td>
                      <td className="font-mono">{l.batchNo}</td>
                      <td className="font-mono">{formatExpiryMmYyyy(l.expiryDate)}</td>
                      <td className="text-right">
                        {l.soldQty} {l.unitLevel}
                      </td>
                      <td className="text-right">
                        {maxUnits} {l.unitLevel}
                      </td>
                      <td>
                        <input
                          data-testid="ws-ret-qty"
                          type="number"
                          min={0}
                          max={maxUnits}
                          disabled={maxUnits === 0}
                          value={qtys[l.lineId] ?? ''}
                          onChange={(e) => setQtys((q) => ({ ...q, [l.lineId]: e.target.value }))}
                          className="w-full rounded border border-slate-300 px-1 py-1 text-right"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="flex flex-wrap items-center gap-2">
              <input
                data-testid="ws-ret-reason"
                placeholder="Return reason (required)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="w-72 rounded border border-slate-300 px-2 py-1.5 text-sm"
              />
              {plan?.walkIn ? (
                <span data-testid="ws-ret-walkin-note" className="text-xs text-slate-600">
                  Walk-in: there is no account, so the credit is always paid back.
                </span>
              ) : (
                <select
                  data-testid="ws-ret-excess"
                  aria-label="What to do with the part the invoice no longer owes"
                  value={plan?.handling ?? defaultExcess}
                  onChange={(e) => setExcessChoice(e.target.value as ReturnExcess)}
                  className="rounded border border-slate-300 px-2 py-1.5 text-sm"
                >
                  <option value="pay_back">Pay back any excess</option>
                  <option value="account_credit">Keep any excess as account credit</option>
                </select>
              )}
              {plan?.handling === 'pay_back' && plan.excess > 0 && (
                <select
                  data-testid="ws-ret-method"
                  aria-label="How to pay back"
                  value={refundMethod}
                  onChange={(e) => setRefundMethod(e.target.value as RefundMethod)}
                  className="rounded border border-slate-300 px-2 py-1.5 text-sm"
                >
                  {REFUND_METHODS.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                data-testid="ws-ret-submit"
                disabled={submitting}
                onClick={() => void submit()}
                className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-2 text-sm font-medium text-white"
              >
                Post return to quarantine
              </button>
            </div>
          </>
        )}
        {plan && plan.totalCredit > 0 && (
          <p data-testid="ws-ret-summary" className="text-sm text-slate-700">
            Credit {formatUgx(ugx(plan.totalCredit))}: {formatUgx(ugx(plan.applied))} reduces what
            the invoice still owes
            {plan.excess > 0
              ? plan.handling === 'pay_back'
                ? `; ${formatUgx(ugx(plan.excess))} is paid back${refundMethod === 'cash' ? ' in cash (needs an open shift)' : ''}.`
                : `; ${formatUgx(ugx(plan.excess))} stays as credit on the account.`
              : '.'}
          </p>
        )}
        {error && (
          <div data-testid="ws-ret-error" role="alert" className="text-sm text-red-700">
            {error}
          </div>
        )}
        {notice && (
          <div data-testid="ws-ret-notice" className="text-sm text-teal-700">
            {notice}
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-1 font-semibold">Quarantine (awaiting inspection)</h3>
        <ul data-testid="ws-quarantine-list" className="divide-y divide-slate-100 text-sm">
          {quarantine.map((q) => (
            <li key={q.batchId} className="flex items-center justify-between py-1.5">
              <span>
                {q.brand} · <span className="font-mono">{q.batchNo}</span> · exp{' '}
                {formatExpiryMmYyyy(q.expiry)} · {q.qtyBase} units
              </span>
              <span className="flex gap-2">
                <button
                  type="button"
                  data-testid="ws-q-release"
                  onClick={() => void inspect(q, 'release')}
                  className="rounded border border-slate-300 px-2 py-0.5 text-xs"
                >
                  Release to stock
                </button>
                <button
                  type="button"
                  onClick={() => void inspect(q, 'writeoff')}
                  className="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700"
                >
                  Write off
                </button>
              </span>
            </li>
          ))}
          {quarantine.length === 0 && (
            <li className="py-2 text-slate-500">Nothing in quarantine.</li>
          )}
        </ul>
      </section>
    </div>
  );
}

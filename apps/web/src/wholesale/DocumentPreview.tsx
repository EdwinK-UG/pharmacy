import { formatExpiryMmYyyy, formatUgx, ugx } from '@dawa/core';
import { makeWatermark } from '@dawa/licensing';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { getLicenceStatus } from '../licence/store.js';
import { usePrintIsolation } from '../print-isolation.js';
import { PhonePaperButtons } from '../print/PhonePaperButtons.js';
import { testStamp } from '../test-build.js';
import { useTenantIdentity } from '../tenant.js';
import { documentDateText, dueDateText, onAccountUgx } from './document-text.js';
import { isAndroidShell } from '../android-shell.js';

interface PreviewLine {
  id: string;
  brandName: string;
  strength: string;
  unitName: string;
  qty: number;
  unitPrice: number;
  discount: number;
  batchNo: string;
  expiry: string;
}

interface PreviewData {
  number: string;
  deliveryNoteNo: string | null;
  customerName: string;
  customerTin: string | null;
  customerAddress: string | null;
  createdAt: string;
  dueDate: string | null;
  total: number;
  paid: number;
  credited: number;
  lines: PreviewLine[];
  payments: { method: string; amount: number }[];
}

/**
 * Printable wholesale invoice and delivery note. Every line shows batch and expiry
 * (PLAN §10.2). The TIN is printed only when it has been entered (PLAN §3.1 principle 6).
 * Opened right after an invoice is issued, and again at any time from Receivables (R4-S5). While it
 * is on screen, Print puts only the document on paper (usePrintIsolation, R4-M2).
 */
export function DocumentPreview({
  documentId,
  onClose,
  closeLabel = 'New invoice',
}: {
  documentId: string;
  onClose: () => void;
  /** The button that leaves the document: "New invoice" after issuing, "Close" from Receivables. */
  closeLabel?: string;
}) {
  const tenant = useTenantIdentity();
  const sheet = useRef<HTMLDivElement>(null);
  usePrintIsolation();
  // "TEST — NOT FOR SALE" at the top and bottom of the printed document in a test build (ADR-016).
  const stamp = testStamp();
  const [data, setData] = useState<PreviewData | null>(null);
  const [view, setView] = useState<'invoice' | 'delivery'>('invoice');
  // Licence-ID watermark (PLAN §14.3 layer 4, M11 carry-over): carried in the page's <meta> tags so
  // a saved or "printed to PDF" copy of the invoice stays traceable. Never shown on the page.
  const watermark = useMemo(
    () =>
      data
        ? makeWatermark(
            getLicenceStatus()?.licenceId ?? null,
            'wholesale-invoice',
            data.number,
            Date.parse(data.createdAt),
          )
        : null,
    [data],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { db } = await getAppLedger();
      const doc = await db
        .selectFrom('sales_documents')
        .selectAll()
        .where('id', '=', documentId)
        .executeTakeFirstOrThrow();
      const customer = doc.customer_id
        ? await db
            .selectFrom('customers')
            .selectAll()
            .where('id', '=', doc.customer_id)
            .executeTakeFirst()
        : undefined;
      const rows = doc.sale_id
        ? await db
            .selectFrom('sale_lines')
            .innerJoin('batches', 'batches.id', 'sale_lines.batch_id')
            .innerJoin('products', 'products.id', 'sale_lines.product_id')
            .innerJoin('product_units', (j) =>
              j
                .onRef('product_units.product_id', '=', 'sale_lines.product_id')
                .onRef('product_units.level', '=', 'sale_lines.unit_level'),
            )
            .select([
              'sale_lines.id as id',
              'products.brand_name as brand',
              'products.strength_value as sv',
              'products.strength_unit as su',
              'product_units.name as unit_name',
              'sale_lines.qty as qty',
              'sale_lines.unit_price as unit_price',
              'sale_lines.discount as discount',
              'batches.batch_no as batch_no',
              'batches.expiry_date as expiry',
            ])
            .where('sale_lines.sale_id', '=', doc.sale_id)
            .orderBy('sale_lines.id', 'asc')
            .execute()
        : [];
      const pays = doc.sale_id
        ? await db.selectFrom('payments').selectAll().where('sale_id', '=', doc.sale_id).execute()
        : [];
      if (cancelled) return;
      setData({
        number: doc.number,
        deliveryNoteNo: doc.delivery_note_no,
        customerName: doc.customer_name,
        customerTin: customer?.tin ?? null,
        customerAddress: customer?.address ?? null,
        createdAt: doc.created_at,
        dueDate: doc.due_date,
        total: doc.total_ugx,
        paid: doc.paid_ugx,
        credited: doc.credited_ugx,
        lines: rows.map((r) => ({
          id: r.id,
          brandName: r.brand,
          strength: r.sv ? `${r.sv} ${r.su ?? ''}`.trim() : '',
          unitName: r.unit_name,
          qty: r.qty,
          unitPrice: r.unit_price,
          discount: r.discount,
          batchNo: r.batch_no,
          expiry: r.expiry,
        })),
        payments: pays.map((p) => ({ method: p.method, amount: p.amount })),
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  if (!data) {
    return <div className="p-4 text-sm text-slate-500">Loading document…</div>;
  }
  const isDelivery = view === 'delivery';
  const owed = onAccountUgx(data);
  const due = dueDateText(data.dueDate);
  return (
    <div
      ref={sheet}
      data-testid="ws-document"
      className="print-target rounded-xl border border-slate-300 bg-white p-6"
    >
      {/* React hoists these into <head> while the invoice is open. */}
      {watermark && (
        <>
          <meta name="dawa-licence-id" content={watermark.licenceId} />
          <meta name="dawa-watermark" content={watermark.tag} />
        </>
      )}
      <div
        className={`mb-4 flex items-center justify-between print:hidden${isAndroidShell() ? ' flex-wrap gap-2' : ''}`}
      >
        <div className="flex rounded-lg bg-slate-100 p-1 text-sm">
          <button
            type="button"
            data-testid="ws-doc-tab-invoice"
            onClick={() => setView('invoice')}
            className={`rounded-md px-3 py-1 ${view === 'invoice' ? 'bg-white shadow-xs' : ''}`}
          >
            Invoice
          </button>
          <button
            type="button"
            data-testid="ws-doc-tab-delivery"
            onClick={() => setView('delivery')}
            className={`rounded-md px-3 py-1 ${view === 'delivery' ? 'bg-white shadow-xs' : ''}`}
          >
            Delivery note
          </button>
        </div>
        <div className={`flex gap-2${isAndroidShell() ? ' flex-wrap' : ''}`}>
          {/* Android phone app: Android's own print and sharing screens instead of the dialog. */}
          {isAndroidShell() ? (
            <PhonePaperButtons
              name={
                isDelivery ? `Delivery note ${data.deliveryNoteNo ?? ''}` : `Invoice ${data.number}`
              }
              paper={() => (sheet.current ? { element: sheet.current } : null)}
              testId="ws-doc"
            />
          ) : (
            <button
              type="button"
              data-testid="ws-doc-print"
              onClick={() => window.print()}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            >
              Print
            </button>
          )}
          <button
            type="button"
            data-testid="ws-doc-close"
            onClick={onClose}
            className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-sm font-medium text-white"
          >
            {closeLabel}
          </button>
        </div>
      </div>

      {stamp && (
        <div
          data-testid="ws-doc-test-stamp"
          className="mb-3 border-2 border-red-700 py-1 text-center text-base font-bold tracking-wide text-red-700"
        >
          {stamp}
        </div>
      )}
      <header className="flex items-start justify-between border-b border-slate-200 pb-3">
        <div>
          <h3 className="text-lg font-bold">{tenant.tradingName}</h3>
          <p className="text-xs text-slate-600">
            {tenant.legalName} · {tenant.premisesLicenceNo}
          </p>
          <p className="text-xs text-slate-600">{tenant.address}</p>
          {tenant.tin && <p className="text-xs text-slate-600">TIN {tenant.tin}</p>}
        </div>
        <div className="text-right text-sm">
          <div className="text-xs uppercase tracking-wider text-slate-500">
            {isDelivery ? 'Delivery note' : 'Invoice'}
          </div>
          <div data-testid="ws-doc-number" className="font-mono font-semibold">
            {isDelivery ? data.deliveryNoteNo : data.number}
          </div>
          <div data-testid="ws-doc-date" className="text-xs text-slate-500">
            {documentDateText(data.createdAt)}
          </div>
        </div>
      </header>

      <section className="py-3 text-sm">
        <div className="font-medium">{data.customerName}</div>
        {data.customerAddress && (
          <div className="text-xs text-slate-600">{data.customerAddress}</div>
        )}
        {data.customerTin && <div className="text-xs text-slate-600">TIN {data.customerTin}</div>}
      </section>

      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
            <th className="py-1">Item</th>
            <th>Batch</th>
            <th>Expiry</th>
            <th className="text-right">Qty</th>
            {!isDelivery && <th className="text-right">Price</th>}
            {!isDelivery && <th className="text-right">Total</th>}
          </tr>
        </thead>
        <tbody>
          {data.lines.map((l) => (
            <tr key={l.id} data-testid="ws-doc-line" className="border-b border-slate-100">
              <td className="py-1">
                {l.brandName} {l.strength}
              </td>
              <td data-testid="ws-doc-batch" className="font-mono">
                {l.batchNo}
              </td>
              <td data-testid="ws-doc-expiry" className="font-mono">
                {formatExpiryMmYyyy(l.expiry)}
              </td>
              <td className="text-right">
                {l.qty} {l.unitName}
              </td>
              {!isDelivery && (
                <td className="text-right font-mono">{formatUgx(ugx(l.unitPrice))}</td>
              )}
              {!isDelivery && (
                <td className="text-right font-mono">
                  {formatUgx(ugx(l.qty * l.unitPrice - l.discount))}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      {!isDelivery && (
        <footer className="mt-3 space-y-1 text-right text-sm">
          <div className="text-base font-bold">
            Total <span data-testid="ws-doc-total">{formatUgx(ugx(data.total))}</span>
          </div>
          <div className="text-slate-600">Paid {formatUgx(ugx(data.paid))}</div>
          {data.credited > 0 && (
            <div data-testid="ws-doc-credited" className="text-slate-600">
              Credit notes {formatUgx(ugx(data.credited))}
            </div>
          )}
          {owed > 0 && (
            <div data-testid="ws-doc-balance" className="font-medium text-amber-700">
              On account {formatUgx(ugx(owed))}
              {due ? ` · due ${due}` : ''}
            </div>
          )}
        </footer>
      )}
      {isDelivery && (
        <footer className="mt-8 grid grid-cols-2 gap-8 text-xs text-slate-500">
          <div className="border-t border-slate-400 pt-1">Received in good order (name / sign)</div>
          <div className="border-t border-slate-400 pt-1">Delivered by</div>
        </footer>
      )}
      {stamp && (
        <div className="mt-4 border-2 border-red-700 py-1 text-center text-base font-bold tracking-wide text-red-700">
          {stamp}
        </div>
      )}
    </div>
  );
}

import {
  expiryText,
  STOCK_ADJUSTMENT_REASONS,
  toKampalaIsoDate,
  type StockAdjustment,
  type StockReview,
} from '@dawa/core';
import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from '../auth/context.js';
import { runWithApproval } from '../auth/with-approval.js';
import { getAppLedger } from '../db/client.js';
import { Button, Input, Modal } from '../ui/components.js';
import { deskContext, errorMessage } from '../wholesale/ledger-ctx.js';

interface BatchCount {
  id: string;
  number: string;
  expiry: string;
  qty: number;
  downOnly: boolean;
}
interface CountInfo {
  productId: string;
  name: string;
  medicine: boolean;
  unit: string;
  batches: BatchCount[];
}
interface FoundLine {
  id: number;
  batchNo: string;
  expiryDate: string;
  qty: string;
}

async function loadCountInfo(
  productId: string,
  reviewBatchId?: string,
  reviewQtyBase?: number,
): Promise<CountInfo> {
  const { db } = await getAppLedger();
  const product = await db
    .selectFrom('products')
    .select(['brand_name', 'kind', 'lifecycle'])
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  if (!reviewBatchId && product.lifecycle !== 'active') {
    throw new Error('Adjust stock on an active product.');
  }
  const unit = await db
    .selectFrom('product_units')
    .select('name')
    .where('product_id', '=', productId)
    .where('base_qty', '=', 1)
    .orderBy('level')
    .executeTakeFirst();
  const batchQuery = db
    .selectFrom('batches as b')
    .innerJoin('stock_levels as s', 's.batch_id', 'b.id')
    .select(['b.id', 'b.batch_no', 'b.expiry_date', 'b.status', 's.qty_base'])
    .where('b.product_id', '=', productId)
    .orderBy('b.expiry_date')
    .orderBy('b.batch_no');
  const batches = await (
    reviewBatchId ? batchQuery.where('b.id', '=', reviewBatchId) : batchQuery
  ).execute();
  const today = toKampalaIsoDate(Date.now());
  return {
    productId,
    name: product.brand_name,
    medicine: product.kind === 'medicine',
    unit: unit?.name ?? 'units',
    batches: batches.map((b) => ({
      id: b.id,
      number: b.batch_no,
      expiry: b.expiry_date,
      qty: reviewQtyBase ?? b.qty_base,
      downOnly: !reviewBatchId && (b.status !== 'available' || b.expiry_date < today),
    })),
  };
}

function quantity(value: string): number {
  const n = value.trim() ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}

function stockDifference(qty: number): string {
  if (!Number.isFinite(qty)) return '–';
  return qty < 0 ? `−${String(-qty)}` : qty > 0 ? `+${String(qty)}` : '0';
}

export function StockAdjustmentForm({
  info,
  busy,
  onSave,
  review,
}: {
  info: CountInfo;
  busy: boolean;
  onSave: (input: StockAdjustment) => void;
  review?: StockReview;
}) {
  const [counts, setCounts] = useState(() =>
    info.batches.map((b) => (review ? '' : String(b.qty))),
  );
  const [found, setFound] = useState<FoundLine[]>([]);
  const [nextId, setNextId] = useState(0);
  const [reason, setReason] = useState<StockAdjustment['reason'] | ''>('');
  const [note, setNote] = useState('');
  const batches = info.batches.map((b, i) => ({
    batchId: b.id,
    expectedQtyBase: b.qty,
    countedQtyBase: quantity(counts[i] ?? ''),
  }));
  const differences = batches.map((b) => b.countedQtyBase - b.expectedQtyBase);
  const foundRows = found.map((b) => ({
    batchNo: b.batchNo,
    expiryDate: b.expiryDate || null,
    countedQtyBase: quantity(b.qty),
  }));
  const total =
    differences.reduce((sum, n) => sum + n, 0) +
    foundRows.reduce((sum, b) => sum + b.countedQtyBase, 0);
  const hasChange = Boolean(review) || differences.some((n) => n !== 0) || found.length > 0;
  const canSave =
    Boolean(reason) &&
    (reason !== 'other' || Boolean(note.trim())) &&
    hasChange &&
    Number.isSafeInteger(total) &&
    batches.every(
      (b, i) => !info.batches[i]?.downOnly || b.countedQtyBase <= Math.max(0, b.expectedQtyBase),
    ) &&
    foundRows.every(
      (b) => b.countedQtyBase > 0 && b.batchNo.trim() && (!info.medicine || b.expiryDate),
    );

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || !reason || busy) return;
    onSave({
      productId: info.productId,
      reason,
      note,
      batches: review ? batches : batches.filter((b) => b.expectedQtyBase !== b.countedQtyBase),
      found: foundRows,
      ...(review ? { review: { batchId: review.batchId, token: review.token } } : {}),
    });
  }
  function editFound(id: number, update: Partial<Omit<FoundLine, 'id'>>) {
    setFound((rows) => rows.map((row) => (row.id === id ? { ...row, ...update } : row)));
  }

  return (
    <form onSubmit={save} className="space-y-3" data-testid="adjust-stock">
      <p className="text-sm text-fg-2">Count in {info.unit}.</p>
      {info.batches.length === 0 && <p className="text-sm text-fg-3">No batches recorded.</p>}
      {info.batches.map((b, i) => (
        <div
          key={b.id}
          className="grid grid-cols-[1fr_6rem_3rem] items-center gap-2 border-b border-hairline py-2 text-sm"
        >
          <label htmlFor={`stock-count-${b.id}`}>
            <strong>Batch {b.number}</strong>
            <span className="block text-xs text-fg-3">
              {expiryText(b.expiry)} · {review ? 'Ledger balance' : 'On hand'} {b.qty}
              {b.downOnly ? ' · Reduce only' : ''}
            </span>
          </label>
          <Input
            id={`stock-count-${b.id}`}
            aria-label={`Counted quantity for batch ${b.number}`}
            type="number"
            min={0}
            step={1}
            max={b.downOnly ? Math.max(0, b.qty) : undefined}
            value={counts[i]}
            required
            disabled={busy}
            onChange={(e) => {
              const value = e.target.value;
              setCounts((rows) => rows.map((row, at) => (at === i ? value : row)));
            }}
          />
          <output className="text-right ds-num">{stockDifference(differences[i] ?? 0)}</output>
        </div>
      ))}
      {found.map((b) => (
        <fieldset key={b.id} className="space-y-2 border-b border-hairline pb-2 text-sm">
          <legend className="font-semibold">Found batch</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            <label>
              Batch number
              <Input
                value={b.batchNo}
                maxLength={100}
                required
                disabled={busy}
                onChange={(e) => editFound(b.id, { batchNo: e.target.value })}
              />
            </label>
            <label>
              Expiry{info.medicine ? ' (required)' : ''}
              <Input
                type="date"
                value={b.expiryDate}
                required={info.medicine}
                disabled={busy}
                onChange={(e) => editFound(b.id, { expiryDate: e.target.value })}
              />
            </label>
            <label>
              Counted quantity
              <Input
                type="number"
                min={1}
                step={1}
                value={b.qty}
                required
                disabled={busy}
                onChange={(e) => editFound(b.id, { qty: e.target.value })}
              />
            </label>
          </div>
          <div className="flex items-center justify-between">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setFound((rows) => rows.filter((row) => row.id !== b.id))}
            >
              Remove row
            </Button>
            <output>{stockDifference(quantity(b.qty))}</output>
          </div>
        </fieldset>
      ))}
      {!review && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => {
            setFound((rows) => [...rows, { id: nextId, qty: '', expiryDate: '', batchNo: '' }]);
            setNextId(nextId + 1);
          }}
        >
          Add found batch
        </Button>
      )}
      <label className="block text-sm">
        Reason (required)
        <select
          className="ds-input w-full"
          value={reason}
          required
          disabled={busy}
          onChange={(e) => setReason(e.target.value as typeof reason)}
        >
          <option value="">Choose a reason</option>
          {Object.entries(STOCK_ADJUSTMENT_REASONS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm">
        Note{reason === 'other' ? ' (required)' : ' (optional)'}
        <Input
          value={note}
          maxLength={300}
          required={reason === 'other'}
          disabled={busy}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="flex items-center justify-between gap-2">
        <output data-testid="adjust-stock-total">
          Total change: {stockDifference(total)} {info.unit}
        </output>
        <Button type="submit" variant="primary" disabled={busy || !canSave}>
          {review ? 'Confirm shelf count' : 'Save adjustment'}
        </Button>
      </div>
    </form>
  );
}

export function AdjustStockModal({
  productId,
  onClose,
  onChanged,
  review,
}: {
  productId: string;
  review?: StockReview;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { requestApproval } = useAuth();
  const [info, setInfo] = useState<CountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reviewBatchId = review?.batchId;
  const reviewQtyBase = review?.ledgerQtyBase;
  useEffect(() => {
    let alive = true;
    void loadCountInfo(productId, reviewBatchId, reviewQtyBase).then(
      (value) => {
        if (alive) setInfo(value);
      },
      (err: unknown) => {
        if (alive) setError(errorMessage(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [productId, reviewBatchId, reviewQtyBase]);

  async function save(input: StockAdjustment) {
    setBusy(true);
    setError(null);
    try {
      const result = await runWithApproval(requestApproval, async (approverUserId) => {
        const { handle, ctx } = await deskContext({ approverUserId });
        return handle.bus.adjustStock(input, ctx);
      });
      if (result !== null) {
        onChanged();
        onClose();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const title = review ? 'Stock Review' : 'Adjust stock';
  return (
    <Modal label={title}>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-bold">
            {title}
            {info ? `: ${info.name}` : ''}
          </h3>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-st-expired-ink">
            {error}
          </p>
        )}
        {review && (
          <p className="text-sm text-fg-2">
            Last observed count: {review.observedQtyBase}. Count this batch again before confirming.
          </p>
        )}
        {info && (
          <StockAdjustmentForm
            info={info}
            busy={busy}
            onSave={(input) => void save(input)}
            {...(review ? { review } : {})}
          />
        )}
      </div>
    </Modal>
  );
}

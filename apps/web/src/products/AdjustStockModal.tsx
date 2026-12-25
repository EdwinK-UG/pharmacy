import type { StockReading } from '../label-capture/stock-speech.js';
import { SpeakQuantity } from '../label-capture/SpeakQuantity.js';
import { packTotal } from './pack-total.js';
import { expiryLabel } from '../stock/opening-model.js';
import { LabelButton } from '../label-capture/LabelCapture.js';
import {
  STOCK_ADJUSTMENT_REASONS,
  batchNoKey,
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
  identity?: { brand: string; strength: string; form: string };
  unit: string;
  packs?: { level: string; name: string; base_qty: number }[];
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
    .select(['brand_name', 'strength_value', 'strength_unit', 'dosage_form', 'kind', 'lifecycle'])
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  if (!reviewBatchId && product.lifecycle !== 'active') {
    throw new Error('Adjust stock on an active product.');
  }
  const units = await db
    .selectFrom('product_units')
    .select(['level', 'name', 'base_qty'])
    .where('product_id', '=', productId)
    .orderBy('base_qty', 'desc')
    .orderBy('level')
    .execute();
  const unit = units.find((u) => u.base_qty === 1);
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
    name: [
      product.brand_name,
      product.strength_value ? String(product.strength_value) + (product.strength_unit ?? '') : '',
      product.dosage_form,
    ]
      .filter(Boolean)
      .join(' '),
    medicine: product.kind === 'medicine',
    identity: {
      brand: product.brand_name,
      strength: product.strength_value
        ? [product.strength_value, product.strength_unit].filter(Boolean).join(' ').trim()
        : '',
      form: product.dosage_form ?? (product.kind === 'medicine' ? 'tablet' : ''),
    },
    unit: unit?.name ?? 'units',
    packs: units.filter((u) => u.base_qty > 1),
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
  spoken,
}: {
  spoken?: StockReading;
  info: CountInfo;
  busy: boolean;
  onSave: (input: StockAdjustment) => void;
  review?: StockReview;
}) {
  // Recheck the product and every conversion against the ledger snapshot loaded
  // after listening. A simultaneous catalogue edit must not change this count.
  const matches = spoken
    ? info.batches.filter((b) => batchNoKey(b.number) === batchNoKey(spoken.batch))
    : [];
  const matched =
    matches.length === 1 &&
    matches[0]?.number === spoken?.batch &&
    matches[0]?.expiry === spoken?.iso
      ? matches[0]
      : undefined;
  const compatible =
    spoken &&
    !review &&
    spoken.product.id === info.productId &&
    spoken.product.name === info.identity?.brand &&
    spoken.product.strength === info.identity.strength &&
    spoken.product.form === info.identity.form &&
    spoken.product.units.length === (info.packs?.length ?? 0) + 1 &&
    spoken.product.units.every((u) =>
      u.baseQty === 1
        ? u.name === info.unit
        : info.packs?.some(
            (pack) => pack.level === u.level && pack.name === u.name && pack.base_qty === u.baseQty,
          ),
    );
  const [counts, setCounts] = useState(() =>
    info.batches.map((b) =>
      review ? '' : compatible && b === matched ? String(spoken.count.total) : String(b.qty),
    ),
  );
  // The ledger always receives base units. Changing counting units clears
  // the old number instead of interpreting e.g. 300 tablets as 300 boxes.
  const [measures, setMeasures] = useState<Record<string, { level: string; loose: string }>>({});
  function pack(id: string) {
    return info.packs?.find((u) => u.level === measures[id]?.level);
  }
  function base(id: string, raw: string) {
    const u = pack(id);
    return u ? packTotal(raw, u.base_qty, measures[id]?.loose ?? '') : quantity(raw);
  }
  function unitChoice(
    id: string,
    raw: string,
    batch: string,
    expiry: string,
    existing: boolean,
    setQty: (qty: string) => void,
  ) {
    if (review) return null;
    const units = [
      { level: '', name: info.unit, baseQty: 1 },
      ...(info.packs ?? []).map((u) => ({ level: u.level, name: u.name, baseQty: u.base_qty })),
    ];
    const selected = pack(id);
    const total = base(id, raw);
    return (
      <div className="col-span-full flex flex-wrap items-center gap-2 text-xs">
        {!!info.packs?.length && (
          <select
            aria-label="Counting unit"
            data-testid="count-unit"
            className="ds-input max-w-48"
            disabled={busy}
            value={selected?.level ?? ''}
            onChange={(event) => {
              const level = event.target.value;
              setMeasures((old) => ({ ...old, [id]: { level, loose: '' } }));
              setQty('');
            }}
          >
            <option value="">{info.unit}</option>
            {info.packs.map((u) => (
              <option key={u.level} value={u.level}>
                {u.name} · {u.base_qty} per pack
              </option>
            ))}
          </select>
        )}
        {selected && (
          <>
            <label className="flex items-center gap-2">
              + loose {info.unit}
              <Input
                className="max-w-20"
                type="number"
                step={1}
                min={0}
                placeholder="0"
                data-testid="count-loose"
                value={measures[id]?.loose ?? ''}
                disabled={busy}
                onChange={(event) => {
                  const loose = event.target.value;
                  setMeasures((old) => ({ ...old, [id]: { level: selected.level, loose } }));
                }}
              />
            </label>
            <output data-testid="count-conversion" className="font-semibold">
              {Number.isSafeInteger(total)
                ? String(total) + ' × ' + info.unit
                : 'Enter whole quantities'}
            </output>
          </>
        )}
        <SpeakQuantity
          target={[info.name, batch, expiry].filter(Boolean).join(' · ')}
          revision={JSON.stringify([info.productId, id, raw, measures[id]])}
          units={units}
          allowZero={existing}
          disabled={busy}
          onCount={(result) => {
            const sealed = result.packs;
            setMeasures((old) => ({
              ...old,
              [id]: {
                level: sealed?.unit.level ?? '',
                loose: sealed && result.loose ? String(result.loose) : '',
              },
            }));
            setQty(String(sealed?.count ?? result.line.count));
            return undefined;
          }}
        />
      </div>
    );
  }
  const [unmatched, setUnmatched] = useState<{
    batch: string;
    iso: string;
    expiry: string;
    qty?: string;
  } | null>(
    compatible && !matches.length
      ? {
          batch: spoken.batch,
          iso: spoken.iso,
          expiry: spoken.expiry,
          qty: String(spoken.count.total),
        }
      : null,
  );
  const [labelNote, setLabelNote] = useState(
    !spoken
      ? ''
      : !compatible
        ? 'The product or its units changed. Check the pack and count again.'
        : matched || !matches.length
          ? spoken.batch +
            ' · ' +
            spoken.expiry +
            ' · ' +
            spoken.count.calculation +
            '. Verify the physical total across all shelves for this lot.'
          : 'Similar batch or different expiry. Count not applied. Check the printed details.',
  );
  const [found, setFound] = useState<FoundLine[]>([]);
  const [nextId, setNextId] = useState(0);
  const [reason, setReason] = useState<StockAdjustment['reason'] | ''>(
    // A spoken line is a count. The reason stays visible and can be changed before saving.
    compatible ? 'counted' : '',
  );
  const [note, setNote] = useState('');
  const batches = info.batches.map((b, i) => ({
    batchId: b.id,
    expectedQtyBase: b.qty,
    countedQtyBase: base(b.id, counts[i] ?? ''),
  }));
  const differences = batches.map((b) => b.countedQtyBase - b.expectedQtyBase);
  const foundRows = found.map((b) => ({
    batchNo: b.batchNo,
    expiryDate: b.expiryDate || null,
    countedQtyBase: base('found-' + String(b.id), b.qty),
  }));
  const total =
    differences.reduce((sum, n) => sum + n, 0) +
    foundRows.reduce((sum, b) => sum + b.countedQtyBase, 0);
  const hasChange = Boolean(review) || differences.some((n) => n !== 0) || found.length > 0;
  function collides(batch: string, ignoreId?: number) {
    const key = batchNoKey(batch);
    return (
      !key ||
      info.batches.some((b) => batchNoKey(b.number) === key) ||
      found.some((b) => b.id !== ignoreId && batchNoKey(b.batchNo) === key)
    );
  }
  const canSave =
    !unmatched &&
    !found.some((b) => collides(b.batchNo, b.id)) &&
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
      <p className="text-sm text-fg-2">
        Count in {info.unit}.
        {info.packs?.length && !review ? ' For sealed packs, choose a counting unit below.' : ''}
      </p>
      {!busy && (
        <LabelButton
          product={info.name}
          action="Find batch"
          revision={info}
          existing={{ batch: '', expiry: '' }}
          onApply={(pair) => {
            setUnmatched(null);
            const matches = info.batches.filter(
              (b) => b.number === pair.batch && b.expiry === pair.iso,
            );
            const [match] = matches;
            if (match && matches.length === 1) {
              setLabelNote(
                'Matched ' +
                  pair.batch +
                  ' · ' +
                  pair.expiry +
                  '. Check the pack, then enter the physical count.',
              );
              window.setTimeout(
                () => document.getElementById('stock-count-' + match.id)?.focus(),
                0,
              );
            } else if (!review && !matches.length && !collides(pair.batch)) {
              setLabelNote('No recorded batch matches this label.');
              setUnmatched(pair);
            } else
              setLabelNote(
                'No unique exact match. Check batch and expiry. Use Add found batch only for genuinely new stock.',
              );
          }}
        />
      )}
      {labelNote && (
        <p role="status" className="text-sm text-fg-2">
          {labelNote}
        </p>
      )}
      {unmatched && !review && (
        <div className="space-y-2 rounded-xl border border-hairline p-3 text-sm">
          <strong>
            {unmatched.batch} · {unmatched.expiry}
          </strong>
          <p>
            {collides(unmatched.batch)
              ? 'Check the similar batch already on the form.'
              : 'Check that this is a separate lot before adding a found batch.'}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="tonal"
              disabled={busy || collides(unmatched.batch)}
              data-testid="add-read-batch"
              onClick={() => {
                setFound((rows) => [
                  ...rows,
                  {
                    id: nextId,
                    qty: unmatched.qty ?? '',
                    batchNo: unmatched.batch,
                    expiryDate: unmatched.iso,
                  },
                ]);
                setNextId(nextId + 1);
                setUnmatched(null);
                setLabelNote('');
                window.setTimeout(
                  () => document.getElementById('found-qty-' + String(nextId))?.focus(),
                  0,
                );
              }}
            >
              Use as found batch
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setUnmatched(null);
                setLabelNote('');
              }}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}
      {info.batches.length === 0 && <p className="text-sm text-fg-3">No batches recorded.</p>}
      {info.batches.map((b, i) => (
        <div
          key={b.id}
          className="grid grid-cols-[1fr_6rem_3rem] items-center gap-2 border-b border-hairline py-2 text-sm"
        >
          <label htmlFor={`stock-count-${b.id}`}>
            <strong>Batch {b.number}</strong>
            <span className="block text-xs text-fg-3">
              {expiryLabel(b.expiry)} · {review ? 'Ledger balance' : 'On hand'} {b.qty}
              {b.downOnly ? ' · Reduce only' : ''}
            </span>
          </label>
          <Input
            id={`stock-count-${b.id}`}
            aria-label={`Counted quantity for batch ${b.number}`}
            type="number"
            min={0}
            step={1}
            max={
              b.downOnly ? Math.floor(Math.max(0, b.qty) / (pack(b.id)?.base_qty ?? 1)) : undefined
            }
            value={counts[i]}
            required
            disabled={busy}
            onChange={(e) => {
              const value = e.target.value;
              setCounts((rows) => rows.map((row, at) => (at === i ? value : row)));
            }}
          />
          <output className="text-right ds-num">{stockDifference(differences[i] ?? 0)}</output>
          {unitChoice(b.id, counts[i] ?? '', b.number, b.expiry, true, (value) =>
            setCounts((rows) => rows.map((n, j) => (i === j ? value : n))),
          )}
        </div>
      ))}
      {found.map((b) => (
        <fieldset key={b.id} className="space-y-2 border-b border-hairline pb-2 text-sm">
          <legend className="font-semibold">Found batch</legend>
          {b.batchNo.trim() && collides(b.batchNo, b.id) && (
            <p role="alert" className="text-sm text-red-800">
              Similar batch already listed. Check both packs and expiries before continuing.
            </p>
          )}
          {!busy && (
            <LabelButton
              product={info.name}
              revision={b}
              existing={{ batch: b.batchNo, expiry: b.expiryDate }}
              onApply={(pair) => editFound(b.id, { batchNo: pair.batch, expiryDate: pair.iso })}
            />
          )}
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
                min={pack('found-' + String(b.id)) ? 0 : 1}
                step={1}
                id={'found-qty-' + String(b.id)}
                value={b.qty}
                required
                disabled={busy}
                onChange={(e) => editFound(b.id, { qty: e.target.value })}
              />
            </label>
          </div>
          {unitChoice('found-' + String(b.id), b.qty, b.batchNo, b.expiryDate, false, (qty) =>
            editFound(b.id, { qty }),
          )}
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
            <output>{stockDifference(base('found-' + String(b.id), b.qty))}</output>
          </div>
        </fieldset>
      ))}
      {!review && (
        <Button
          type="button"
          size="sm"
          disabled={busy || !!unmatched}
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
  spoken,
}: {
  spoken?: StockReading;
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
            {...(spoken ? { spoken } : {})}
            busy={busy}
            onSave={(input) => void save(input)}
            {...(review ? { review } : {})}
          />
        )}
      </div>
    </Modal>
  );
}

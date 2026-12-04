import type { PlanLine, StaffChoice } from './batch-merge-plan.js';

/**
 * Under a receiving line whose batch is already in stock (ADR-022): "adds to the batch", or an
 * amber question when the expiry on the invoice differs from the batch's, or the batch cannot be
 * added to. Nothing posts until the question is answered.
 */
export function BatchMergeNote({
  step,
  index,
  batchNo,
  invoiceExpiry,
  onChoose,
  onCorrectExpiry,
}: {
  step: PlanLine | undefined;
  index: number;
  batchNo: string;
  invoiceExpiry: string;
  onChoose: (choice: StaffChoice) => void;
  onCorrectExpiry: () => void;
}) {
  if (!step) return null;
  const id = String(index);
  if (step.action === 'existing') {
    return (
      <div
        data-testid={`grn-line-merge-${id}`}
        className="mt-1 text-[11px] text-emerald-800"
        title="The batch number is already in stock for this product, so this receipt is added to that batch (one batch, one expiry)."
      >
        Adds to the batch already in stock
        {step.expiryChanged ? ` (the batch's expiry ${step.existing.expiryDate} is kept)` : ''}.
      </div>
    );
  }
  if (step.action === 'same_note') {
    return (
      <div data-testid={`grn-line-merge-${id}`} className="mt-1 text-[11px] text-emerald-800">
        Same batch as an earlier line on this note: received as one batch
        {step.expiryChanged
          ? `, under that line's expiry ${step.expiryDate} (this line's ${invoiceExpiry} is not used)`
          : ''}
        .
      </div>
    );
  }
  if (step.action !== 'ask') return null;
  const existing = step.existing;
  return (
    <div
      role="alert"
      data-testid={`grn-line-merge-ask-${id}`}
      className="mt-1 rounded border border-amber-500 bg-amber-50 p-1.5 text-[11px] text-amber-900"
    >
      {step.reason === 'expiry' ? (
        <p>
          Batch {batchNo.trim().toUpperCase()} is already in stock with expiry {existing.expiryDate}
          , but this line says {invoiceExpiry}. Which is right?
        </p>
      ) : (
        <p>
          Batch {batchNo.trim().toUpperCase()} is already in stock but is {existing.status}, so this
          cannot be added to it.
        </p>
      )}
      <div className="mt-1 flex flex-wrap gap-1">
        {step.reason === 'expiry' && (
          <button
            type="button"
            data-testid={`grn-line-merge-existing-${id}`}
            className="rounded bg-amber-700 px-1.5 py-0.5 font-medium text-white"
            onClick={() => onChoose('existing')}
          >
            Add to the existing batch (keep {existing.expiryDate})
          </button>
        )}
        {step.reason === 'expiry' && (
          <button
            type="button"
            data-testid={`grn-line-merge-correct-${id}`}
            className="rounded border border-amber-700 px-1.5 py-0.5 font-medium"
            onClick={onCorrectExpiry}
          >
            Correct this line&apos;s expiry
          </button>
        )}
        <button
          type="button"
          data-testid={`grn-line-merge-separate-${id}`}
          className="rounded border border-amber-700 px-1.5 py-0.5 font-medium"
          onClick={() => onChoose('separate')}
        >
          Receive as a different batch
        </button>
      </div>
    </div>
  );
}

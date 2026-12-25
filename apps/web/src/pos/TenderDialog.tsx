import {
  calculateTenderSummary,
  formatUgx,
  UGX_NOTE_DENOMINATIONS,
  type TenderPaymentLine,
  type Ugx,
  type UgxRoundingStep,
} from '@dawa/core';
import type { KeyboardEvent, RefObject } from 'react';
import { isAndroidShell } from '../android-shell.js';
import { otherDialogShown } from './counter-steps.js';
import { Banner, Button, GlassPanel, Modal } from '../ui/components.js';

export type MomoMethod = 'momo_mtn' | 'momo_airtel';

export interface TenderDialogProps {
  roundingStep: UgxRoundingStep;
  onRoundingStep: (step: UgxRoundingStep) => void;
  error: string | null;
  summary: ReturnType<typeof calculateTenderSummary>;
  payments: readonly TenderPaymentLine[];
  momoMethod: MomoMethod;
  onMomoMethod: (method: MomoMethod) => void;
  momoAmountStr: string;
  onMomoAmount: (value: string) => void;
  momoRef: string;
  onMomoRef: (value: string) => void;
  momoRefInputRef: RefObject<HTMLInputElement | null>;
  onAddCash: (note: Ugx) => void;
  onAddMomo: () => void;
  onRemovePayment: (index: number) => void;
  onCancel: () => void;
  onComplete: () => void;
  submitting: boolean;
}

/** The tender (split payment) dialog. Its state lives in the Sell screen, which clears it per cart. */
export function TenderDialog(p: TenderDialogProps) {
  const { summary } = p;
  // Escape closes the dialog while the focus is in it, as any dialog does, without depending on the
  // Sell screen's page-wide key handler (which still closes it when the focus is elsewhere). It is
  // handled once: the page-wide handler does not see it. An approval asked over the tender keeps
  // its own Escape.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (otherDialogShown(document, 'tender')) return;
    e.preventDefault();
    e.stopPropagation();
    p.onCancel();
  };
  return (
    <Modal
      label="Tender Payment"
      className="space-y-4"
      data-pos-dialog="tender"
      data-phone-sell={isAndroidShell() || undefined}
      onKeyDown={onKeyDown}
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xl font-bold">Tender Payment</h3>
          <select
            aria-label="Cash rounding step"
            value={p.roundingStep}
            onChange={(e) => p.onRoundingStep(Number(e.target.value) as UgxRoundingStep)}
            className="ds-input !min-h-9 max-sm:!min-h-11 !w-auto !text-xs max-sm:!text-base"
          >
            <option value={0}>Rounding: None</option>
            <option value={50}>Round 50 UGX</option>
            <option value={100}>Round 100 UGX</option>
            <option value={500}>Round 500 UGX</option>
          </select>
        </div>

        {p.error && (
          <Banner tone="expired" className="!py-2 !text-xs">
            {p.error}
          </Banner>
        )}

        <GlassPanel level={0} className="flex items-center justify-between gap-3 p-4">
          <div>
            <div className="ds-field-label !mb-0">Payable Total</div>
            <div className="ds-num text-3xl font-extrabold">
              {formatUgx(summary.payableTotalUgx)}
            </div>
          </div>
          <div className="text-right">
            <div className="ds-field-label !mb-0">
              {summary.isSettled ? 'Change Due' : 'Remaining'}
            </div>
            <div
              data-testid="tender-change"
              className={`ds-num text-3xl font-extrabold ${
                summary.isSettled ? 'text-st-ok-ink' : 'text-st-low-ink'
              }`}
            >
              {formatUgx(summary.isSettled ? summary.changeDueUgx : summary.shortfallUgx)}
            </div>
          </div>
        </GlassPanel>

        {/* Quick UGX Banknote Buttons */}
        <div>
          <div className="ds-field-label">Add Cash Note</div>
          <div className="grid grid-cols-3 gap-2">
            {UGX_NOTE_DENOMINATIONS.map((note) => (
              <Button key={note} onClick={() => p.onAddCash(note)} className="ds-num !px-1">
                +{formatUgx(note)}
              </Button>
            ))}
          </div>
        </div>

        {isAndroidShell() && (
          <Button
            variant="tonal"
            className="w-full"
            data-testid="momo-remaining"
            disabled={summary.isSettled || p.submitting}
            onClick={() => {
              p.onMomoAmount(String(summary.shortfallUgx));
              p.momoRefInputRef.current?.focus();
            }}
          >
            Use remaining for mobile money
          </Button>
        )}
        {/* Mobile Money Split Row */}
        <div className="grid grid-cols-6 items-end gap-2 sm:grid-cols-12">
          <div className="col-span-3 sm:col-span-4">
            <label className="ds-field-label">MoMo</label>
            <select
              value={p.momoMethod}
              onChange={(e) => p.onMomoMethod(e.target.value as MomoMethod)}
              className="ds-input !px-2 !text-xs max-sm:!text-base"
            >
              <option value="momo_mtn">MTN MoMo</option>
              <option value="momo_airtel">Airtel Money</option>
            </select>
          </div>
          <div className="col-span-3 sm:col-span-3">
            <label className="ds-field-label">UGX</label>
            <input
              type="number"
              step="1"
              value={p.momoAmountStr}
              onChange={(e) => p.onMomoAmount(e.target.value)}
              className="ds-input !px-2 !text-xs max-sm:!text-base font-mono"
            />
          </div>
          <div className="col-span-4 sm:col-span-3">
            <label className="ds-field-label">Ref *</label>
            <input
              ref={p.momoRefInputRef}
              type="text"
              value={p.momoRef}
              onChange={(e) => p.onMomoRef(e.target.value)}
              placeholder="TXN ID"
              className="ds-input !px-2 !text-xs max-sm:!text-base font-mono"
            />
          </div>
          <div className="col-span-2">
            <Button variant="primary" className="w-full !px-0" onClick={p.onAddMomo}>
              Add
            </Button>
          </div>
        </div>

        {p.payments.length > 0 && (
          <ul className="divide-y divide-hairline text-sm">
            {p.payments.map((pay, i) => (
              <li
                key={`${pay.method}-${String(i)}`}
                className="flex items-center justify-between py-1.5"
              >
                <span>
                  {pay.method} {pay.ref ? `(${pay.ref})` : ''}
                </span>
                <div className="flex items-center gap-2">
                  <span className="ds-num font-semibold">{formatUgx(pay.amountUgx)}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Remove payment"
                    onClick={() => p.onRemovePayment(i)}
                    className="!px-2 text-st-expired-ink"
                  >
                    ×
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button size="lg" onClick={p.onCancel}>
            Cancel (Esc)
          </Button>
          <Button
            variant="success"
            size="lg"
            data-testid="complete-sale-btn"
            disabled={!summary.isSettled || p.submitting}
            onClick={p.onComplete}
          >
            Complete Sale
          </Button>
        </div>
      </div>
    </Modal>
  );
}

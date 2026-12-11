import { formatUgx, ugx } from '@dawa/core';
import { memo } from 'react';
import { Button, GlassPanel } from '../ui/components.js';

export interface CartTotalsBarProps {
  netTotalUgx: number;
  /** The cart is empty, or a sale is being written. */
  disabled: boolean;
  onExactCash: () => void;
  onTender: () => void;
}

/** The cart total and the two pay buttons. Memoised: it re-renders only when the total changes. */
export const CartTotalsBar = memo(function CartTotalsBar({
  netTotalUgx,
  disabled,
  onExactCash,
  onTender,
}: CartTotalsBarProps) {
  return (
    <GlassPanel
      level={3}
      className="ds-actionbar flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
    >
      <div>
        <div className="ds-field-label !mb-0">Cart Total</div>
        <div
          data-testid="cart-total"
          className="ds-num text-4xl font-extrabold leading-tight text-fg-1 md:text-5xl"
        >
          {formatUgx(ugx(netTotalUgx))}
        </div>
      </div>
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-1 sm:justify-end">
        <Button
          variant="success"
          size="xl"
          className="min-w-40 flex-1"
          data-testid="exact-cash-btn"
          disabled={disabled}
          onClick={onExactCash}
        >
          <span className="ds-hide-xs">Exact Cash (F9)</span>
          <span className="ds-phone-only">Cash</span>
        </Button>
        <Button
          variant="secondary"
          size="xl"
          className="min-w-40 flex-1"
          data-testid="open-tender-btn"
          disabled={disabled}
          onClick={onTender}
        >
          <span className="ds-phone-only">Pay</span>
          <span className="ds-hide-xs">Tender / Split (F8)</span>
        </Button>
      </div>
    </GlassPanel>
  );
});

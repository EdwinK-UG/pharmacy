import {
  DOSAGE_SHORTHAND_PRESETS,
  formatExpiryMmYyyy,
  formatUgx,
  hasExpiry,
  ugx,
} from '@dawa/core';
import type { WarningCode } from '@dawa/print';
import { memo } from 'react';
import { Button, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { priceUnitWording } from './counter-wording.js';
import type { CartLine } from './RetailPos.js';

/** What a cart line asks its screen to do. Each is stable (same function every render) and names the line by its key. */
export interface CartLineActions {
  onSelect: (idx: number) => void;
  /** Phone: open or close the line's options. */
  onToggleOpen: (lineKey: string) => void;
  onCycleUnit: (lineKey: string) => void;
  onDiscount: (lineKey: string) => void;
  onAdjustQty: (lineKey: string, delta: number) => void;
  onDose: (lineKey: string, shorthand: string) => void;
  onPreset: (lineKey: string, presetCode: string) => void;
  onToggleWarning: (lineKey: string, code: WarningCode, on: boolean) => void;
  /** The "Set qty N" chip. */
  onSetQty: (lineKey: string) => void;
  /** Rebuild the request at today's catalogue price. */
  onUseNewPrice: (lineKey: string) => void;
}

export interface CartLineRowProps {
  line: CartLine;
  idx: number;
  selected: boolean;
  /** Phone: the line's options are open. */
  open: boolean;
  phone: boolean;
  /** The dose suggests a quantity in the base unit: the "Set qty N" chip is shown. */
  setQtyShown: boolean;
  /**
   * The catalogue price of this request's unit, when the cart was quoted another (shown on the
   * request's first line only); null when unchanged (review R3-N9).
   */
  newPriceUgx: number | null;
  /** The unit `newPriceUgx` is for. Two plain values, so a memoised line is not re-rendered. */
  newPriceUnit: string | null;
  actions: CartLineActions;
}

const WARNINGS = [
  ['shake_well', 'Shake well'],
  ['complete_course', 'Complete the course'],
] as const;

/**
 * One cart line. Memoised and keyed by its line key: a keystroke in the search box, or a scan that
 * adds another line, does not re-render it (review R3-P2).
 */
export const CartLineRow = memo(function CartLineRow({
  line,
  idx,
  selected,
  open,
  phone,
  setQtyShown,
  newPriceUgx,
  newPriceUnit,
  actions,
}: CartLineRowProps) {
  const setQty = setQtyShown ? (
    <Pill as="button" tone="brand" onClick={() => actions.onSetQty(line.lineKey)}>
      Set qty {line.suggestedBaseQty}
    </Pill>
  ) : null;
  return (
    <li
      onClick={() => actions.onSelect(idx)}
      data-selected={selected ? 'true' : 'false'}
      data-open={open ? 'true' : 'false'}
      className="cl ds-row !block !cursor-default border border-hairline bg-glass-0"
    >
      <div className="cl-head flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="cl-info min-w-0">
          {phone ? (
            <button
              type="button"
              className="cl-name"
              aria-expanded={open}
              aria-controls={`cl-unit-${String(idx)} cl-disc-${String(idx)}${
                line.nonMedicine ? '' : ` cl-dose-${String(idx)}`
              }`}
              onClick={() => actions.onToggleOpen(line.lineKey)}
            >
              <span className="font-semibold text-fg-1">{line.brandName}</span>{' '}
              <span className="text-xs text-fg-3">{line.strengthLabel}</span>
              <span className="cl-chevron" aria-hidden="true" />
            </button>
          ) : (
            <span className="cl-name">
              <span className="font-semibold text-fg-1">{line.brandName}</span>{' '}
              <span className="text-xs text-fg-3">{line.strengthLabel}</span>
            </span>
          )}
          <div className="cl-meta text-xs text-fg-3">
            <span className="ds-phone-only">{line.unitName} · </span>
            Batch: {line.batchNo ?? 'UNALLOCATED'}
            {line.expiryDate
              ? hasExpiry(line.expiryDate)
                ? ` · Exp ${formatExpiryMmYyyy(line.expiryDate)}`
                : ' · No expiry'
              : ''}
            {line.discountUgx > 0 && (
              <span className="ml-2 font-semibold text-st-low-ink">
                -{formatUgx(ugx(line.discountUgx))}
              </span>
            )}
          </div>
          {newPriceUgx !== null && (
            <div
              className="cl-price-note mt-1 flex flex-wrap items-center gap-2 text-xs"
              data-testid="cart-line-price-change"
            >
              <span className="font-semibold text-st-low-ink">
                Price changed to {formatUgx(ugx(newPriceUgx))} /{' '}
                {priceUnitWording(newPriceUnit ?? undefined)}
              </span>
              <Pill
                as="button"
                tone="brand"
                data-testid="cart-line-use-new-price"
                onClick={() => actions.onUseNewPrice(line.lineKey)}
              >
                Use new price
              </Pill>
            </div>
          )}
          {/* A collapsed phone line still shows what is printed on the label. */}
          {phone &&
            !line.nonMedicine &&
            (line.labelInstructions || (line.labelWarnings ?? []).length > 0 || setQty) && (
              <div
                className="cl-summary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                data-testid={`cart-line-summary-${String(idx)}`}
              >
                {line.labelInstructions && (
                  <span className="min-w-0 max-w-full truncate font-medium text-accent-ink">
                    {line.labelInstructions}
                  </span>
                )}
                {(line.labelWarnings ?? []).length > 0 && (
                  <span className="inline-flex items-center gap-1 font-semibold text-st-low-ink">
                    <Icon name="warn" size={12} />
                    {[
                      (line.labelWarnings ?? []).includes('shake_well') ? 'Shake well' : null,
                      (line.labelWarnings ?? []).includes('complete_course')
                        ? 'Complete the course'
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                )}
                {setQty}
              </div>
            )}
        </div>

        <div className="cl-controls flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            id={`cl-unit-${String(idx)}`}
            className="cl-unit"
            onClick={() => actions.onCycleUnit(line.lineKey)}
            title="Cycle unit (Tab)"
          >
            {line.unitName}
          </Button>
          <Button
            size="sm"
            variant="tonal"
            area="wholesale"
            data-testid="cart-line-discount"
            id={`cl-disc-${String(idx)}`}
            className="cl-disc"
            onClick={() => actions.onDiscount(line.lineKey)}
            title="Line discount (Manager PIN)"
          >
            Disc
          </Button>
          <span className="cl-step inline-flex items-center gap-1.5">
            <Button
              size="sm"
              aria-label="Decrease quantity"
              onClick={() => actions.onAdjustQty(line.lineKey, -1)}
              className="ds-num !px-3 text-base"
            >
              -
            </Button>
            <span className="ds-num w-7 text-center text-base font-bold">{line.qty}</span>
            <Button
              size="sm"
              aria-label="Increase quantity"
              onClick={() => actions.onAdjustQty(line.lineKey, 1)}
              className="ds-num !px-3 text-base"
            >
              +
            </Button>
          </span>
          <span className="cl-price ds-num min-w-24 whitespace-nowrap text-right text-base font-bold text-fg-1 sm:w-28">
            {formatUgx(ugx(line.qty * line.unitPriceUgx - line.discountUgx))}
          </span>
        </div>
      </div>

      {/* Dosage shorthand row + presets + suggested qty (medicines only: a cannula has no dose) */}
      {!line.nonMedicine && (
        <div
          id={`cl-dose-${String(idx)}`}
          className="cl-dose mt-2 flex flex-wrap items-center gap-2 text-xs"
        >
          <input
            type="text"
            placeholder="Dose e.g. 1x3x5"
            value={line.dosageShorthand}
            onChange={(e) => actions.onDose(line.lineKey, e.target.value)}
            className="ds-input !min-h-9 max-sm:!min-h-11 !w-32 !px-2.5 !text-xs max-sm:!text-base font-mono"
          />
          <span className="cl-presets contents">
            {DOSAGE_SHORTHAND_PRESETS.slice(0, 3).map((preset) => (
              <Pill
                as="button"
                key={preset.code}
                onClick={() => actions.onPreset(line.lineKey, preset.code)}
              >
                {preset.shorthand}
              </Pill>
            ))}
          </span>
          {line.labelInstructions && (
            <span className="font-medium text-accent-ink">{line.labelInstructions}</span>
          )}
          {line.labelInstructions &&
            WARNINGS.map(([code, text]) => {
              const on = (line.labelWarnings ?? []).includes(code);
              return (
                <Pill
                  as="button"
                  key={code}
                  tone={on ? 'low' : 'neutral'}
                  data-testid={`warn-${code}-${String(idx)}`}
                  aria-pressed={on}
                  // The same set on every line of the request: ticked from this line's state, so
                  // all lines end up agreeing.
                  onClick={() => actions.onToggleWarning(line.lineKey, code, !on)}
                >
                  {text}
                </Pill>
              );
            })}
          {setQty}
        </div>
      )}
    </li>
  );
});

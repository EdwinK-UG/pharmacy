import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import { useNdaSuggestions } from '../reference/useNdaSuggestions.js';
import { Button } from '../ui/components.js';

/**
 * Shown under the Sell search when nothing in the shop's own catalogue matches what was typed (P1c).
 * It looks the text up in the bundled NDA dictionary (through the same worker as the Add product
 * form, debounced, and only after the catalogue search came back empty, so it can never slow the
 * catalogue results). It creates NOTHING: "Add product" opens Quick Add filled from the register
 * entry, and the stock still has to be received or counted. A person who may not add products is
 * told to ask the owner.
 */
export function NotInYourProducts({
  query,
  canAdd,
  noHits,
  onAdd,
}: {
  query: string;
  canAdd: boolean;
  /** The catalogue search found nothing at all (the cashier's "ask the owner" line is only for that). */
  noHits: boolean;
  onAdd: (prefill: QuickAddPrefill) => void;
}) {
  const { results } = useNdaSuggestions(query, canAdd, 3);
  const entries = results.flatMap((r) => (r.source === 'nda' ? [r.entry] : []));
  if (!canAdd) {
    if (!noHits) return null;
    return (
      <p data-testid="pos-ask-owner" className="mt-2 text-xs text-fg-3">
        Not found. Ask the owner to add it.
      </p>
    );
  }
  if (entries.length === 0) return null;
  return (
    <ul data-testid="pos-not-in-products" className="mt-2 space-y-1">
      {entries.map((e) => (
        <li
          key={e.nda}
          data-testid="pos-not-in-products-row"
          className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-3"
        >
          <span>
            Not in your products: <span className="text-fg-2">{e.brand}</span> (NDA
            {e.inCurrentRegister ? '' : ', not in the current register'})
          </span>
          <Button
            size="sm"
            variant="ghost"
            data-testid="pos-not-in-products-add"
            onClick={() => onAdd({ brandName: e.brand, nda: e })}
          >
            Add product
          </Button>
        </li>
      ))}
    </ul>
  );
}

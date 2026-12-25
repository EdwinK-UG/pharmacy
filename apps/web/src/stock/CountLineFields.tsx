import { SpeakQuantity } from '../label-capture/SpeakQuantity.js';
import { GUESSED_NOTE, GUESSED_NOTE_TITLE } from '../products/scan-code.js';
import { Input } from '../ui/components.js';

/**
 * The fields of one counted line: quantity, the unit it was counted in, expiry, batch and cost.
 * Used by the count screen on the PC and by the phone counting mode, so a rule or an autofill added
 * here (a scanned GS1 pack filling expiry and batch, say) works in both.
 */

export interface CountLineValues {
  qty: string;
  /** A spoken or previously saved quantity already belongs to one unit. Draft only. */
  quantityBoundToUnit?: boolean;
  unitLevel: string;
  expiry: string;
  /** A non-medicine with no expiry date on it (a cannula, gloves). Medicines always need one. */
  noExpiry: boolean;
  batch: string;
  cost: string;
  /** The batch / expiry was filled from the GS1 code on the pack (until the person edits it). */
  batchFromPack?: boolean;
  expiryFromPack?: boolean;
  /** The pack code came without separators, so its batch / expiry were split by a guess. */
  packGuessed?: boolean;
  /** Filled by tapping Use on a photo reading: still to be checked against the pack. */
  batchFromPhoto?: boolean;
  expiryFromPhoto?: boolean;
}

/**
 * "from the pack code" under a field the GS1 code filled. When the scanner left out the code's
 * separators the split was a guess, so the note turns amber and asks for a check.
 */
function FromPackNote({ field, guessed }: { field: 'batch' | 'expiry'; guessed?: boolean }) {
  return guessed ? (
    <div
      data-testid={`oc-${field}-from-pack`}
      className="mt-1 text-[11px] text-amber-800"
      title={GUESSED_NOTE_TITLE}
    >
      {GUESSED_NOTE}
    </div>
  ) : (
    <div
      data-testid={`oc-${field}-from-pack`}
      className="mt-1 text-[11px] text-fg-3"
      title="Read from the 2D code on the pack. Check it against the printing; you can change it."
    >
      from the pack code
    </div>
  );
}

export function CountLineFields({
  addSpoken,
  product,
  values,
  onChange,
  units,
  unitName,
  nonMedicine,
  autoBatchAllowed,
  expired,
  qtyRef,
}: {
  addSpoken?: (values: CountLineValues, calculation: string) => void;
  product: string;
  values: CountLineValues;
  onChange: (patch: Partial<CountLineValues>) => void;
  units: ReadonlyArray<{ level: string; name: string; baseQty?: number }>;
  /** Name of the selected unit, for the cost label. */
  unitName: string | undefined;
  nonMedicine: boolean;
  autoBatchAllowed: boolean;
  /** The typed expiry has already passed. */
  expired: boolean;
  qtyRef?: React.Ref<HTMLInputElement>;
}) {
  return (
    <>
      <SpeakQuantity
        units={units}
        target={[product, values.batch, values.expiry].filter(Boolean).join(' · ')}
        revision={values}
        addToSection={Boolean(addSpoken)}
        onCount={({ line, calculation }) => {
          const changed = values.unitLevel !== line.unit.level;
          const patch = {
            qty: String(line.count),
            quantityBoundToUnit: true,
            unitLevel: line.unit.level,
            ...(changed ? { cost: '' } : {}),
          };
          if (addSpoken) addSpoken({ ...values, ...patch }, calculation);
          else onChange(patch);
          if (changed && values.cost)
            return 'Unit changed. Check the cost per ' + line.unit.name + '.';
        }}
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <label htmlFor="oc-qty" className="ds-field-label">
            Quantity *
          </label>
          <Input
            id="oc-qty"
            ref={qtyRef}
            data-testid="oc-qty"
            inputMode="numeric"
            value={values.qty}
            onChange={(e) => onChange({ qty: e.target.value, quantityBoundToUnit: false })}
          />
        </div>
        <div>
          <label htmlFor="oc-unit" className="ds-field-label">
            Counted in
          </label>
          <select
            id="oc-unit"
            data-testid="oc-unit"
            value={values.unitLevel}
            onChange={(e) => {
              if (e.target.value === values.unitLevel) return;
              onChange({
                unitLevel: e.target.value,
                cost: '',
                ...(values.quantityBoundToUnit ? { qty: '', quantityBoundToUnit: false } : {}),
              });
            }}
            className="ds-input"
          >
            {units.map((u) => (
              <option key={u.level} value={u.level}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="oc-expiry" className="ds-field-label">
            Expiry (MM/YYYY or DD/MM/YYYY) {nonMedicine ? '' : '*'}
          </label>
          <Input
            id="oc-expiry"
            data-testid="oc-expiry"
            placeholder={values.noExpiry ? 'No expiry' : '06/2028'}
            disabled={values.noExpiry}
            value={values.noExpiry ? '' : values.expiry}
            onChange={(e) =>
              onChange({ expiry: e.target.value, expiryFromPack: false, expiryFromPhoto: false })
            }
          />
          {values.expiryFromPack && <FromPackNote field="expiry" guessed={values.packGuessed} />}
          {values.expiryFromPhoto && (
            <div
              data-testid="oc-expiry-from-photo"
              className="mt-1 text-[11px] text-amber-800"
              title="Read from a photo of the pack. Check it against the printing; you can change it."
            >
              from the photo: check it
            </div>
          )}
          {nonMedicine && (
            <label className="mt-1 flex items-center gap-1 text-xs text-fg-3">
              <input
                type="checkbox"
                data-testid="oc-no-expiry"
                checked={values.noExpiry}
                onChange={(e) => onChange({ noExpiry: e.target.checked })}
              />
              No expiry on it
            </label>
          )}
        </div>
        <div>
          <label htmlFor="oc-batch" className="ds-field-label">
            Batch (optional)
          </label>
          <Input
            id="oc-batch"
            data-testid="oc-batch"
            placeholder={autoBatchAllowed ? 'None on pack: automatic' : 'From the pack'}
            value={values.batch}
            onChange={(e) =>
              onChange({ batch: e.target.value, batchFromPack: false, batchFromPhoto: false })
            }
          />
          {values.batchFromPack && <FromPackNote field="batch" guessed={values.packGuessed} />}
          {values.batchFromPhoto && (
            <div
              data-testid="oc-batch-from-photo"
              className="mt-1 text-[11px] text-amber-800"
              title="Read from a photo of the pack. Check it against the printing; you can change it."
            >
              from the photo: check it
            </div>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <label htmlFor="oc-cost" className="ds-field-label">
            Cost per {unitName ?? 'unit'} (UGX, optional)
          </label>
          <Input
            id="oc-cost"
            data-testid="oc-cost"
            inputMode="numeric"
            value={values.cost}
            onChange={(e) => onChange({ cost: e.target.value })}
          />
        </div>
        <div className="col-span-2 flex items-end gap-2 text-xs text-fg-3 sm:col-span-3">
          {expired && (
            <span data-testid="oc-expired-note" className="text-[color:var(--ds-expired,#b91c1c)]">
              This date has passed: the stock is counted but blocked from sale. Write it off from
              Stock adjust.
            </span>
          )}
          {!values.batch.trim() && autoBatchAllowed && !expired && (
            <span>
              No batch typed: the app makes an automatic batch id and flags it. A recall cannot find
              it by number.
            </span>
          )}
        </div>
      </div>
    </>
  );
}

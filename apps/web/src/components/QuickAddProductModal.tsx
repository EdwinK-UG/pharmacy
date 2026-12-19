import {
  DOSAGE_FORMS,
  SEED_GENERICS,
  type QuickAddProductInput,
  type RegulatoryClass,
} from '@dawa/core';
import { PRODUCT_KIND_LABELS, PRODUCT_KINDS, type ProductKind } from '@dawa/core';
import {
  describePack,
  NDA_SOURCE_LABELS,
  type NdaEntry,
  type NonDrugItem,
} from '@dawa/core/reference';
import { useState, type FormEvent } from 'react';
import {
  barcodeUnitLevel,
  buildUnits,
  formFillFromNda,
  packFieldsFrom,
  type PackFields,
} from '../products/nda-prefill.js';
import { REG_CLASS_OPTIONS } from '../products/reg-classes.js';
import { barcodeFromScan } from '../products/scan-code.js';
import { useNdaSuggestions, type RefSuggestion } from '../reference/useNdaSuggestions.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Button, Modal } from '../ui/components.js';
import { NdaSuggestList } from './NdaSuggestList.js';

/** Suggestions a caller can put in the form (the user edits them; nothing here is clinical). */
export interface QuickAddPrefill {
  brandName?: string;
  /** Base units per pack. */
  packBaseQty?: number;
  barcode?: string;
  /** An entry of the NDA register to start from (the count screen passes the one the person picked). */
  nda?: NdaEntry;
  /** A common non-drug item to start from (a cannula, gloves ...). */
  nonDrug?: NonDrugItem;
}

export interface QuickAddProductModalProps {
  open: boolean;
  onClose: () => void;
  onSave: (input: QuickAddProductInput) => Promise<void>;
  /**
   * Starting values for the form. The form is read when it mounts: a caller that wants a fresh
   * form for each opening gives the modal a new `key`.
   */
  prefill?: QuickAddPrefill;
}

/** The strip size quick add starts from: most strips of tablets hold 10 (owner, 2026-12-13). */
const DEFAULT_STRIP_QTY = '10';

/** A strip size fits a pack when it holds more than one unit, fewer than the pack, and divides it. */
function stripFits(innerQty: string, packQty: number): boolean {
  const inner = Number(innerQty);
  return (
    Number.isSafeInteger(inner) &&
    Number.isSafeInteger(packQty) &&
    inner > 1 &&
    inner < packQty &&
    packQty % inner === 0
  );
}

/** The pack fields for a non-drug item: its own unit names, and NO invented quantity (the shop types it). */
function nonDrugPack(item: NonDrugItem): PackFields {
  const top = item.units[1] ?? 'box';
  return {
    baseUnitName: item.units[0] ?? 'piece',
    content: '',
    packBaseQty: '',
    innerQty: '',
    innerName: 'strip',
    topName: top.charAt(0).toUpperCase() + top.slice(1),
    splittable: null,
  };
}

export function QuickAddProductModal({
  open,
  onClose,
  onSave,
  prefill,
}: QuickAddProductModalProps) {
  const initial = prefill?.nda ? formFillFromNda(prefill.nda) : null;
  const startItem = prefill?.nonDrug ?? null;
  const [brandName, setBrandName] = useState(
    initial?.brandName ?? startItem?.name ?? prefill?.brandName ?? '',
  );
  const [kind, setKind] = useState<ProductKind>(startItem?.kind ?? 'medicine');
  const [nonDrug, setNonDrug] = useState<NonDrugItem | null>(startItem);
  const [genericId, setGenericId] = useState<string>(initial?.genericId ?? '');
  const [newGeneric, setNewGeneric] = useState(initial?.newGeneric ?? null);
  const [strengthValue, setStrengthValue] = useState(initial?.strengthValue ?? '');
  const [strengthUnit, setStrengthUnit] = useState(initial?.strengthUnit || 'mg');
  const [dosageForm, setDosageForm] = useState(initial?.dosageForm ?? 'tablet');
  const [regClass, setRegClass] = useState<RegulatoryClass>(initial?.regClass ?? 'OTC');
  const [sellPriceStr, setSellPriceStr] = useState('');
  /** The person said, on purpose, that this product has no price yet (it is saved at 0 to set later). */
  const [noPriceYet, setNoPriceYet] = useState(false);
  const [pack, setPack] = useState<PackFields>(() => ({
    baseUnitName: '',
    content: '',
    packBaseQty: prefill?.packBaseQty ? String(prefill.packBaseQty) : '10',
    innerQty: DEFAULT_STRIP_QTY,
    innerName: 'strip',
    topName: 'Pack',
    splittable: null,
    ...(initial?.pack ?? {}),
    ...(startItem ? nonDrugPack(startItem) : {}),
  }));
  /**
   * The strip size is still the default 10, not typed and not from the register (ADR-032). A default
   * that does not fit the pack (a pack of 10, or of 15) adds no strip instead of stopping the save.
   */
  const [stripIsDefault, setStripIsDefault] = useState(!initial?.pack && !startItem);
  const [nda, setNda] = useState<NdaEntry | null>(prefill?.nda ?? null);
  const [packIdx, setPackIdx] = useState(0);
  const [manufacturer, setManufacturer] = useState(initial?.manufacturer ?? '');
  const [barcode, setBarcode] = useState(prefill?.barcode ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [brandFocused, setBrandFocused] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const suggestions = useNdaSuggestions(
    brandName,
    brandFocused && nda === null && nonDrug === null,
  );

  if (!open) return null;

  const selectedForm = DOSAGE_FORMS.find((f) => f.code === dosageForm) ?? DOSAGE_FORMS[0];
  const nonMed = kind !== 'medicine';
  // A non-medicine is sold by the piece and, when its pack holds more than one, by the pack too.
  const splittable = nonMed
    ? Number(pack.packBaseQty) > 1
    : (pack.splittable ?? selectedForm?.defaultSplittable ?? true);

  /** Picks an NDA register entry: fills the form from it. The person still checks every field. */
  function applyNda(entry: NdaEntry, index = 0) {
    const fill = formFillFromNda(entry, index);
    setNda(entry);
    setPackIdx(index);
    setBrandName(fill.brandName);
    setGenericId(fill.genericId);
    setNewGeneric(fill.newGeneric);
    setStrengthValue(fill.strengthValue);
    setStrengthUnit(fill.strengthUnit || 'mg');
    if (fill.dosageForm) setDosageForm(fill.dosageForm);
    if (fill.regClass) setRegClass(fill.regClass);
    setManufacturer(fill.manufacturer);
    if (fill.pack) {
      setPack(fill.pack);
      setStripIsDefault(false);
    }
    setHighlight(0);
  }

  /** Picks a common non-drug item: a different kind of product, with no generic, strength or dose. */
  function applyNonDrug(item: NonDrugItem) {
    setNda(null);
    setNewGeneric(null);
    setGenericId('');
    setStrengthValue('');
    setKind(item.kind);
    setNonDrug(item);
    setBrandName(item.name);
    setManufacturer('');
    setPack(nonDrugPack(item));
    setHighlight(0);
  }

  function applySuggestion(r: RefSuggestion) {
    if (r.source === 'nda') {
      setKind('medicine');
      setNonDrug(null);
      applyNda(r.entry);
    } else applyNonDrug(r.item);
  }

  function clearNda() {
    setNonDrug(null);
    setNda(null);
    setNewGeneric(null);
    setManufacturer('');
    setPack((p) => ({
      ...p,
      baseUnitName: '',
      content: '',
      innerQty: DEFAULT_STRIP_QTY,
      splittable: null,
    }));
    setStripIsDefault(true);
  }

  function handleGenericChange(nextGenericId: string) {
    setGenericId(nextGenericId);
    const found = SEED_GENERICS.find((g) => g.id === nextGenericId);
    if (found) {
      setRegClass(found.defaultRegClass);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmedBrand = brandName.trim();
    if (!trimmedBrand) {
      setError('Brand name is required.');
      return;
    }

    if (!noPriceYet && sellPriceStr.trim() === '') {
      setError('Enter the selling price in UGX, or tick "No price yet" to set it later.');
      return;
    }
    const parsedPrice = noPriceYet ? 0 : Number(sellPriceStr);
    if (!Number.isSafeInteger(parsedPrice) || parsedPrice < 0) {
      setError('Sell price must be a whole-number UGX amount (no decimals).');
      return;
    }

    const parsedBaseQty = splittable || nonMed ? Number(pack.packBaseQty) : 1;
    if (!Number.isSafeInteger(parsedBaseQty) || parsedBaseQty <= 0) {
      setError('Pack base quantity must be a positive whole number.');
      return;
    }
    if (splittable && !nonMed && pack.innerQty.trim() !== '') {
      if (!stripFits(pack.innerQty, parsedBaseQty) && !stripIsDefault) {
        setError(
          `A strip must hold fewer units than the pack, and fit it exactly (${String(parsedBaseQty)} ÷ ${pack.innerQty}).`,
        );
        return;
      }
    }

    const units = buildUnits({
      dosageForm: nonMed ? 'tablet' : dosageForm,
      pack: nonMed
        ? { ...pack, baseUnitName: pack.baseUnitName.trim() || 'piece', innerQty: '', splittable }
        : { ...pack, splittable },
      packPriceUgx: parsedPrice,
      barcode: barcode.trim() || null,
    });

    const trimmedBarcode = barcode.trim();
    setSaving(true);
    try {
      await onSave({
        brandName: trimmedBrand,
        kind,
        genericId: nonMed
          ? null
          : newGeneric && genericId === newGeneric.id
            ? null
            : genericId || null,
        newGeneric: !nonMed && newGeneric && genericId === newGeneric.id ? newGeneric : null,
        manufacturer: manufacturer.trim() || null,
        ndaRegNo: nonMed ? null : (nda?.nda ?? null),
        strengthValue: nonMed ? null : strengthValue.trim() || null,
        strengthUnit: !nonMed && strengthValue.trim() ? strengthUnit.trim() || null : null,
        dosageForm: nonMed ? null : dosageForm,
        regClass: nonMed ? 'Unclassified' : regClass,
        isControlled: !nonMed && regClass === 'Controlled',
        coldChain: nonMed
          ? false
          : (SEED_GENERICS.find((g) => g.id === genericId)?.coldChain ?? false),
        units,
        barcodes: trimmedBarcode
          ? [
              {
                code: trimmedBarcode,
                symbology: trimmedBarcode.length === 13 ? 'EAN13' : 'CODE128',
                unitLevel: barcodeUnitLevel(units),
              },
            ]
          : [],
      });

      setBrandName('');
      setGenericId('');
      setNewGeneric(null);
      setNda(null);
      setNonDrug(null);
      setKind('medicine');
      setStrengthValue('');
      setSellPriceStr('');
      setNoPriceYet(false);
      setBarcode('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal label="Quick Add Product">
      <div>
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-xl font-bold text-fg-1">Quick Add Product</h3>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close (Esc)
          </Button>
        </div>

        <form
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          className="space-y-4"
        >
          {error && (
            <div
              role="alert"
              className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700"
            >
              {error}
            </div>
          )}

          <div className="relative">
            <label htmlFor="qa-brand" className="block text-xs font-medium text-slate-700 mb-1">
              Brand / Product Name *
            </label>
            <input
              id="qa-brand"
              data-testid="qa-brand"
              type="text"
              autoFocus
              autoComplete="off"
              role="combobox"
              aria-expanded={suggestions.results.length > 0}
              aria-controls="nda-suggestions"
              value={brandName}
              onChange={(e) => {
                setBrandName(e.target.value);
                setHighlight(0);
                // Typing again after a pick means this is no longer that register entry.
                if (nda || nonDrug) clearNda();
              }}
              onFocus={() => setBrandFocused(true)}
              onBlur={() => setBrandFocused(false)}
              onKeyDown={(e) => {
                const r = suggestions.results;
                if (r.length === 0) return;
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight((h) => Math.min(r.length - 1, h + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight((h) => Math.max(0, h - 1));
                } else if (e.key === 'Enter') {
                  const pick = r[highlight];
                  if (pick) {
                    e.preventDefault();
                    applySuggestion(pick);
                  }
                }
              }}
              placeholder="e.g. Panadol Extra: type a brand or generic name"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            {nda === null && nonDrug === null && brandFocused && (
              <NdaSuggestList
                results={suggestions.results}
                highlighted={highlight}
                onHover={setHighlight}
                onPick={(r) => applySuggestion(r)}
              />
            )}
            {nda && (
              <div
                data-testid="qa-nda-chip"
                className="mt-1.5 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs text-sky-900"
              >
                <strong>From the {NDA_SOURCE_LABELS[nda.source].toLowerCase()}</strong> {nda.nda}
                {nda.country ? ` · made in ${nda.country}` : ''}.
                {!nda.inCurrentRegister && (
                  <span data-testid="qa-nda-not-current">
                    {' '}
                    Not in the current NDA register (an older list): check the pack before you use
                    it.
                  </span>
                )}{' '}
                Check every field below; the price is yours to set.{' '}
                <button type="button" className="underline" onClick={clearNda}>
                  Not this one
                </button>
                {nda.packs.length > 1 && (
                  <label className="mt-1 block">
                    Pack:{' '}
                    <select
                      data-testid="qa-nda-pack"
                      value={packIdx}
                      onChange={(e) => {
                        const i = Number(e.target.value);
                        const p = nda.packs[i];
                        setPackIdx(i);
                        if (p) setPack(packFieldsFrom(p));
                      }}
                      className="rounded border border-slate-300 bg-white px-1 py-0.5"
                    >
                      {nda.packs.map((p, i) => (
                        <option key={describePack(p)} value={i}>
                          {describePack(p)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}
            {nonDrug && (
              <div
                data-testid="qa-nondrug-chip"
                className="mt-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs text-emerald-900"
              >
                <strong>Common non-drug item</strong> (built in, not from the NDA register). Set the
                size of the pack and the price yourself.{' '}
                <button type="button" className="underline" onClick={clearNda}>
                  Not this one
                </button>
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="qa-kind" className="block text-xs font-medium text-slate-700 mb-1">
                What is it?
              </label>
              <select
                id="qa-kind"
                data-testid="qa-kind"
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as ProductKind);
                  if (e.target.value !== 'medicine') setNda(null);
                }}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
              >
                {PRODUCT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {PRODUCT_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            {nonMed && (
              <div>
                <label
                  htmlFor="qa-base-unit"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Sold by the (unit)
                </label>
                <input
                  id="qa-base-unit"
                  data-testid="qa-base-unit"
                  type="text"
                  value={pack.baseUnitName}
                  onChange={(e) => setPack((p) => ({ ...p, baseUnitName: e.target.value }))}
                  placeholder="piece"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            )}
          </div>

          {!nonMed && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="qa-generic"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    Generic (WHO INN)
                  </label>
                  <select
                    id="qa-generic"
                    data-testid="qa-generic"
                    value={genericId}
                    onChange={(e) => handleGenericChange(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                  >
                    <option value="">— Select Generic —</option>
                    {newGeneric && (
                      <option value={newGeneric.id}>{newGeneric.innName} (NDA register)</option>
                    )}
                    {SEED_GENERICS.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.innName}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="qa-form"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    Dosage Form
                  </label>
                  <select
                    id="qa-form"
                    data-testid="qa-form"
                    value={dosageForm}
                    onChange={(e) => {
                      setDosageForm(e.target.value);
                      setPack((p) => ({ ...p, splittable: null, baseUnitName: '', content: '' }));
                    }}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                  >
                    {DOSAGE_FORMS.map((f) => (
                      <option key={f.code} value={f.code}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="qa-strength"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    Strength
                  </label>
                  <input
                    id="qa-strength"
                    data-testid="qa-strength"
                    type="text"
                    value={strengthValue}
                    onChange={(e) => setStrengthValue(e.target.value)}
                    placeholder="500"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="qa-unit"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    Unit
                  </label>
                  <input
                    id="qa-unit"
                    type="text"
                    value={strengthUnit}
                    onChange={(e) => setStrengthUnit(e.target.value)}
                    placeholder="mg"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="qa-class"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    Reg Class
                  </label>
                  <select
                    id="qa-class"
                    data-testid="qa-class"
                    value={regClass}
                    onChange={(e) => setRegClass(e.target.value as RegulatoryClass)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                  >
                    {REG_CLASS_OPTIONS.map((rc) => (
                      <option key={rc.value} value={rc.value}>
                        {rc.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="qa-price" className="block text-xs font-medium text-slate-700 mb-1">
                {splittable || nonMed ? 'Pack Sell Price (UGX) *' : 'Unit Sell Price (UGX) *'}
              </label>
              <input
                id="qa-price"
                data-testid="qa-price"
                type="number"
                step="1"
                min="0"
                value={noPriceYet ? '' : sellPriceStr}
                disabled={noPriceYet}
                onChange={(e) => setSellPriceStr(e.target.value)}
                placeholder="2500"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
              />
              <label className="mt-1 flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  data-testid="qa-no-price"
                  checked={noPriceYet}
                  onChange={(e) => setNoPriceYet(e.target.checked)}
                />
                No price yet (I will set it later)
              </label>
            </div>

            {splittable || nonMed ? (
              <div>
                <label
                  htmlFor="qa-base-qty"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Base Units / Pack *
                </label>
                <input
                  id="qa-base-qty"
                  data-testid="qa-base-qty"
                  type="number"
                  step="1"
                  min="1"
                  value={pack.packBaseQty}
                  onChange={(e) => setPack((p) => ({ ...p, packBaseQty: e.target.value }))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
            ) : (
              <div className="flex items-end pb-2 text-xs text-slate-500">
                Sold as one {pack.baseUnitName || selectedForm?.defaultBaseUnitName}
                {pack.content ? ` of ${pack.content}` : ''}
              </div>
            )}
          </div>

          {splittable && !nonMed && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="qa-strip-qty"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Units per strip (optional)
                </label>
                <input
                  id="qa-strip-qty"
                  data-testid="qa-strip-qty"
                  type="number"
                  step="1"
                  min="0"
                  value={pack.innerQty}
                  onChange={(e) => {
                    setStripIsDefault(false);
                    setPack((p) => ({ ...p, innerQty: e.target.value }));
                  }}
                  placeholder="10"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
              <div
                className="flex items-end pb-2 text-xs text-slate-500"
                data-testid="qa-strip-note"
              >
                {stripIsDefault &&
                pack.innerQty.trim() !== '' &&
                !stripFits(pack.innerQty, Number(pack.packBaseQty))
                  ? 'This pack is one strip, so no separate strip is added.'
                  : 'A strip lets the counter sell and count loose strips.'}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="qa-mfr" className="block text-xs font-medium text-slate-700 mb-1">
              Manufacturer (optional)
            </label>
            <input
              id="qa-mfr"
              data-testid="qa-mfr"
              type="text"
              value={manufacturer}
              onChange={(e) => setManufacturer(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="qa-barcode" className="block text-xs font-medium text-slate-700 mb-1">
              Barcode (EAN-13 / GTIN — optional)
            </label>
            <div className="flex items-center gap-2">
              <input
                id="qa-barcode"
                data-testid="qa-barcode"
                type="text"
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                placeholder="Scan or type the barcode"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
              />
              <CameraScanButton
                size="sm"
                testId="qa-scan-camera"
                label="Scan"
                onDetected={(text) => setBarcode(barcodeFromScan(text))}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" data-testid="qa-submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save Product'}
            </Button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

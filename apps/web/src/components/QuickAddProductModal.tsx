import {
  divRoundHalfUpUgx,
  DOSAGE_FORMS,
  SEED_GENERICS,
  ugx,
  type QuickAddProductInput,
  type RegulatoryClass,
} from '@dawa/core';
import { useState, type FormEvent } from 'react';
import { barcodeFromScan } from '../products/scan-code.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Button, Modal } from '../ui/components.js';

/** Suggestions a caller can put in the form (the user edits them; nothing here is clinical). */
export interface QuickAddPrefill {
  brandName?: string;
  /** Base units per pack. */
  packBaseQty?: number;
  barcode?: string;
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

const REG_CLASSES: ReadonlyArray<{ value: RegulatoryClass; label: string }> = [
  { value: 'OTC', label: 'OTC (General Sale)' },
  { value: 'ClassC', label: 'Class C (Pharmacy Only)' },
  { value: 'ClassB', label: 'Class B (Prescription)' },
  { value: 'ClassA', label: 'Class A (Restricted)' },
  { value: 'Controlled', label: 'Controlled Drug' },
];

export function QuickAddProductModal({
  open,
  onClose,
  onSave,
  prefill,
}: QuickAddProductModalProps) {
  const [brandName, setBrandName] = useState(prefill?.brandName ?? '');
  const [genericId, setGenericId] = useState<string>('');
  const [strengthValue, setStrengthValue] = useState('');
  const [strengthUnit, setStrengthUnit] = useState('mg');
  const [dosageForm, setDosageForm] = useState('tablet');
  const [regClass, setRegClass] = useState<RegulatoryClass>('OTC');
  const [sellPriceStr, setSellPriceStr] = useState('');
  const [packBaseQtyStr, setPackBaseQtyStr] = useState(
    prefill?.packBaseQty ? String(prefill.packBaseQty) : '10',
  );
  const [barcode, setBarcode] = useState(prefill?.barcode ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const selectedForm = DOSAGE_FORMS.find((f) => f.code === dosageForm) ?? DOSAGE_FORMS[0];
  const splittable = selectedForm?.defaultSplittable ?? true;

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

    const parsedPrice = Number(sellPriceStr);
    if (!Number.isSafeInteger(parsedPrice) || parsedPrice < 0) {
      setError('Sell price must be a whole-number UGX amount (no decimals).');
      return;
    }

    const parsedBaseQty = splittable ? Number(packBaseQtyStr) : 1;
    if (!Number.isSafeInteger(parsedBaseQty) || parsedBaseQty <= 0) {
      setError('Pack base quantity must be a positive whole number.');
      return;
    }

    const baseUnitName = selectedForm?.defaultBaseUnitName ?? 'unit';
    const units: QuickAddProductInput['units'] = splittable
      ? [
          {
            level: baseUnitName,
            name: baseUnitName,
            baseQty: 1,
            sellPriceUgx: divRoundHalfUpUgx(ugx(parsedPrice), parsedBaseQty) as number,
            splittable: true,
          },
          {
            level: 'pack',
            name: `Pack (${String(parsedBaseQty)})`,
            baseQty: parsedBaseQty,
            sellPriceUgx: parsedPrice,
            barcode: barcode.trim() || null,
            splittable: true,
          },
        ]
      : [
          {
            level: baseUnitName,
            name: baseUnitName,
            baseQty: 1,
            sellPriceUgx: parsedPrice,
            barcode: barcode.trim() || null,
            splittable: false,
          },
        ];

    const trimmedBarcode = barcode.trim();
    setSaving(true);
    try {
      await onSave({
        brandName: trimmedBrand,
        genericId: genericId || null,
        strengthValue: strengthValue.trim() || null,
        strengthUnit: strengthValue.trim() ? strengthUnit.trim() || null : null,
        dosageForm,
        regClass,
        isControlled: regClass === 'Controlled',
        coldChain: SEED_GENERICS.find((g) => g.id === genericId)?.coldChain ?? false,
        units,
        barcodes: trimmedBarcode
          ? [
              {
                code: trimmedBarcode,
                symbology: trimmedBarcode.length === 13 ? 'EAN13' : 'CODE128',
                unitLevel: splittable ? 'pack' : baseUnitName,
              },
            ]
          : [],
      });

      setBrandName('');
      setGenericId('');
      setStrengthValue('');
      setSellPriceStr('');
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

          <div>
            <label htmlFor="qa-brand" className="block text-xs font-medium text-slate-700 mb-1">
              Brand / Product Name *
            </label>
            <input
              id="qa-brand"
              data-testid="qa-brand"
              type="text"
              autoFocus
              value={brandName}
              onChange={(e) => setBrandName(e.target.value)}
              placeholder="e.g. Panadol Extra"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="qa-generic" className="block text-xs font-medium text-slate-700 mb-1">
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
                {SEED_GENERICS.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.innName}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="qa-form" className="block text-xs font-medium text-slate-700 mb-1">
                Dosage Form
              </label>
              <select
                id="qa-form"
                data-testid="qa-form"
                value={dosageForm}
                onChange={(e) => setDosageForm(e.target.value)}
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
              <label htmlFor="qa-unit" className="block text-xs font-medium text-slate-700 mb-1">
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
              <label htmlFor="qa-class" className="block text-xs font-medium text-slate-700 mb-1">
                Reg Class
              </label>
              <select
                id="qa-class"
                data-testid="qa-class"
                value={regClass}
                onChange={(e) => setRegClass(e.target.value as RegulatoryClass)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
              >
                {REG_CLASSES.map((rc) => (
                  <option key={rc.value} value={rc.value}>
                    {rc.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="qa-price" className="block text-xs font-medium text-slate-700 mb-1">
                {splittable ? 'Pack Sell Price (UGX) *' : 'Unit Sell Price (UGX) *'}
              </label>
              <input
                id="qa-price"
                data-testid="qa-price"
                type="number"
                step="1"
                min="0"
                value={sellPriceStr}
                onChange={(e) => setSellPriceStr(e.target.value)}
                placeholder="2500"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
              />
            </div>

            {splittable ? (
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
                  value={packBaseQtyStr}
                  onChange={(e) => setPackBaseQtyStr(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
            ) : (
              <div className="flex items-end pb-2 text-xs text-slate-500">
                Non-splittable ({selectedForm?.defaultBaseUnitName})
              </div>
            )}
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

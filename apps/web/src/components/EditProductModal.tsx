import {
  PRODUCT_KIND_LABELS,
  PRODUCT_KINDS,
  type ProductKind,
  type RegulatoryClass,
} from '@dawa/core';
import { useEffect, useState, type FormEvent } from 'react';
import {
  discontinueProduct,
  loadProductEditInfo,
  reactivateProduct,
  removeProduct,
  setProductClass,
  setProductKind,
  type ProductEditInfo,
} from '../products/lifecycle.js';
import { REG_CLASS_OPTIONS } from '../products/reg-classes.js';
import { Button, Modal } from '../ui/components.js';

/** The word a person types to confirm discontinuing a product that still has stock on hand. */
export const DISCONTINUE_CONFIRM_PHRASE = 'DISCONTINUE';

export interface EditProductModalProps {
  productId: string;
  /** May this person remove, discontinue or reactivate (`catalogue.remove`)? */
  canRemove: boolean;
  /** May this person edit the product (`catalogue.edit`)? */
  canEdit: boolean;
  /** May this person change a medicine's class once it is set (owner or pharmacist)? */
  canChangeClass?: boolean;
  onClose: () => void;
  /** Something changed: the lists and the till's catalogue must read it again. */
  onChanged: () => void;
  onAdjust?: () => void;
}

/**
 * Edit product (P1c): the product's kind, and the three lifecycle actions. A product with no
 * history can be REMOVED; one with history can only be DISCONTINUED (hidden from selling, receiving
 * and new counts, history kept) and later REACTIVATED. The rules are enforced by the command bus;
 * this form only explains them and asks for a reason.
 */
export function EditProductModal({
  productId,
  canRemove,
  canEdit,
  canChangeClass = false,
  onClose,
  onChanged,
  onAdjust,
}: EditProductModalProps) {
  const [info, setInfo] = useState<ProductEditInfo | null>(null);
  const [kind, setKind] = useState<ProductKind>('medicine');
  const [regClass, setRegClass] = useState<RegulatoryClass>('Unclassified');
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void loadProductEditInfo(productId).then(
      (i) => {
        if (!alive) return;
        setInfo(i);
        setKind(i.kind);
        setRegClass(i.regClass);
      },
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [productId]);

  async function run(work: () => Promise<void>, done: string, closeAfter: boolean) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      onChanged();
      if (closeAfter) {
        onClose();
        return;
      }
      setInfo(await loadProductEditInfo(productId));
      setNotice(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const noExpiryBlock =
    info !== null && kind === 'medicine' && info.kind !== 'medicine' && info.noExpiryBase > 0;
  const reasonOk = reason.trim().length >= 3;
  const stockOnHand = info?.onHandBase ?? 0;
  const needsTyped = info !== null && info.hasHistory && stockOnHand !== 0;
  const typedOk = !needsTyped || typed.trim() === DISCONTINUE_CONFIRM_PHRASE;

  function saveClass(e: FormEvent) {
    e.preventDefault();
    if (!info || regClass === 'Unclassified' || regClass === info.regClass) return;
    if (info.regClass !== 'Unclassified' && !canChangeClass) return;
    void run(() => setProductClass(productId, regClass), 'Class saved.', false);
  }

  function saveKind(e: FormEvent) {
    e.preventDefault();
    if (!info || kind === info.kind) return;
    void run(() => setProductKind(productId, kind), 'Kind saved.', false);
  }

  return (
    <Modal label="Edit product">
      <div data-testid="edit-product">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-xl font-bold text-fg-1">
            Edit product{info ? `: ${info.brandName}` : ''}
          </h3>
          <Button variant="ghost" size="sm" onClick={onClose} data-testid="edit-product-close">
            Close
          </Button>
        </div>

        {error && (
          <div
            role="alert"
            data-testid="edit-product-error"
            className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            data-testid="edit-product-notice"
            className="mb-3 text-sm text-teal-800"
          >
            {notice}
          </div>
        )}

        {info && (
          <div className="space-y-6">
            {info.lifecycle === 'active' && onAdjust && (
              <Button size="sm" onClick={onAdjust}>
                Adjust stock
              </Button>
            )}
            {info.lifecycle === 'discontinued' && (
              <p className="text-sm text-fg-2" data-testid="edit-product-discontinued">
                This product is <strong>discontinued</strong>: it is hidden from search, Sell,
                Receive and new counts. Its history and reports are kept.
              </p>
            )}

            <form onSubmit={saveKind} className="space-y-2">
              <label htmlFor="ep-kind" className="block text-xs font-medium text-fg-2">
                What kind of product is it?
              </label>
              <select
                id="ep-kind"
                data-testid="edit-product-kind"
                value={kind}
                disabled={!canEdit || busy}
                onChange={(e) => {
                  setKind(e.target.value as ProductKind);
                  setError(null);
                  setNotice(null);
                }}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              >
                {PRODUCT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {PRODUCT_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
              {noExpiryBlock && (
                <p
                  role="alert"
                  data-testid="edit-product-kind-block"
                  className="text-xs text-red-700"
                >
                  This product holds {String(info.noExpiryBase)} with no expiry date, so it cannot
                  become a medicine (a medicine always needs an expiry). Sell, adjust or write off
                  that stock first, or keep the current kind.
                </p>
              )}
              <Button
                type="submit"
                variant="primary"
                data-testid="edit-product-save-kind"
                disabled={!canEdit || busy || kind === info.kind || noExpiryBlock}
              >
                Save kind
              </Button>
            </form>

            {info.kind === 'medicine' && (
              <MedicineClassField
                current={info.regClass}
                picked={regClass}
                changeable={canChangeClass}
                disabled={!canEdit || busy}
                onPick={(rc) => {
                  setRegClass(rc);
                  setError(null);
                  setNotice(null);
                }}
                onSave={saveClass}
              />
            )}

            <section className="space-y-2 border-t border-hairline pt-4">
              <h4 className="text-sm font-semibold text-fg-1">
                {info.lifecycle === 'discontinued'
                  ? 'Reactivate'
                  : info.hasHistory
                    ? 'Discontinue'
                    : 'Remove'}
              </h4>
              {!canRemove ? (
                <p className="text-sm text-fg-3" data-testid="edit-product-no-permission">
                  Only an owner or a pharmacist can remove, discontinue or reactivate a product.
                </p>
              ) : (
                <>
                  {info.lifecycle === 'discontinued' ? (
                    <p className="text-sm text-fg-2">
                      Put this product back on the shelf list: it will show in search, Sell and
                      Receive again.
                    </p>
                  ) : info.hasHistory ? (
                    <p className="text-sm text-fg-2">
                      This product has history (stock, sales or receipts), so it cannot be deleted.
                      Discontinuing hides it from search, Sell, Receive and new counts. Its history
                      and reports stay as they are, and you can reactivate it later. A scanned
                      barcode will say &ldquo;discontinued product&rdquo; instead of selling it.
                    </p>
                  ) : (
                    <p className="text-sm text-fg-2">
                      This product has no history, so it can be removed. It disappears from search,
                      Sell, Receive and counts. The removal is kept in the audit log, with your name
                      and the reason.
                    </p>
                  )}
                  {needsTyped && info.lifecycle !== 'discontinued' && (
                    <p
                      role="alert"
                      data-testid="edit-product-stock-warning"
                      className="text-sm text-amber-800"
                    >
                      {String(stockOnHand)} still on hand. That stock stays on hand and stays in
                      your stock reports; it is not sold or written off by discontinuing. It can be
                      written off in Expiry review where applicable. Reactivate the product before
                      adjusting its count. Type <strong>{DISCONTINUE_CONFIRM_PHRASE}</strong> to
                      confirm.
                    </p>
                  )}
                  <label htmlFor="ep-reason" className="block text-xs font-medium text-fg-2">
                    Reason (required)
                  </label>
                  <input
                    id="ep-reason"
                    data-testid="edit-product-reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={300}
                    autoComplete="off"
                    placeholder="For example: added by mistake, supplier stopped making it"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                  {needsTyped && info.lifecycle !== 'discontinued' && (
                    <input
                      data-testid="edit-product-typed"
                      aria-label={`Type ${DISCONTINUE_CONFIRM_PHRASE} to confirm`}
                      value={typed}
                      onChange={(e) => setTyped(e.target.value)}
                      autoComplete="off"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  )}
                  {info.lifecycle === 'discontinued' ? (
                    <Button
                      variant="primary"
                      data-testid="edit-product-reactivate"
                      disabled={busy || !reasonOk}
                      onClick={() =>
                        void run(
                          () => reactivateProduct(productId, reason.trim()),
                          'Reactivated.',
                          true,
                        )
                      }
                    >
                      Reactivate product
                    </Button>
                  ) : info.hasHistory ? (
                    <Button
                      variant="primary"
                      data-testid="edit-product-discontinue"
                      disabled={busy || !reasonOk || !typedOk}
                      onClick={() =>
                        void run(
                          () =>
                            discontinueProduct(productId, reason.trim(), Math.max(0, stockOnHand)),
                          'Discontinued.',
                          true,
                        )
                      }
                    >
                      Discontinue product
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      data-testid="edit-product-remove"
                      disabled={busy || !reasonOk}
                      onClick={() =>
                        void run(() => removeProduct(productId, reason.trim()), 'Removed.', true)
                      }
                    >
                      Remove product
                    </Button>
                  )}
                </>
              )}
            </section>
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * Edit product's medicine class. Anyone who edits products can give a class to a medicine that has
 * none yet ("Not set yet", as after some move-ins). Once set, only an owner or a pharmacist
 * (`changeable`) can change it; everyone else sees it without a choice. The command bus enforces
 * the same rule.
 */
export function MedicineClassField({
  current,
  picked,
  changeable = false,
  disabled,
  onPick,
  onSave,
}: {
  current: RegulatoryClass;
  picked: RegulatoryClass;
  /** May this person change a class that is already set (owner or pharmacist)? */
  changeable?: boolean;
  disabled: boolean;
  onPick: (rc: RegulatoryClass) => void;
  onSave: (e: FormEvent) => void;
}) {
  const isSet = current !== 'Unclassified';
  if (isSet && !changeable) {
    const label = REG_CLASS_OPTIONS.find((rc) => rc.value === current)?.label ?? current;
    return (
      <div className="space-y-1" data-testid="edit-product-class">
        <p className="block text-xs font-medium text-fg-2">Medicine class</p>
        <p className="text-sm text-fg-1" data-testid="edit-product-class-value">
          {label}
        </p>
        <p className="text-xs text-fg-2" data-testid="edit-product-class-who">
          Only an owner or a pharmacist can change it.
        </p>
      </div>
    );
  }
  return (
    <form onSubmit={onSave} className="space-y-2" data-testid="edit-product-class">
      <label htmlFor="ep-class" className="block text-xs font-medium text-fg-2">
        Medicine class
      </label>
      <select
        id="ep-class"
        data-testid="edit-product-class-select"
        value={picked}
        disabled={disabled}
        onChange={(e) => onPick(e.target.value as RegulatoryClass)}
        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
      >
        {!isSet && (
          <option value="Unclassified" disabled>
            Not set yet
          </option>
        )}
        {REG_CLASS_OPTIONS.map((rc) => (
          <option key={rc.value} value={rc.value}>
            {rc.label}
          </option>
        ))}
      </select>
      {!isSet && (
        <p className="text-xs text-amber-800" data-testid="edit-product-class-missing">
          The pharmacist-on-duty and buyer licence checks skip this medicine until it has a class.
        </p>
      )}
      <Button
        type="submit"
        variant="primary"
        data-testid="edit-product-save-class"
        disabled={disabled || picked === 'Unclassified' || picked === current}
      >
        Save class
      </Button>
    </form>
  );
}

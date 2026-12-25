import { SpeakLine } from '../label-capture/SpeakLine.js';
import { useState, useEffect, useContext, useMemo } from 'react';
import type { DraftInvoiceLine, MatchableProduct } from '@dawa/ingest';
import { generateUlid, batchNosEqual, toKampalaIsoDate } from '@dawa/core';
import { LabelDialog } from '../label-capture/LabelCapture.js';
import { barcodeFromScan } from '../products/scan-code.js';
import { Button, Input, Modal } from '../ui/components.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Icon } from '../ui/Icon.js';
import { AuthContext } from '../auth/context.js';
import { readCount } from '../pos/voice-count.js';
import { productLabel, emptyLabelAmounts } from './line-edit.js';

type Unit = MatchableProduct['units'][number];
/** A barcode selects the product only. The operator always picks the actual
 * receiving unit, then confirms the two fields from the physical carton. */
export function ReceivePack({
  catalogue,
  lines,
  onAdd,
  disabled,
}: {
  catalogue: readonly MatchableProduct[];
  lines: readonly DraftInvoiceLine[];
  onAdd: (line: DraftInvoiceLine) => void;
  disabled: boolean;
}) {
  const spokenProducts = useMemo(
    () =>
      catalogue.map((p) => ({
        id: p.id,
        name: p.brandName,
        form: p.dosageForm ?? '',
        strength: p.strength ?? '',
        genericName: p.genericName,
        units: p.units,
        barcodes: p.barcodes,
      })),
    [catalogue],
  );
  const [open, setOpen] = useState(false);
  const [search, query] = useState('');
  const [choice, choose] = useState<{ product: MatchableProduct; unit: Unit } | null>(null);
  const auth = useContext(AuthContext);
  const locked = auth !== null && (auth.user === null || auth.locked);
  const close = () => {
    setOpen(false);
    choose(null);
    query('');
  };
  useEffect(() => {
    if (locked || disabled) close();
  }, [locked, disabled]);
  const text = search.trim().toLowerCase();
  const results =
    open && text
      ? catalogue
          .map((product) => {
            const name = productLabel(product).toLowerCase();
            const generic = product.genericName?.toLowerCase() ?? '';
            const rank = product.barcodes.includes(search.trim())
              ? 0
              : name.startsWith(text)
                ? 1
                : generic === text
                  ? 2
                  : name.includes(text)
                    ? 3
                    : generic.includes(text)
                      ? 4
                      : 5;
            return { product, rank };
          })
          .filter((r) => r.rank < 5)
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 12)
          .map((r) => r.product)
      : [];
  const active = choice && catalogue.includes(choice.product) ? choice : null;
  return (
    <>
      <Button
        data-testid="grn-read-pack"
        variant="primary"
        size="md"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon name="camera" size={17} />
        Receive by label
      </Button>
      <SpeakLine
        products={spokenProducts}
        engine={readCount}
        revision={lines}
        next="Next, this becomes a line on the delivery. Stock changes only when you receive the delivery."
        blockReason={(reading) => {
          if (reading.iso < toKampalaIsoDate(Date.now()))
            return 'Expired stock. Set it aside and check with the pharmacist.';
          return lines.some(
            (l) =>
              l.matchedProductId === reading.product.id &&
              (!l.batchNo || batchNosEqual(l.batchNo, reading.batch)),
          )
            ? 'Check the existing invoice row for this product before adding another delivery line.'
            : '';
        }}
        disabled={disabled || open}
        action="Add delivery line"
        onUse={(reading) => {
          const product = catalogue.find((p) => p.id === reading.product.id);
          const unit = product?.units.find((u) => u.level === reading.count.line.unit.level);
          if (!product || !unit) return;
          onAdd({
            rowId: generateUlid(),
            lineIndex: 0,
            description: productLabel(product),
            matchedProductId: product.id,
            matchedUnitLevel: unit.level,
            matchSource: 'manual',
            packText: String(unit.baseQty),
            packBaseQty: unit.baseQty,
            batchNo: reading.batch,
            expiryDate: reading.iso,
            labelProductId: product.id,
            ...emptyLabelAmounts(),
            invoicedQty: reading.count.line.count,
            receivedQty: reading.count.line.count,
            qtyIssue: null,
          });
        }}
      />
      {open &&
        !locked &&
        !disabled &&
        (active ? (
          <LabelDialog
            receiving
            product={
              productLabel(active.product) +
              ' · ' +
              active.unit.name +
              (active.unit.baseQty > 1 ? ' · ' + String(active.unit.baseQty) + ' base units' : '')
            }
            existing={{ batch: '', expiry: '' }}
            action="Add delivery line"
            close={close}
            onApply={(pair) => {
              const { product, unit } = active;
              onAdd({
                rowId: generateUlid(),
                lineIndex: 0,
                description: productLabel(product),
                matchedProductId: product.id,
                matchedUnitLevel: unit.level,
                matchSource: 'manual',
                packText: String(unit.baseQty),
                packBaseQty: unit.baseQty,
                batchNo: pair.batch,
                expiryDate: pair.iso,
                labelProductId: product.id,
                ...emptyLabelAmounts(),
              });
            }}
          />
        ) : (
          <Modal
            label="Receive by label"
            data-testid="receive-pack-picker"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                close();
              }
            }}
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-xl font-bold">Receive by label</h2>
              <Button variant="ghost" size="sm" onClick={close}>
                Close
              </Button>
            </div>
            <p className="mt-2 text-sm text-fg-2">
              Select the product and pack size. Then use the camera or your voice to read its batch
              and expiry offline.
            </p>
            <div className="mt-4 flex gap-2">
              <Input
                data-testid="receive-pack-search"
                aria-label="Find a delivery product"
                className="min-w-0 flex-1"
                autoFocus
                placeholder="Name or barcode"
                value={search}
                onChange={(e) => query(e.target.value)}
              />
              <CameraScanButton
                testId="receive-pack-barcode"
                label="Scan product barcode"
                shortLabel="Barcode"
                iconOnlyOnPhone
                onDetected={(raw) => query(barcodeFromScan(raw))}
              />
            </div>
            {text && results.length === 0 && (
              <p className="mt-3 text-sm text-fg-2">
                No match. Check the code or use New product on Receive.
              </p>
            )}
            <ul className="mt-3 divide-y divide-hairline">
              {results.map((product) => (
                <li key={product.id} className="space-y-2 py-3">
                  <strong>{productLabel(product)}</strong>
                  <div className="text-xs text-fg-2">
                    {[product.genericName, product.barcodes.join(' · ')]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {product.units.map((unit) => (
                      <Button
                        data-testid="receive-pack-unit"
                        variant="tonal"
                        size="sm"
                        key={unit.level}
                        onClick={() => choose({ product, unit })}
                      >
                        {unit.name}
                        {unit.baseQty > 1 && !unit.name.includes(String(unit.baseQty))
                          ? ' × ' + String(unit.baseQty)
                          : ''}
                      </Button>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
            {!text && (
              <p className="text-sm text-fg-2">
                For an existing invoice line, select Read label on that line.
              </p>
            )}
          </Modal>
        ))}
    </>
  );
}

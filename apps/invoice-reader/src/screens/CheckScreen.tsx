import type { CellFieldName } from '@dawa/ingest';
import { useState } from 'react';
import { parsePackBaseQty } from '../matching/pack-size.js';
import { searchClientProducts } from '../matching/product-list.js';
import type { ClientProduct, ReaderInvoice, ReaderInvoiceLine } from '../model/types.js';
import {
  canExportInvoice,
  computeActiveAmberFields,
  countUncheckedLines,
  hasLineArithmeticMismatch,
  invoiceTotalComparisonNote,
} from '../review/checks.js';

interface CheckScreenProps {
  invoice: ReaderInvoice;
  readNotice: string | null;
  products: readonly ClientProduct[];
  requirePackSize?: boolean;
  onChangeInvoice: (next: ReaderInvoice) => void;
  onLearnAlias: (supplierName: string, description: string, productCode: string) => void;
  onBack: () => void;
  onContinueToSave: () => void;
}

function parseIntOrNull(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function CheckScreen(props: CheckScreenProps) {
  const {
    invoice,
    readNotice,
    products,
    requirePackSize = false,
    onChangeInvoice,
    onLearnAlias,
    onBack,
    onContinueToSave,
  } = props;

  const [onlyAmber, setOnlyAmber] = useState(false);
  const [matchingLineId, setMatchingLineId] = useState<string | null>(null);
  const [productQuery, setProductQuery] = useState('');

  const checkOpts = { requirePackSize };
  const remaining = countUncheckedLines(invoice, checkOpts);
  const exportGate = canExportInvoice(invoice, checkOpts);
  const totalNote = invoiceTotalComparisonNote(invoice);

  function updateLine(
    lineId: string,
    patch: Partial<ReaderInvoiceLine>,
    checkedField?: CellFieldName,
  ) {
    const nextLines = invoice.lines.map((line) => {
      if (line.id !== lineId) return line;
      const nextChecked = new Set<CellFieldName>(line.checkedFields);
      if (checkedField) nextChecked.add(checkedField);
      const updated: ReaderInvoiceLine = {
        ...line,
        ...patch,
        checkedFields: [...nextChecked],
      };
      // If user changed qty or unitCost, keep arithmetic coherent unless lineTotal was edited directly
      if (
        (checkedField === 'invoicedQty' || checkedField === 'unitCostUgx') &&
        updated.qty !== null &&
        updated.unitCostUgx !== null &&
        patch.lineTotalUgx === undefined
      ) {
        updated.lineTotalUgx = Math.round(updated.qty) * Math.round(updated.unitCostUgx);
      }
      return updated;
    });
    onChangeInvoice({ ...invoice, lines: nextLines });
  }

  function markAllAmberCheckedOnLine(lineId: string) {
    const nextLines = invoice.lines.map((line) => {
      if (line.id !== lineId) return line;
      const amber = computeActiveAmberFields(line, checkOpts);
      const nextChecked = new Set<CellFieldName>([...line.checkedFields, ...amber]);
      return { ...line, checkedFields: [...nextChecked] };
    });
    onChangeInvoice({ ...invoice, lines: nextLines });
  }

  function addBlankLine() {
    const nextNo = invoice.lines.length + 1;
    const blank: ReaderInvoiceLine = {
      id: `line-manual-${Date.now().toString(36)}`,
      lineNo: nextNo,
      description: '',
      packText: null,
      packBaseQty: null,
      batchNo: null,
      expiryDate: null,
      qty: 1,
      unitCostUgx: 0,
      lineTotalUgx: 0,
      freeQty: null,
      discountUgx: null,
      taxUgx: null,
      productCode: null,
      matchedProductName: null,
      matchedPackBaseQty: null,
      isNonMedicine: false,
      uncertainFields: [],
      checkedFields: [],
      confirmed: false,
    };
    onChangeInvoice({ ...invoice, lines: [...invoice.lines, blank] });
  }

  function removeLine(lineId: string) {
    const nextLines = invoice.lines
      .filter((l) => l.id !== lineId)
      .map((l, idx) => ({ ...l, lineNo: idx + 1 }));
    onChangeInvoice({ ...invoice, lines: nextLines });
  }

  function pickProduct(line: ReaderInvoiceLine, product: ClientProduct) {
    updateLine(line.id, {
      productCode: product.productCode,
      matchedProductName: product.name,
      matchedPackBaseQty: product.packBaseQty,
    });
    if (invoice.supplierName.trim() && line.description.trim()) {
      onLearnAlias(invoice.supplierName, line.description, product.productCode);
    }
    setMatchingLineId(null);
    setProductQuery('');
  }

  const visibleLines = onlyAmber
    ? invoice.lines.filter((l) => computeActiveAmberFields(l, checkOpts).length > 0 || !l.confirmed)
    : invoice.lines;

  const cellClass = (isAmber: boolean) =>
    `w-full rounded border px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-teal-500 ${
      isAmber
        ? 'border-amber-500 bg-amber-50 text-amber-950 font-medium'
        : 'border-slate-300 bg-white'
    }`;

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="text-xs font-medium text-slate-600 hover:text-slate-900"
          >
            ← Back to Photos
          </button>
          <h1 className="mt-1 text-xl font-bold text-slate-900">Check every line</h1>
          <p className="text-sm text-slate-600">
            <span className="font-semibold text-slate-900">
              {remaining} {remaining === 1 ? 'line' : 'lines'} left to check
            </span>{' '}
            · Amber boxes need a look before you can save the file.
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={onContinueToSave}
            disabled={!exportGate.allowed}
            className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            Next: Save file
          </button>
          {!exportGate.allowed && exportGate.reason && (
            <span className="text-xs text-amber-800">{exportGate.reason}</span>
          )}
        </div>
      </div>

      {readNotice && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          {readNotice}
        </div>
      )}

      {totalNote && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-950">
          {totalNote}
        </div>
      )}

      {/* Invoice header */}
      <section className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-4 shadow-sm">
        <label className="space-y-1 text-xs">
          <span className="font-medium text-slate-700">Supplier</span>
          <input
            type="text"
            value={invoice.supplierName}
            onChange={(e) => onChangeInvoice({ ...invoice, supplierName: e.target.value })}
            placeholder="Supplier name"
            className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm"
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium text-slate-700">Invoice number</span>
          <input
            type="text"
            value={invoice.invoiceNo}
            onChange={(e) => onChangeInvoice({ ...invoice, invoiceNo: e.target.value })}
            placeholder="e.g. INV-2026-001"
            className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm"
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium text-slate-700">Invoice date</span>
          <input
            type="date"
            value={invoice.invoiceDate}
            onChange={(e) => onChangeInvoice({ ...invoice, invoiceDate: e.target.value })}
            className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm"
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium text-slate-700">Printed invoice total (UGX)</span>
          <input
            type="text"
            inputMode="numeric"
            value={invoice.invoiceTotalUgx ?? ''}
            onChange={(e) =>
              onChangeInvoice({ ...invoice, invoiceTotalUgx: parseIntOrNull(e.target.value) })
            }
            placeholder="Optional"
            className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm"
          />
        </label>
      </section>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
            <input
              type="checkbox"
              checked={onlyAmber}
              onChange={(e) => setOnlyAmber(e.target.checked)}
              className="rounded border-slate-300"
            />
            Show only lines left to check
          </label>
        </div>
        <button
          type="button"
          onClick={addBlankLine}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          + Add line
        </button>
      </div>

      {/* Lines table */}
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="p-2 w-10">#</th>
              <th className="p-2 min-w-[200px]">Description</th>
              <th className="p-2 min-w-[140px]">Your product code</th>
              <th className="p-2 w-24">Pack</th>
              <th className="p-2 w-28">Batch</th>
              <th className="p-2 w-28">Expiry</th>
              <th className="p-2 w-20">Qty</th>
              <th className="p-2 w-28">Unit cost</th>
              <th className="p-2 w-28">Line total</th>
              <th className="p-2 w-28 text-center">Checked</th>
              <th className="p-2 w-12" />
            </tr>
          </thead>
          <tbody>
            {visibleLines.map((line) => {
              const amber = new Set(computeActiveAmberFields(line, checkOpts));
              const hasAmber = amber.size > 0;
              const arithBad = hasLineArithmeticMismatch(line);
              const parsedPack = parsePackBaseQty(line.packText);
              return (
                <tr
                  key={line.id}
                  data-testid={`invoice-line-${line.lineNo}`}
                  className={`border-b border-slate-100 align-top ${
                    hasAmber ? 'bg-amber-50/40' : line.confirmed ? 'bg-emerald-50/30' : ''
                  }`}
                >
                  <td className="p-2 font-medium text-slate-500">{line.lineNo}</td>
                  <td className="p-2 space-y-1">
                    <input
                      aria-label={`Line ${line.lineNo} description`}
                      type="text"
                      value={line.description}
                      onChange={(e) =>
                        updateLine(line.id, { description: e.target.value }, 'description')
                      }
                      className={cellClass(amber.has('description'))}
                    />
                    <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                      <input
                        type="checkbox"
                        checked={line.isNonMedicine}
                        onChange={(e) => updateLine(line.id, { isNonMedicine: e.target.checked })}
                      />
                      Not a medicine (no batch/expiry)
                    </label>
                  </td>
                  <td className="p-2 space-y-1">
                    <div className="flex gap-1">
                      <input
                        aria-label={`Line ${line.lineNo} product code`}
                        type="text"
                        value={line.productCode ?? ''}
                        onChange={(e) =>
                          updateLine(line.id, {
                            productCode: e.target.value.trim() || null,
                            matchedProductName: null,
                          })
                        }
                        placeholder="Code"
                        className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                      />
                      {products.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setMatchingLineId(matchingLineId === line.id ? null : line.id);
                            setProductQuery(line.description.split(/\s+/)[0] ?? '');
                          }}
                          className="rounded border border-slate-300 px-2 py-1 text-[11px] font-medium text-teal-700 hover:bg-teal-50"
                        >
                          Pick
                        </button>
                      )}
                    </div>
                    {line.matchedProductName && (
                      <div className="text-[11px] text-emerald-800 truncate max-w-[160px]">
                        {line.matchedProductName}
                      </div>
                    )}
                    {matchingLineId === line.id && (
                      <div className="mt-1 rounded-lg border border-teal-300 bg-white p-2 shadow-md space-y-1.5">
                        <input
                          type="text"
                          value={productQuery}
                          onChange={(e) => setProductQuery(e.target.value)}
                          placeholder="Search your product list..."
                          className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                          autoFocus
                        />
                        <ul className="max-h-36 overflow-y-auto divide-y divide-slate-100">
                          {searchClientProducts(products, productQuery).map((p) => (
                            <li key={p.productCode}>
                              <button
                                type="button"
                                onClick={() => pickProduct(line, p)}
                                className="w-full text-left px-1.5 py-1 hover:bg-teal-50 rounded"
                              >
                                <span className="font-mono text-[11px] font-semibold text-teal-800">
                                  {p.productCode}
                                </span>{' '}
                                <span className="text-slate-800">{p.name}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </td>
                  <td className="p-2 space-y-1">
                    <input
                      aria-label={`Line ${line.lineNo} pack`}
                      type="text"
                      value={line.packText ?? ''}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsed = parsePackBaseQty(raw);
                        updateLine(
                          line.id,
                          {
                            packText: raw || null,
                            packBaseQty: parsed.value,
                            packFromName: false,
                            matchedPackBaseQty:
                              parsed.value !== null ? null : line.matchedPackBaseQty,
                          },
                          'pack',
                        );
                      }}
                      placeholder="e.g. 10x10"
                      className={cellClass(amber.has('pack'))}
                    />
                    {line.packFromName && !parsedPack.invalid && (
                      <div
                        data-testid={`pack-from-name-${line.lineNo}`}
                        className="text-[11px] text-slate-500"
                      >
                        Read from the name. Change it if wrong.
                      </div>
                    )}
                    {parsedPack.invalid && (
                      <div className="text-[11px] text-amber-800">
                        Use e.g. 10x10, 1x100, or 100s
                      </div>
                    )}
                    {!parsedPack.invalid &&
                      requirePackSize &&
                      line.packBaseQty === null &&
                      line.matchedPackBaseQty === null && (
                        <div className="text-[11px] text-amber-800">Pack size needed</div>
                      )}
                  </td>
                  <td className="p-2">
                    <input
                      aria-label={`Line ${line.lineNo} batch`}
                      type="text"
                      value={line.batchNo ?? ''}
                      onChange={(e) =>
                        updateLine(line.id, { batchNo: e.target.value || null }, 'batchNo')
                      }
                      placeholder="Batch"
                      className={cellClass(amber.has('batchNo'))}
                    />
                  </td>
                  <td className="p-2">
                    <input
                      aria-label={`Line ${line.lineNo} expiry`}
                      type="text"
                      value={line.expiryDate ?? ''}
                      onChange={(e) =>
                        updateLine(line.id, { expiryDate: e.target.value || null }, 'expiryDate')
                      }
                      placeholder="YYYY-MM"
                      className={cellClass(amber.has('expiryDate'))}
                    />
                  </td>
                  <td className="p-2">
                    <input
                      aria-label={`Line ${line.lineNo} qty`}
                      type="text"
                      inputMode="numeric"
                      value={line.qty ?? ''}
                      onChange={(e) =>
                        updateLine(line.id, { qty: parseIntOrNull(e.target.value) }, 'invoicedQty')
                      }
                      className={cellClass(amber.has('invoicedQty'))}
                    />
                  </td>
                  <td className="p-2">
                    <input
                      aria-label={`Line ${line.lineNo} unit cost`}
                      type="text"
                      inputMode="numeric"
                      value={line.unitCostUgx ?? ''}
                      onChange={(e) =>
                        updateLine(
                          line.id,
                          { unitCostUgx: parseIntOrNull(e.target.value) },
                          'unitCostUgx',
                        )
                      }
                      className={cellClass(amber.has('unitCostUgx'))}
                    />
                  </td>
                  <td className="p-2 space-y-1">
                    <input
                      aria-label={`Line ${line.lineNo} line total`}
                      type="text"
                      inputMode="numeric"
                      value={line.lineTotalUgx ?? ''}
                      onChange={(e) =>
                        updateLine(
                          line.id,
                          { lineTotalUgx: parseIntOrNull(e.target.value) },
                          'lineTotalUgx',
                        )
                      }
                      className={cellClass(amber.has('lineTotalUgx'))}
                    />
                    {arithBad && (
                      <div className="text-[11px] text-amber-800">Qty × cost ≠ total</div>
                    )}
                  </td>
                  <td className="p-2 text-center space-y-1">
                    {hasAmber ? (
                      <button
                        type="button"
                        onClick={() => markAllAmberCheckedOnLine(line.id)}
                        className="rounded border border-amber-500 bg-amber-100 px-2 py-1 text-[11px] font-semibold text-amber-950 hover:bg-amber-200"
                      >
                        Looks right
                      </button>
                    ) : (
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          aria-label={`Confirm line ${line.lineNo}`}
                          type="checkbox"
                          checked={line.confirmed}
                          onChange={(e) => updateLine(line.id, { confirmed: e.target.checked })}
                          className="h-4 w-4 rounded border-slate-300 text-teal-700"
                        />
                        <span className="text-[11px] text-slate-700">OK</span>
                      </label>
                    )}
                  </td>
                  <td className="p-2 text-center">
                    <button
                      type="button"
                      onClick={() => removeLine(line.id)}
                      title="Remove line"
                      className="text-slate-400 hover:text-red-600"
                    >
                      ×
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

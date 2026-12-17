import type { ReadingMode } from '@dawa/core';
import { useState, type ChangeEvent } from 'react';
import { INVOICE_READER_CONFIG } from '../config.js';
import type {
  ClientProduct,
  ExportHistoryEntry,
  ExportProfile,
  ProductListColumnMapping,
} from '../model/types.js';
import type { InvalidPackSizeEntry, ParsedTablePreview } from '../matching/product-list.js';
import { parseProductListFileInWorker } from '../reading/read-invoice.js';
import type { StoredLicence } from '../storage/idb.js';

interface StartScreenProps {
  licence: StoredLicence | null;
  products: readonly ClientProduct[];
  profiles: readonly ExportProfile[];
  activeProfileId: string;
  exportHistory: readonly ExportHistoryEntry[];
  readingMode: ReadingMode;
  columnMappings: Record<string, ProductListColumnMapping>;
  onStartRead: () => void;
  onActivateLicence: (rawJson: string) => Promise<{ ok: boolean; error?: string }>;
  onImportProducts: (
    preview: ParsedTablePreview,
    mapping: ProductListColumnMapping,
  ) => Promise<{
    count: number;
    droppedAliases: number;
    invalidPackSizes: InvalidPackSizeEntry[];
  }>;
  onSelectProfile: (profileId: string) => void;
  onOpenCustomMapper: () => void;
  onChangeReadingMode: (mode: ReadingMode) => void;
  onClearAllData: () => Promise<void>;
  /** The free reader inside DawaTill before activation: no licence and no cloud reading here. */
  deviceOnly?: boolean;
  /** Shows a "Back" button that leaves the reader. */
  onClose?: () => void;
}

export function StartScreen(props: StartScreenProps) {
  const {
    licence,
    products,
    profiles,
    activeProfileId,
    exportHistory,
    readingMode,
    columnMappings,
    onStartRead,
    onActivateLicence,
    onImportProducts,
    onSelectProfile,
    onOpenCustomMapper,
    onChangeReadingMode,
    onClearAllData,
    deviceOnly = false,
    onClose,
  } = props;

  const [showLicenceBox, setShowLicenceBox] = useState(false);
  const [licenceText, setLicenceText] = useState('');
  const [licenceError, setLicenceError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<ParsedTablePreview | null>(null);
  const [pendingMapping, setPendingMapping] = useState<ProductListColumnMapping | null>(null);
  const [productMsg, setProductMsg] = useState<string | null>(null);
  const [productErr, setProductErr] = useState<string | null>(null);
  const [invalidPacks, setInvalidPacks] = useState<InvalidPackSizeEntry[]>([]);
  const [skippedProductList, setSkippedProductList] = useState(false);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? profiles[0];

  async function handleLicenceFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setLicenceText(text);
    setLicenceError(null);
  }

  async function handleActivate() {
    setLicenceError(null);
    const res = await onActivateLicence(licenceText);
    if (!res.ok) {
      setLicenceError(res.error ?? 'Could not activate this licence.');
    } else {
      setShowLicenceBox(false);
      setLicenceText('');
    }
  }

  async function handleProductFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setProductErr(null);
    setProductMsg(null);
    setInvalidPacks([]);
    try {
      const preview = await parseProductListFileInWorker(file);
      const remembered = columnMappings[preview.headerFingerprint];
      setPendingPreview(preview);
      setPendingMapping(remembered ?? preview.suggestedMapping);
    } catch (err) {
      setProductErr(err instanceof Error ? err.message : 'Could not read that file.');
    }
  }

  async function confirmProductImport() {
    if (!pendingPreview || !pendingMapping) return;
    const result = await onImportProducts(pendingPreview, pendingMapping);
    setPendingPreview(null);
    setPendingMapping(null);
    setInvalidPacks(result.invalidPackSizes);
    const droppedNote =
      result.droppedAliases > 0
        ? ` (${result.droppedAliases} old saved match${result.droppedAliases === 1 ? '' : 'es'} removed because those codes are no longer in your list.)`
        : '';
    setProductMsg(`Loaded ${result.count} products.${droppedNote}`);
  }

  const setupComplete =
    (deviceOnly || Boolean(licence)) && (products.length > 0 || skippedProductList);
  // The licence card is not shown in the free reader, so the other steps move up one.
  const step = (n: number) => (deviceOnly ? n - 1 : n);

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{INVOICE_READER_CONFIG.appName}</h1>
          <p className="text-sm text-slate-600">
            {deviceOnly
              ? 'Free. Reads invoice photos on this computer only, and keeps nothing in your pharmacy records.'
              : licence
                ? licence.tradingName
                : 'Read supplier invoice photos and save a clean file for your pharmacy system.'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {onClose && (
            <button
              type="button"
              data-testid="reader-close"
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Back
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowSettings((s) => !s)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Settings
          </button>
          <button
            type="button"
            onClick={onStartRead}
            className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800"
          >
            Read an invoice
          </button>
        </div>
      </header>

      {showSettings && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Settings</h2>
          {!deviceOnly && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-slate-800">How invoices are read</div>
                <p className="text-xs text-slate-500">
                  Auto uses cloud reading when online and falls back to this computer when offline.
                </p>
              </div>
              <select
                aria-label="How invoices are read"
                value={readingMode}
                onChange={(e) => onChangeReadingMode(e.target.value as ReadingMode)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              >
                <option value="cloud">
                  Cloud reading (falls back to this computer when offline)
                </option>
                <option value="offline">Always on this computer (offline)</option>
              </select>
            </div>
          )}
          <div className="border-t border-slate-100 pt-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium text-slate-800">Shared computer privacy</div>
              <p className="text-xs text-slate-500">
                {deviceOnly
                  ? 'Removes your product list, saved matches, export formats, and recent history from this computer.'
                  : 'Removes your licence, product list, saved matches, export formats, and recent history from this browser.'}
              </p>
            </div>
            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="rounded-lg border border-red-300 px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50"
              >
                Clear this computer&apos;s data
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    await onClearAllData();
                    setConfirmClear(false);
                    setShowSettings(false);
                  }}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-700"
                >
                  Yes, clear everything
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Setup checklist */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900">
            {setupComplete ? 'Your setup' : 'First-time setup'}
          </h2>
          {!setupComplete && (
            <span className="text-xs text-slate-500">
              You can read an invoice right away or finish setup below.
            </span>
          )}
        </div>

        <div className={`grid gap-4 ${deviceOnly ? 'md:grid-cols-2' : 'md:grid-cols-3'}`}>
          {/* 1. Licence (not in the free reader) */}
          {!deviceOnly && (
            <div className="rounded-lg border border-slate-200 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-900">1. Licence</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                    licence ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {licence ? 'Active' : 'Not set'}
                </span>
              </div>
              <p className="text-xs text-slate-600">
                {licence
                  ? `${licence.tradingName} (${licence.licenceId})`
                  : 'Needed for fast cloud reading. Reading on this computer works without a licence.'}
              </p>
              <button
                type="button"
                onClick={() => setShowLicenceBox((v) => !v)}
                className="text-xs font-medium text-teal-700 hover:underline"
              >
                {licence ? 'Replace licence' : 'Add licence'}
              </button>
            </div>
          )}

          {/* 2. Product list */}
          <div className="rounded-lg border border-slate-200 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900">
                {step(2)}. Your product list
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  products.length > 0
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-slate-100 text-slate-700'
                }`}
              >
                {products.length > 0 ? `${products.length} items` : 'Optional'}
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Upload a CSV or Excel (.xlsx) list from your system so invoice lines match your
              product codes.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <label className="cursor-pointer text-xs font-medium text-teal-700 hover:underline">
                {products.length > 0 ? 'Replace product list' : 'Upload CSV or Excel'}
                <input
                  type="file"
                  accept=".csv,.tsv,.txt,.xlsx"
                  onChange={handleProductFile}
                  className="sr-only"
                />
              </label>
              {products.length === 0 && !skippedProductList && (
                <button
                  type="button"
                  onClick={() => setSkippedProductList(true)}
                  className="text-xs text-slate-500 hover:underline"
                >
                  Skip for now
                </button>
              )}
            </div>
          </div>

          {/* 3. Export format */}
          <div className="rounded-lg border border-slate-200 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900">{step(3)}. File layout</span>
              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
                {activeProfile?.name ?? 'DawaTill standard'}
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Choose the columns and date format your pharmacy system expects.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Active export format"
                value={activeProfileId}
                onChange={(e) => onSelectProfile(e.target.value)}
                className="rounded border border-slate-300 px-2 py-1 text-xs"
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.format.toUpperCase()})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={onOpenCustomMapper}
                className="text-xs font-medium text-teal-700 hover:underline"
              >
                Custom layout
              </button>
            </div>
          </div>
        </div>

        {!deviceOnly && showLicenceBox && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-slate-900">
                Paste or choose your licence file
              </span>
              <label className="cursor-pointer text-xs font-medium text-teal-700 hover:underline">
                Choose .json file
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={handleLicenceFile}
                  className="sr-only"
                />
              </label>
            </div>
            <textarea
              rows={4}
              value={licenceText}
              onChange={(e) => setLicenceText(e.target.value)}
              placeholder='{"v":1,"id":"...","sig":"..."}'
              className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs"
            />
            {licenceError && <p className="text-xs font-medium text-red-700">{licenceError}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleActivate}
                className="rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
              >
                Activate licence
              </button>
              <button
                type="button"
                onClick={() => setShowLicenceBox(false)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {productMsg && (
          <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-900">
            {productMsg}
          </div>
        )}
        {invalidPacks.length > 0 && (
          <div
            role="alert"
            className="rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-950 space-y-1"
          >
            <p className="font-semibold">
              {invalidPacks.length} product{invalidPacks.length === 1 ? '' : 's'} had a pack size we
              could not read (left blank — please check them if you export base-unit columns):
            </p>
            <ul className="list-disc pl-4 space-y-0.5">
              {invalidPacks.slice(0, 5).map((entry) => (
                <li key={`${entry.rowNumber}-${entry.productCode}`}>
                  Row {entry.rowNumber} ({entry.productCode} — {entry.name}): &ldquo;
                  {entry.rawValue}
                  &rdquo;
                </li>
              ))}
              {invalidPacks.length > 5 && <li>…and {invalidPacks.length - 5} more</li>}
            </ul>
          </div>
        )}
        {productErr && (
          <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-800">
            {productErr}
          </div>
        )}

        {pendingPreview && pendingMapping && (
          <div className="rounded-lg border border-teal-200 bg-teal-50/40 p-4 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Match your product list columns ({pendingPreview.rows.length} rows found)
            </h3>
            <div className="grid gap-3 sm:grid-cols-3 text-xs">
              <label className="space-y-1">
                <span className="font-medium text-slate-700">Product code *</span>
                <select
                  value={pendingMapping.productCodeCol}
                  onChange={(e) =>
                    setPendingMapping({ ...pendingMapping, productCodeCol: Number(e.target.value) })
                  }
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1"
                >
                  {pendingPreview.headers.map((h, i) => (
                    <option key={i} value={i}>
                      {h || `Column ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="font-medium text-slate-700">Product name *</span>
                <select
                  value={pendingMapping.nameCol}
                  onChange={(e) =>
                    setPendingMapping({ ...pendingMapping, nameCol: Number(e.target.value) })
                  }
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1"
                >
                  {pendingPreview.headers.map((h, i) => (
                    <option key={i} value={i}>
                      {h || `Column ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="font-medium text-slate-700">Units per pack (optional)</span>
                <select
                  value={pendingMapping.packBaseQtyCol ?? ''}
                  onChange={(e) =>
                    setPendingMapping({
                      ...pendingMapping,
                      packBaseQtyCol: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1"
                >
                  <option value="">Not in file</option>
                  {pendingPreview.headers.map((h, i) => (
                    <option key={i} value={i}>
                      {h || `Column ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={confirmProductImport}
                className="rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
              >
                Use this product list
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingPreview(null);
                  setPendingMapping(null);
                }}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Recent exports */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3 shadow-sm">
        <h2 className="text-base font-semibold text-slate-900">Recent saved files</h2>
        {exportHistory.length === 0 ? (
          <p className="text-sm text-slate-500">
            No invoices saved yet. Press &ldquo;Read an invoice&rdquo; to start.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs text-slate-500">
                  <th className="py-2 pr-4">Supplier</th>
                  <th className="py-2 pr-4">Invoice No</th>
                  <th className="py-2 pr-4">Date</th>
                  <th className="py-2 pr-4">Lines</th>
                  <th className="py-2 pr-4">File</th>
                </tr>
              </thead>
              <tbody>
                {exportHistory.slice(0, 10).map((entry) => (
                  <tr key={entry.id} className="border-b border-slate-100">
                    <td className="py-2 pr-4 font-medium text-slate-900">
                      {entry.supplierName || '—'}
                    </td>
                    <td className="py-2 pr-4">{entry.invoiceNo || '—'}</td>
                    <td className="py-2 pr-4">{entry.invoiceDate}</td>
                    <td className="py-2 pr-4">{entry.lineCount}</td>
                    <td className="py-2 pr-4 font-mono text-xs text-slate-600">{entry.filename}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

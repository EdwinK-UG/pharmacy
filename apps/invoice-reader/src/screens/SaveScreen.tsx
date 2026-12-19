import { useState, type ChangeEvent } from 'react';
import {
  ALL_COLUMN_SOURCES,
  buildSafeFilename,
  COLUMN_SOURCE_LABELS,
  createCustomProfile,
  inferProfileFromHeaders,
} from '../export/profiles.js';
import {
  buildCsvBytes,
  buildPreviewRows,
  buildXlsxBytes,
  ExportBlockedError,
  findMissingPackSizeLines,
  findWindows1252Issues,
} from '../export/writer.js';
import type {
  ColumnSource,
  DateFormatPattern,
  ExportHistoryEntry,
  ExportProfile,
  ReaderInvoice,
  SaveExportFile,
} from '../model/types.js';
import { parseProductListFileInWorker } from '../reading/read-invoice.js';
import { formatKampalaDate } from '../review/checks.js';

interface SaveScreenProps {
  invoice: ReaderInvoice;
  profiles: readonly ExportProfile[];
  activeProfileId: string;
  duplicateExport: ExportHistoryEntry | null;
  openMapperInitially?: boolean;
  onSelectProfile: (profileId: string) => void;
  onSaveCustomProfile: (profile: ExportProfile) => void;
  onExportRecorded: (filename: string, profileName: string) => Promise<void>;
  onBackToCheck: () => void;
  onStartNewInvoice: () => void;
  /** Saves the file another way than a browser download (DawaTill's desktop app). */
  saveExportFile?: SaveExportFile;
}

const DATE_FORMATS: readonly DateFormatPattern[] = [
  'YYYY-MM-DD',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'DD-MM-YYYY',
  'DD-MMM-YY',
  'MM/YYYY',
  'YYYY-MM',
];

function triggerBrowserDownload(bytes: Uint8Array, filename: string, mime: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SaveScreen(props: SaveScreenProps) {
  const {
    invoice,
    profiles,
    activeProfileId,
    duplicateExport,
    openMapperInitially = false,
    onSelectProfile,
    onSaveCustomProfile,
    onExportRecorded,
    onBackToCheck,
    onStartNewInvoice,
    saveExportFile,
  } = props;

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? profiles[0];
  const [editingProfile, setEditingProfile] = useState<ExportProfile | null>(
    openMapperInitially ? createCustomProfile('My system') : null,
  );
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [savedFilename, setSavedFilename] = useState<string | null>(null);
  const [savedWhere, setSavedWhere] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [sampleError, setSampleError] = useState<string | null>(null);

  if (!activeProfile) return null;

  const filename = buildSafeFilename(
    invoice.supplierName,
    invoice.invoiceNo,
    invoice.invoiceDate,
    activeProfile.format,
  );

  const previewProfile = editingProfile ?? activeProfile;
  const preview = buildPreviewRows(invoice, previewProfile, 3);
  const missingPackLines = findMissingPackSizeLines(invoice, activeProfile);
  const win1252Issues = findWindows1252Issues(invoice, previewProfile);
  const needsDuplicateAck = Boolean(duplicateExport) && !confirmDuplicate;
  const saveBlocked = needsDuplicateAck || missingPackLines.length > 0;

  async function handleDownload() {
    if (!activeProfile) return;
    setExportError(null);
    try {
      let bytes: Uint8Array;
      let mime: string;
      if (activeProfile.format === 'xlsx') {
        bytes = await buildXlsxBytes(invoice, activeProfile);
        mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      } else {
        bytes = buildCsvBytes(invoice, activeProfile);
        mime = 'text/csv;charset=utf-8';
      }
      let where: string | null = null;
      if (saveExportFile) {
        const saved = await saveExportFile(bytes, filename, mime);
        where = saved.savedTo ? `Saved to ${saved.savedTo}.` : (saved.note ?? null);
      } else {
        triggerBrowserDownload(bytes, filename, mime);
      }
      await onExportRecorded(filename, activeProfile.name);
      setSavedFilename(filename);
      setSavedWhere(where);
    } catch (err) {
      setExportError(
        err instanceof ExportBlockedError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not create the export file.',
      );
    }
  }

  async function handleSampleFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSampleError(null);
    try {
      const parsed = await parseProductListFileInWorker(file);
      const format = file.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'csv';
      setEditingProfile(
        inferProfileFromHeaders(parsed.headers, editingProfile?.name || 'My system', format),
      );
    } catch (err) {
      setSampleError(err instanceof Error ? err.message : 'Could not read sample file.');
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <button
            type="button"
            onClick={onBackToCheck}
            className="text-xs font-medium text-slate-600 hover:text-slate-900"
          >
            ← Back to Check
          </button>
          <h1 className="mt-1 text-xl font-bold text-slate-900">Save file for your system</h1>
          <p className="text-sm text-slate-600">
            {invoice.supplierName || 'Supplier'} · Invoice {invoice.invoiceNo || '—'} ·{' '}
            {invoice.lines.length} {invoice.lines.length === 1 ? 'line' : 'lines'}
          </p>
        </div>
        <button
          type="button"
          onClick={onStartNewInvoice}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Read another invoice
        </button>
      </div>

      {/* Duplicate warning (date in Africa/Kampala) */}
      {duplicateExport && (
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2 text-sm text-amber-950"
        >
          <p className="font-semibold">
            You exported this invoice on {formatKampalaDate(duplicateExport.exportedAt)}. Export
            again?
          </p>
          <p className="text-xs text-amber-900">
            Previous file: <span className="font-mono">{duplicateExport.filename}</span>
          </p>
          <label className="inline-flex items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={confirmDuplicate}
              onChange={(e) => setConfirmDuplicate(e.target.checked)}
            />
            Yes, export this invoice again
          </label>
        </div>
      )}

      {/* Missing pack size warning for base-unit columns */}
      {missingPackLines.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-amber-400 bg-amber-50 p-4 space-y-2 text-sm text-amber-950"
        >
          <p className="font-semibold">
            Pack size needed before saving with &ldquo;{activeProfile.name}&rdquo;
          </p>
          <p className="text-xs text-amber-900">
            This layout exports smallest-unit quantity or cost. Go back to Check and enter a pack
            size (for example 10x10, 1x100, or 100s) on:
          </p>
          <ul className="list-disc pl-5 text-xs text-amber-950 space-y-0.5">
            {missingPackLines.map((l) => (
              <li key={l.id}>
                Line {l.lineNo}: {l.description || 'Unnamed item'}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Windows-1252 unconvertible character warning */}
      {win1252Issues.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2 text-sm text-amber-950"
        >
          <p className="font-semibold">
            Some characters cannot be saved in Windows-1252 and will become &ldquo;?&rdquo;
          </p>
          <p className="text-xs text-amber-900">
            Switch the layout encoding to UTF-8 if your system accepts it, or edit the lines below:
          </p>
          <ul className="list-disc pl-5 text-xs text-amber-950 space-y-0.5">
            {win1252Issues.map((issue, idx) => (
              <li key={idx}>
                {issue.lineNo === 0 ? 'Invoice header' : `Line ${issue.lineNo}`} ({issue.column}):{' '}
                <span className="font-mono">{issue.chars.join(' ')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Primary save card */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-sm">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <label className="block text-xs font-medium text-slate-600">File layout</label>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Export layout"
                value={activeProfile.id}
                onChange={(e) => onSelectProfile(e.target.value)}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.format.toUpperCase()})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  setEditingProfile(
                    activeProfile.builtIn
                      ? createCustomProfile('My system')
                      : {
                          ...activeProfile,
                          columns: activeProfile.columns.map((c) => ({ ...c })),
                        },
                  )
                }
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-teal-700 hover:bg-teal-50"
              >
                {activeProfile.builtIn ? 'Create custom layout' : 'Edit layout'}
              </button>
            </div>
          </div>

          <div className="flex flex-col items-end gap-1">
            <button
              type="button"
              onClick={handleDownload}
              disabled={saveBlocked}
              className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              Save file for {activeProfile.name}
            </button>
            <span className="font-mono text-xs text-slate-500">{filename}</span>
          </div>
        </div>

        {exportError && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            {exportError}
          </div>
        )}

        {savedFilename && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-950">
            <span className="font-semibold">Saved.</span> Now import{' '}
            <span className="font-mono font-semibold">{savedFilename}</span> in your system.
            {savedWhere && (
              <p data-testid="reader-saved-where" className="mt-1 text-xs">
                {savedWhere}
              </p>
            )}
          </div>
        )}
      </section>

      {/* Custom column mapper */}
      {editingProfile && (
        <section className="rounded-xl border border-teal-200 bg-white p-5 space-y-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Custom file layout</h2>
              <p className="text-xs text-slate-600">
                Match the exact columns and date format your pharmacy system expects.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="cursor-pointer rounded-lg border border-teal-700 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100">
                Start from a sample file
                <input
                  type="file"
                  accept=".csv,.tsv,.txt,.xlsx"
                  onChange={handleSampleFile}
                  className="sr-only"
                />
              </label>
              <button
                type="button"
                onClick={() => setEditingProfile(createCustomProfile(editingProfile.name))}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-700"
              >
                Start from scratch
              </button>
            </div>
          </div>

          {sampleError && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{sampleError}</div>
          )}

          <div className="grid gap-3 sm:grid-cols-3 text-xs">
            <label className="space-y-1">
              <span className="font-medium text-slate-700">Layout name</span>
              <input
                type="text"
                value={editingProfile.name}
                onChange={(e) => setEditingProfile({ ...editingProfile, name: e.target.value })}
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-slate-700">File type</span>
              <select
                value={editingProfile.format}
                onChange={(e) =>
                  setEditingProfile({
                    ...editingProfile,
                    format: e.target.value as 'csv' | 'xlsx',
                  })
                }
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              >
                <option value="csv">CSV (.csv)</option>
                <option value="xlsx">Excel (.xlsx)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-medium text-slate-700">Unmatched lines</span>
              <select
                value={editingProfile.unmatchedLines}
                onChange={(e) =>
                  setEditingProfile({
                    ...editingProfile,
                    unmatchedLines: e.target.value as ExportProfile['unmatchedLines'],
                  })
                }
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              >
                <option value="blank-code">Include with blank code</option>
                <option value="block">Block save until matched</option>
                <option value="omit">Leave unmatched lines out</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="font-medium text-slate-700">Invoice date format</span>
              <select
                value={editingProfile.dateFormat}
                onChange={(e) =>
                  setEditingProfile({
                    ...editingProfile,
                    dateFormat: e.target.value as DateFormatPattern,
                  })
                }
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              >
                {DATE_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {fmt}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-medium text-slate-700">Expiry date format</span>
              <select
                value={editingProfile.expiryFormat}
                onChange={(e) =>
                  setEditingProfile({
                    ...editingProfile,
                    expiryFormat: e.target.value as DateFormatPattern,
                  })
                }
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              >
                {DATE_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {fmt}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-medium text-slate-700">Month-only expiry day</span>
              <select
                value={editingProfile.monthOnlyExpiryDay}
                onChange={(e) =>
                  setEditingProfile({
                    ...editingProfile,
                    monthOnlyExpiryDay: e.target.value as 'first' | 'last',
                  })
                }
                className="w-full rounded border border-slate-300 px-2 py-1.5"
              >
                <option value="last">Last day of month</option>
                <option value="first">First day of month</option>
              </select>
            </label>

            {editingProfile.format === 'csv' && (
              <>
                <label className="space-y-1">
                  <span className="font-medium text-slate-700">Separator</span>
                  <select
                    value={editingProfile.delimiter}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        delimiter: e.target.value as ',' | ';' | '\t',
                      })
                    }
                    className="w-full rounded border border-slate-300 px-2 py-1.5"
                  >
                    <option value=",">Comma (,)</option>
                    <option value=";">Semicolon (;)</option>
                    <option value={'\t'}>Tab</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="font-medium text-slate-700">Text encoding</span>
                  <select
                    value={editingProfile.encoding}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        encoding: e.target.value as ExportProfile['encoding'],
                      })
                    }
                    className="w-full rounded border border-slate-300 px-2 py-1.5"
                  >
                    <option value="utf-8-bom">UTF-8 with BOM (Excel default)</option>
                    <option value="utf-8">UTF-8</option>
                    <option value="windows-1252">Windows-1252 (older Windows apps)</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="font-medium text-slate-700">Line endings</span>
                  <select
                    value={editingProfile.lineEnding}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        lineEnding: e.target.value as 'crlf' | 'lf',
                      })
                    }
                    className="w-full rounded border border-slate-300 px-2 py-1.5"
                  >
                    <option value="crlf">Windows (CRLF)</option>
                    <option value="lf">Unix (LF)</option>
                  </select>
                </label>
              </>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-800">Columns</span>
              <button
                type="button"
                onClick={() =>
                  setEditingProfile({
                    ...editingProfile,
                    columns: [
                      ...editingProfile.columns,
                      { header: 'New Column', source: 'constant', constant: '' },
                    ],
                  })
                }
                className="text-xs font-medium text-teal-700 hover:underline"
              >
                + Add column
              </button>
            </div>
            <div className="space-y-1.5">
              {editingProfile.columns.map((col, idx) => (
                <div key={idx} className="flex flex-wrap items-center gap-2 text-xs">
                  <input
                    type="text"
                    value={col.header}
                    onChange={(e) => {
                      const next = editingProfile.columns.map((c, i) =>
                        i === idx ? { ...c, header: e.target.value } : c,
                      );
                      setEditingProfile({ ...editingProfile, columns: next });
                    }}
                    placeholder="Column heading"
                    className="w-40 rounded border border-slate-300 px-2 py-1"
                  />
                  <select
                    value={col.source}
                    onChange={(e) => {
                      const next = editingProfile.columns.map((c, i) =>
                        i === idx ? { ...c, source: e.target.value as ColumnSource } : c,
                      );
                      setEditingProfile({ ...editingProfile, columns: next });
                    }}
                    className="rounded border border-slate-300 px-2 py-1"
                  >
                    {ALL_COLUMN_SOURCES.map((src) => (
                      <option key={src} value={src}>
                        {COLUMN_SOURCE_LABELS[src]}
                      </option>
                    ))}
                  </select>
                  {col.source === 'constant' && (
                    <input
                      type="text"
                      value={col.constant ?? ''}
                      onChange={(e) => {
                        const next = editingProfile.columns.map((c, i) =>
                          i === idx ? { ...c, constant: e.target.value } : c,
                        );
                        setEditingProfile({ ...editingProfile, columns: next });
                      }}
                      placeholder="Fixed value"
                      className="w-32 rounded border border-slate-300 px-2 py-1"
                    />
                  )}
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => {
                      const next = [...editingProfile.columns];
                      const prev = next[idx - 1];
                      const cur = next[idx];
                      if (prev && cur) {
                        next[idx - 1] = cur;
                        next[idx] = prev;
                        setEditingProfile({ ...editingProfile, columns: next });
                      }
                    }}
                    className="rounded border border-slate-300 px-1.5 py-0.5 disabled:opacity-40"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    disabled={idx === editingProfile.columns.length - 1}
                    onClick={() => {
                      const next = [...editingProfile.columns];
                      const cur = next[idx];
                      const after = next[idx + 1];
                      if (cur && after) {
                        next[idx] = after;
                        next[idx + 1] = cur;
                        setEditingProfile({ ...editingProfile, columns: next });
                      }
                    }}
                    className="rounded border border-slate-300 px-1.5 py-0.5 disabled:opacity-40"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditingProfile({
                        ...editingProfile,
                        columns: editingProfile.columns.filter((_, i) => i !== idx),
                      })
                    }
                    className="text-red-600 hover:underline"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                onSaveCustomProfile(editingProfile);
                setEditingProfile(null);
              }}
              className="rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
            >
              Save layout
            </button>
            <button
              type="button"
              onClick={() => setEditingProfile(null)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700"
            >
              Cancel
            </button>
          </div>
        </section>
      )}

      {/* 3-row exact preview */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">
          Preview of the first {preview.rows.length} {preview.rows.length === 1 ? 'row' : 'rows'}
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                {preview.headers.map((h, i) => (
                  <th key={i} className="px-2 py-1.5 font-semibold whitespace-nowrap">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b border-slate-100">
                  {row.map((val, cIdx) => (
                    <td key={cIdx} className="px-2 py-1.5 font-mono whitespace-nowrap">
                      {val}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

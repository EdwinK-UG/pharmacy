import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import writeExcelFile from 'write-excel-file/universal';
import type { ExportMetadata } from '@dawa/core';
import { formatDay, formatMonth } from '../format.js';
import type { ExportIdentity, ReportCell, ReportColumn, ReportDocument } from '../model.js';

/**
 * Excel (.xlsx) export, fully offline (`write-excel-file`, MIT, pinned; ADR-012). Money and
 * quantities are written as the raw integers with a display format, so a spreadsheet sum equals
 * the report to the shilling. Hidden costs are written as empty cells, never zeros.
 *
 * The licence-ID watermark is written into the file's document properties (`docProps/core.xml`
 * keywords and `docProps/custom.xml`), not into the cells.
 */

type Cell = Record<string, unknown> | string | number | null;

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sheetName(raw: string, used: Set<string>): string {
  const base = (raw.replace(/[\\/?*[\]:]/g, ' ').trim() || 'Report').slice(0, 28);
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i += 1) name = `${base.slice(0, 26)} ${String(i)}`;
  used.add(name.toLowerCase());
  return name;
}

function cell(col: ReportColumn, value: ReportCell, extra: Record<string, unknown> = {}): Cell {
  if (value === null || value === '') return { value: '', ...extra };
  switch (col.kind) {
    case 'ugx':
    case 'int':
      return { value: Number(value), type: Number, format: '#,##0', align: 'right', ...extra };
    case 'pct':
      // A ratio, not money: basis points / 10,000 shown as a percentage.
      return {
        value: Number(value) / 10_000,
        type: Number,
        format: '0.00%',
        align: 'right',
        ...extra,
      };
    case 'day':
      return { value: formatDay(String(value)), ...extra };
    case 'month':
      return {
        value: /^\d{4}-\d{2}$/.test(String(value)) ? formatMonth(String(value)) : String(value),
        ...extra,
      };
    case 'text':
      return { value: String(value), ...extra };
  }
}

export function buildSheets(
  doc: ReportDocument,
  identity: ExportIdentity,
  generatedAt: string,
  /** A TEST build's stamp: the first row of every sheet (ADR-016). */
  testStamp: string | null = null,
) {
  const used = new Set<string>();
  const sheets = doc.tables.map((table, i) => {
    const head = (text: string): Cell => ({
      value: text,
      fontWeight: 'bold',
      backgroundColor: '#e5e7eb',
    });
    const rows: Cell[][] = [];
    // A context block above every table, so a sheet makes sense on its own.
    if (testStamp)
      rows.push([{ value: testStamp, fontWeight: 'bold', fontSize: 14, color: '#c00000' }]);
    rows.push([{ value: doc.title, fontWeight: 'bold', fontSize: 14 }]);
    rows.push([{ value: `${identity.tradingName} · ${identity.address}` }]);
    rows.push([{ value: doc.subtitle }]);
    rows.push([{ value: `Generated ${generatedAt}` }]);
    if (table.heading) rows.push([{ value: table.heading, fontWeight: 'bold' }]);
    rows.push([]);
    rows.push(table.columns.map((c) => head(c.header)));
    for (const r of table.rows) rows.push(table.columns.map((c, j) => cell(c, r[j] ?? null)));
    if (table.totals) {
      const t = table.totals;
      rows.push(table.columns.map((c, j) => cell(c, t[j] ?? null, { fontWeight: 'bold' })));
    }
    if (table.note) rows.push([], [{ value: table.note }]);
    if (i === 0) {
      rows.push([]);
      for (const n of doc.notes) rows.push([{ value: n }]);
    }
    return {
      data: rows,
      sheet: sheetName(table.heading ?? doc.title, used),
      columns: table.columns.map((c, j) => ({
        width: Math.round(12 * (c.weight ?? 1)) + (j === 0 ? 8 : 0),
      })),
    };
  });
  return sheets;
}

/** Adds `docProps/core.xml` and `docProps/custom.xml` carrying the watermark to a finished .xlsx. */
export function stampWorkbook(
  bytes: Uint8Array,
  doc: ReportDocument,
  identity: ExportIdentity,
  meta: ExportMetadata,
): Uint8Array {
  const files = unzipSync(bytes);
  const wm = meta.watermark;
  const iso = meta.exportedAt;
  files['docProps/core.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:title>${xmlEscape(meta.testStamp ? `${meta.testStamp}: ${doc.title}` : doc.title)}</dc:title>` +
      `<dc:subject>${xmlEscape(doc.subtitle)}</dc:subject>` +
      `<dc:creator>${xmlEscape(identity.tradingName)}</dc:creator>` +
      `<cp:keywords>${xmlEscape(`${wm.licenceId} ${wm.tag}${meta.testStamp ? ` ${meta.testStamp}` : ''}`)}</cp:keywords>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${xmlEscape(iso)}</dcterms:created>` +
      `<dcterms:modified xsi:type="dcterms:W3CDTF">${xmlEscape(iso)}</dcterms:modified>` +
      `</cp:coreProperties>`,
  );
  const prop = (pid: number, name: string, value: string) =>
    `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${String(pid)}" name="${name}"><vt:lpwstr>${xmlEscape(value)}</vt:lpwstr></property>`;
  files['docProps/custom.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
      prop(2, 'DawaLicenceId', wm.licenceId) +
      prop(3, 'DawaWatermark', wm.tag) +
      prop(4, 'DawaExportKind', wm.kind) +
      (meta.testStamp ? prop(5, 'DawaTestBuild', meta.testStamp) : '') +
      `</Properties>`,
  );

  const types = strFromU8(files['[Content_Types].xml'] ?? new Uint8Array());
  files['[Content_Types].xml'] = strToU8(
    types.replace(
      '</Types>',
      `<Override ContentType="application/vnd.openxmlformats-package.core-properties+xml" PartName="/docProps/core.xml"/>` +
        `<Override ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml" PartName="/docProps/custom.xml"/></Types>`,
    ),
  );
  const rels = strFromU8(files['_rels/.rels'] ?? new Uint8Array());
  files['_rels/.rels'] = strToU8(
    rels.replace(
      '</Relationships>',
      `<Relationship Id="rId-dawa-core" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
        `<Relationship Id="rId-dawa-custom" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
    ),
  );
  // Level 1: re-zipping a 20,000-row workbook at the default level took 284-340 ms, at level 1
  // about 200 ms (review R4-P2). Excel reads either.
  return zipSync(files, { level: 1 });
}

export async function buildXlsx(
  doc: ReportDocument,
  identity: ExportIdentity,
  meta: ExportMetadata,
  generatedAtLabel: string,
): Promise<Uint8Array> {
  const sheets = buildSheets(doc, identity, generatedAtLabel, meta.testStamp ?? null);
  const blob = await writeExcelFile(
    // The library's per-sheet cell types are broader than ours; the shapes are the documented ones.
    sheets as unknown as Parameters<typeof writeExcelFile>[0],
  ).toBlob();
  const raw = new Uint8Array(await blob.arrayBuffer());
  return stampWorkbook(raw, doc, identity, meta);
}

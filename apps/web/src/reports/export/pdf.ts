import type { ExportMetadata } from '@dawa/core';
import { pdfInfoWatermark } from '@dawa/licensing';
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  rgb,
  StandardFonts,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import { PDF_ROW_LIMIT } from '../documents.js';
import { formatCell } from '../format.js';
import type { ExportIdentity, ReportCell, ReportDocument, ReportTable } from '../model.js';

/**
 * PDF export, fully offline (`pdf-lib`, MIT, pinned; ADR-012). A plain table renderer on the
 * built-in Helvetica fonts: no font files, no network, no layout engine. The licence-ID watermark
 * goes into the document-information dictionary from `pdfInfoWatermark` (PLAN §14.3 layer 4, M11
 * carry-over), and the reference tag is repeated in small grey type in the footer.
 */

const MARGIN = 36;
const ROW_H = 13;
const FONT = 8;
const GREY = rgb(0.42, 0.45, 0.5);
const INK = rgb(0.07, 0.09, 0.12);
const RED = rgb(0.75, 0.1, 0.1);

interface Ctx {
  doc: PDFDocument;
  font: PDFFont;
  bold: PDFFont;
  pages: PDFPage[];
  page: PDFPage;
  y: number;
  width: number;
  height: number;
  identity: ExportIdentity;
  report: ReportDocument;
}

/** Text the standard fonts cannot encode becomes `?`, so one odd product name cannot fail the file. */
export function pdfSafe(font: PDFFont, text: string): string {
  const supported = font.getCharacterSet();
  const clean = text
    .replace(/[–—−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[\r\n\t]+/g, ' ');
  let out = '';
  for (const ch of clean) out += supported.includes(ch.codePointAt(0) ?? 0) ? ch : '?';
  return out;
}

/** The TEST stamp keeps its em dash (Helvetica has one); only characters the font lacks become `?`. */
function stampSafe(font: PDFFont, text: string): string {
  const supported = font.getCharacterSet();
  let out = '';
  for (const ch of text) out += supported.includes(ch.codePointAt(0) ?? 0) ? ch : '?';
  return out;
}

function fit(font: PDFFont, text: string, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > maxWidth) t = t.slice(0, -1);
  return `${t}...`;
}

function wrap(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function newPage(c: Ctx): void {
  c.page = c.doc.addPage([c.width, c.height]);
  c.pages.push(c.page);
  c.y = c.height - MARGIN;
}

function ensure(c: Ctx, needed: number, redraw?: () => void): void {
  if (c.y - needed < MARGIN + 18) {
    newPage(c);
    redraw?.();
  }
}

function drawText(
  c: Ctx,
  text: string,
  x: number,
  y: number,
  opts: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb> } = {},
): void {
  const font = opts.bold ? c.bold : c.font;
  c.page.drawText(pdfSafe(font, text), {
    x,
    y,
    size: opts.size ?? FONT,
    font,
    color: opts.color ?? INK,
  });
}

function widths(table: ReportTable, usable: number): number[] {
  const total = table.columns.reduce((a, col) => a + (col.weight ?? 1), 0);
  return table.columns.map((col) => (usable * (col.weight ?? 1)) / total);
}

function drawTable(c: Ctx, table: ReportTable): void {
  const usable = c.width - MARGIN * 2;
  const w = widths(table, usable);
  const xs: number[] = [];
  let acc = MARGIN;
  for (const cw of w) {
    xs.push(acc);
    acc += cw;
  }
  const align = (j: number): 'l' | 'r' => (table.columns[j]?.kind === 'text' ? 'l' : 'r');
  const cellText = (j: number, v: ReportCell): string =>
    formatCell(table.columns[j]?.kind ?? 'text', v);

  const drawRow = (
    cells: string[],
    opts: { bold?: boolean; fill?: boolean; head?: boolean },
  ): void => {
    if (opts.fill) {
      c.page.drawRectangle({
        x: MARGIN,
        y: c.y - 3,
        width: usable,
        height: ROW_H,
        color: opts.head ? rgb(0.9, 0.91, 0.93) : rgb(0.965, 0.97, 0.975),
      });
    }
    cells.forEach((text, j) => {
      const cw = (w[j] ?? 40) - 6;
      const font = opts.bold || opts.head ? c.bold : c.font;
      const shown = fit(font, pdfSafe(font, text), FONT, cw);
      const x =
        align(j) === 'r'
          ? (xs[j] ?? MARGIN) + (w[j] ?? 0) - 3 - font.widthOfTextAtSize(shown, FONT)
          : (xs[j] ?? MARGIN) + 3;
      drawText(c, shown, x, c.y, { bold: opts.bold || opts.head });
    });
    c.y -= ROW_H;
  };

  const header = (): void =>
    drawRow(
      table.columns.map((col) => col.header),
      { head: true, fill: true },
    );

  if (table.heading) {
    ensure(c, ROW_H * 3);
    drawText(c, table.heading, MARGIN, c.y, { size: 10, bold: true });
    c.y -= 16;
  }
  ensure(c, ROW_H * 3, undefined);
  header();
  const rows = table.rows.slice(0, PDF_ROW_LIMIT);
  rows.forEach((r, i) => {
    ensure(c, ROW_H, header);
    drawRow(
      table.columns.map((_, j) => cellText(j, r[j] ?? null)),
      { fill: i % 2 === 1 },
    );
  });
  if (table.rows.length > rows.length) {
    ensure(c, ROW_H);
    drawText(
      c,
      `Showing the first ${String(rows.length)} of ${String(table.rows.length)} rows. The Excel export has every row.`,
      MARGIN,
      c.y,
      { color: GREY },
    );
    c.y -= ROW_H;
  }
  if (table.totals) {
    ensure(c, ROW_H, header);
    c.page.drawLine({
      start: { x: MARGIN, y: c.y + ROW_H - 2 },
      end: { x: MARGIN + usable, y: c.y + ROW_H - 2 },
      thickness: 0.6,
      color: INK,
    });
    const t = table.totals;
    drawRow(
      table.columns.map((_, j) => cellText(j, t[j] ?? null)),
      { bold: true },
    );
  }
  if (table.note) {
    ensure(c, ROW_H);
    drawText(c, table.note, MARGIN, c.y, { color: GREY });
    c.y -= ROW_H;
  }
  c.y -= 10;
}

export async function buildPdf(
  report: ReportDocument,
  identity: ExportIdentity,
  meta: ExportMetadata,
  generatedAtLabel: string,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const widest = Math.max(...report.tables.map((t) => t.columns.length));
  const landscape = widest > 6;
  const [pw, ph] = landscape ? [841.89, 595.28] : [595.28, 841.89];
  const first = doc.addPage([pw, ph]);
  const c: Ctx = {
    doc,
    font,
    bold,
    pages: [first],
    page: first,
    y: ph - MARGIN,
    width: pw,
    height: ph,
    identity,
    report,
  };

  // A TEST build says so at the top and in the footer of every page (ADR-016).
  if (meta.testStamp) {
    c.page.drawText(stampSafe(bold, meta.testStamp), {
      x: MARGIN,
      y: c.y,
      size: 12,
      font: bold,
      color: RED,
    });
    c.y -= 16;
  }
  drawText(c, identity.tradingName, MARGIN, c.y, { size: 13, bold: true });
  c.y -= 14;
  const sub = [
    identity.legalName !== identity.tradingName ? identity.legalName : '',
    identity.address,
    identity.tin ? `TIN ${identity.tin}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  drawText(c, sub, MARGIN, c.y, { color: GREY });
  c.y -= 20;
  drawText(c, report.title, MARGIN, c.y, { size: 15, bold: true });
  c.y -= 14;
  drawText(c, report.subtitle, MARGIN, c.y, { size: 9 });
  c.y -= 12;
  drawText(c, `Generated ${generatedAtLabel}`, MARGIN, c.y, { color: GREY });
  c.y -= 18;

  for (const table of report.tables) drawTable(c, table);

  for (const note of report.notes) {
    for (const line of wrap(font, pdfSafe(font, note), FONT, pw - MARGIN * 2)) {
      ensure(c, ROW_H);
      drawText(c, line, MARGIN, c.y, { color: GREY });
      c.y -= ROW_H - 1;
    }
    c.y -= 3;
  }

  // Footer on every page: page number, and the watermark reference in small grey type.
  const total = c.pages.length;
  c.pages.forEach((page, i) => {
    const left = `Page ${String(i + 1)} of ${String(total)}`;
    page.drawText(left, { x: MARGIN, y: 20, size: 7, font, color: GREY });
    if (meta.testStamp) {
      const stamp = stampSafe(bold, meta.testStamp);
      page.drawText(stamp, {
        x: (pw - bold.widthOfTextAtSize(stamp, 8)) / 2,
        y: 20,
        size: 8,
        font: bold,
        color: RED,
      });
    }
    const ref = `Ref ${meta.watermark.tag}`;
    page.drawText(ref, {
      x: pw - MARGIN - font.widthOfTextAtSize(ref, 7),
      y: 20,
      size: 7,
      font,
      color: GREY,
    });
  });

  // Document information: the invisible, in-metadata licence-ID watermark.
  const wm = pdfInfoWatermark(meta.watermark);
  doc.setTitle(pdfSafe(font, meta.testStamp ? `${meta.testStamp}: ${report.title}` : report.title));
  doc.setSubject(pdfSafe(font, report.subtitle));
  doc.setAuthor(pdfSafe(font, identity.tradingName));
  doc.setCreator('Pharmacy POS');
  doc.setProducer('Pharmacy POS (pdf-lib)');
  doc.setKeywords((wm['Keywords'] ?? '').split(' ').filter(Boolean));
  const created = new Date(meta.exportedAt);
  doc.setCreationDate(created);
  doc.setModificationDate(created);
  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  if (info && 'set' in info) {
    for (const [key, value] of Object.entries(wm)) {
      if (key === 'Keywords') continue;
      (info as unknown as { set: (k: PDFName, v: PDFHexString) => void }).set(
        PDFName.of(key),
        PDFHexString.fromText(value),
      );
    }
  }
  // Plain objects (no object streams) keep the information dictionary readable by simple tools.
  return doc.save({ useObjectStreams: false });
}

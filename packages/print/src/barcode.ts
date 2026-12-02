import { EscPosBuilder } from './escpos.js';
import { LABEL_SPECS, watermarkMeta, type DocumentWatermark, type LabelSize } from './label.js';
import { escapeHtml, wrapText, toPrinterAscii } from './text.js';
import { TSPL_DOTS_PER_MM, tsplText, type TsplOptions } from './tspl.js';

/**
 * Barcode printing for products that arrive with none (P1): small shelf and pack stickers for a
 * label printer (TSPL, ESC/POS, or the browser as the fallback), and an A4 "scan book" the
 * counter keeps beside the till and scans from.
 *
 * The EAN-13 bars are drawn here (no library, no network): `ean13Modules` is the standard GS1
 * encoding, so a code printed by the browser reads on any scanner.
 */

// ---------------------------------------------------------------------------------------------
// EAN-13 encoding
// ---------------------------------------------------------------------------------------------

const L_CODES = [
  '0001101',
  '0011001',
  '0010011',
  '0111101',
  '0100011',
  '0110001',
  '0101111',
  '0111011',
  '0110111',
  '0001011',
];
const G_CODES = [
  '0100111',
  '0110011',
  '0011011',
  '0100001',
  '0011101',
  '0111001',
  '0000101',
  '0010001',
  '0001001',
  '0010111',
];
const R_CODES = [
  '1110010',
  '1100110',
  '1101100',
  '1000010',
  '1011100',
  '1001110',
  '1010000',
  '1000100',
  '1001000',
  '1110100',
];
/** Which of the first six digits use the G set, by the first digit. */
const PARITY = [
  'LLLLLL',
  'LLGLGG',
  'LLGGLG',
  'LLGGGL',
  'LGLLGG',
  'LGGLLG',
  'LGGGLL',
  'LGLGLG',
  'LGLGGL',
  'LGGLGL',
];

function checkDigitOk(code: string): boolean {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += (code.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === code.charCodeAt(12) - 48;
}

/** The 95 modules of an EAN-13 as a string of `1` (bar) and `0` (space). Throws on a bad code. */
export function ean13Modules(code: string): string {
  if (!/^\d{13}$/.test(code) || !checkDigitOk(code)) {
    throw new Error(`"${code}" is not a valid EAN-13`);
  }
  const first = code.charCodeAt(0) - 48;
  const parity = PARITY[first] ?? PARITY[0] ?? '';
  let out = '101';
  for (let i = 1; i <= 6; i += 1) {
    const d = code.charCodeAt(i) - 48;
    out += (parity[i - 1] === 'G' ? G_CODES : L_CODES)[d] ?? '';
  }
  out += '01010';
  for (let i = 7; i <= 12; i += 1) out += R_CODES[code.charCodeAt(i) - 48] ?? '';
  return `${out}101`;
}

export interface Ean13SvgOptions {
  /** Height of the bars in module widths (default 60). */
  barHeight?: number;
  /** Show the digits under the bars (default true). */
  text?: boolean;
}

/**
 * An inline SVG of the code, with the standard quiet zones, in module units (it scales with CSS
 * `width`). Adjacent bars are merged into one rectangle so the markup stays small.
 */
export function ean13Svg(code: string, opts: Ean13SvgOptions = {}): string {
  const modules = ean13Modules(code);
  const barHeight = opts.barHeight ?? 60;
  const text = opts.text !== false;
  const left = 11;
  const width = left + 95 + 7;
  const height = barHeight + (text ? 12 : 2);
  const rects: string[] = [];
  for (let i = 0; i < modules.length; ) {
    if (modules[i] !== '1') {
      i += 1;
      continue;
    }
    let j = i;
    while (modules[j] === '1') j += 1;
    rects.push(
      `<rect x="${String(left + i)}" y="0" width="${String(j - i)}" height="${String(barHeight)}"/>`,
    );
    i = j;
  }
  const digits = text
    ? `<text x="${String(left - 3)}" y="${String(barHeight + 10)}" font-size="10" text-anchor="end">${code.slice(0, 1)}</text>` +
      `<text x="${String(left + 3 + 21)}" y="${String(barHeight + 10)}" font-size="10" text-anchor="middle" textLength="42">${code.slice(1, 7)}</text>` +
      `<text x="${String(left + 50 + 21)}" y="${String(barHeight + 10)}" font-size="10" text-anchor="middle" textLength="42">${code.slice(7)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(width)} ${String(height)}" class="ean13" role="img" aria-label="${escapeHtml(code)}" shape-rendering="crispEdges" font-family="Arial, Helvetica, sans-serif" fill="#000">${rects.join('')}${digits}</svg>`;
}

// ---------------------------------------------------------------------------------------------
// Stickers
// ---------------------------------------------------------------------------------------------

export interface BarcodeStickerDoc {
  /** The product, as it should read on the shelf ("Amoxyl 500 mg"). */
  name: string;
  /** A second line: form, pack or generic. Optional. */
  detail?: string | null;
  /** A valid EAN-13. */
  code: string;
  /** Stickers to print of this one (default 1). */
  copies?: number;
  /** "TEST - NOT FOR SALE" on a test build (ADR-016); production leaves it out. */
  stamp?: string | null;
}

function copiesOf(d: BarcodeStickerDoc): number {
  return Math.min(99, Math.max(1, Math.trunc(d.copies ?? 1)));
}

const EOL = '\r\n';

function textLines(doc: BarcodeStickerDoc, cols: number): string[] {
  const name = wrapText(toPrinterAscii(doc.name.trim()), cols).slice(0, 2);
  const detail = doc.detail?.trim()
    ? [wrapText(toPrinterAscii(doc.detail.trim()), cols)[0] ?? '']
    : [];
  return [...name, ...detail].filter((l) => l.length > 0);
}

/**
 * TSPL for a label printer: the name, then an EAN-13 the printer itself draws (`BARCODE`, so the
 * bars are exact at the printer's resolution). 12 digits are sent and the printer adds the check
 * digit, which is the one `internal-barcode.ts` computed.
 */
export function formatTsplBarcodeStickers(
  docs: readonly BarcodeStickerDoc[],
  size: LabelSize,
  opts: TsplOptions = {},
): Uint8Array {
  const { widthMm, heightMm, cols } = LABEL_SPECS[size];
  const wDots = widthMm * TSPL_DOTS_PER_MM;
  const hDots = heightMm * TSPL_DOTS_PER_MM;
  const narrow = size === '60x40' ? 3 : 2;
  const barDots = 95 * narrow;
  const barX = Math.max(0, Math.floor((wDots - barDots) / 2));
  const barHeight = size === '60x40' ? 150 : 100;
  const gap = Math.min(10, Math.max(1, Math.trunc(opts.gapMm ?? 2)));
  const head = [
    `SIZE ${String(widthMm)} mm,${String(heightMm)} mm`,
    opts.blackMark ? `BLINE ${String(gap)} mm,0 mm` : `GAP ${String(gap)} mm,0 mm`,
    `DIRECTION ${String(opts.direction ?? 1)}`,
    `DENSITY ${String(Math.min(15, Math.max(0, Math.trunc(opts.density ?? 8))))}`,
    'REFERENCE 0,0',
    'CLS',
  ];
  const commands: string[] = [];
  for (const doc of docs) {
    ean13Modules(doc.code); // refuses a bad code before anything is sent
    const lines = textLines(doc, cols);
    const textX = Math.max(0, Math.floor((wDots - cols * 8) / 2));
    const out = [...head];
    lines.forEach((l, i) =>
      out.push(`TEXT ${String(textX)},${String(6 + i * 20)},"1",0,1,1,"${tsplText(l)}"`),
    );
    const barY = 6 + Math.max(1, lines.length) * 20 + 6;
    out.push(
      `BARCODE ${String(barX)},${String(barY)},"EAN13",${String(barHeight)},1,0,${String(narrow)},${String(narrow)},"${doc.code.slice(0, 12)}"`,
    );
    if (doc.stamp?.trim()) {
      out.push(
        `TEXT ${String(textX)},${String(hDots - 16)},"1",0,1,1,"${tsplText(doc.stamp.trim())}"`,
      );
    }
    out.push(`PRINT ${String(copiesOf(doc))},1`);
    commands.push(...out);
  }
  const text = commands.join(EOL) + EOL;
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

/** ESC/POS for a label printer that speaks ESC/POS: the name, then the printer's own EAN-13 (`GS k`). */
export function formatEscPosBarcodeStickers(
  docs: readonly BarcodeStickerDoc[],
  size: LabelSize,
): Uint8Array {
  const { cols, lineDots } = LABEL_SPECS[size];
  const b = new EscPosBuilder();
  for (const doc of docs) {
    ean13Modules(doc.code);
    for (let c = 0; c < copiesOf(doc); c += 1) {
      b.init().font('B').lineSpacing(lineDots);
      if (doc.stamp?.trim()) b.line(doc.stamp.trim(), { bold: true });
      for (const l of textLines(doc, cols)) b.line(l, { bold: true });
      // GS H 2 (digits below), GS h 70 (height), GS w 2 (module width), GS k 67 13 (EAN-13).
      b.raw([0x1d, 0x48, 0x02, 0x1d, 0x68, 70, 0x1d, 0x77, 2, 0x1d, 0x6b, 67, 13]);
      b.raw([...doc.code].map((ch) => ch.charCodeAt(0)));
      b.feed(1).formFeed();
    }
  }
  return b.build();
}

/** Printable HTML: one sticker per page at the real label size (the browser-print fallback). */
export function formatBarcodeStickersHtml(
  docs: readonly BarcodeStickerDoc[],
  size: LabelSize,
  watermark?: DocumentWatermark | null,
): string {
  const spec = LABEL_SPECS[size];
  const stickers = docs.flatMap((d) =>
    Array.from({ length: copiesOf(d) }, () => {
      const stamp = d.stamp?.trim() ? `<div class="stamp">${escapeHtml(d.stamp.trim())}</div>` : '';
      const detail = d.detail?.trim()
        ? `<div class="detail">${escapeHtml(d.detail.trim())}</div>`
        : '';
      return `<section class="sticker" data-code="${escapeHtml(d.code)}">${stamp}<div class="pname">${escapeHtml(d.name.trim())}</div>${detail}${ean13Svg(d.code, { barHeight: 44 })}</section>`;
    }),
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
${watermarkMeta(watermark)}<title>Barcode stickers</title>
<style>
  @page { size: ${String(spec.widthMm)}mm ${String(spec.heightMm)}mm; margin: 0; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { font-family: Arial, Helvetica, sans-serif; }
  .sticker { box-sizing: border-box; width: ${String(spec.widthMm)}mm; height: ${String(spec.heightMm)}mm; padding: 1.5mm 2mm; overflow: hidden; page-break-after: always; break-after: page; text-align: center; }
  .sticker:last-child { page-break-after: auto; break-after: auto; }
  .pname { font-weight: 700; font-size: ${size === '50x30' ? '7' : '8.5'}pt; line-height: 1.1; max-height: 2.4em; overflow: hidden; }
  .detail { font-size: 6pt; }
  .stamp { font-weight: 700; font-size: 6pt; border: 0.3mm solid #000; }
  svg.ean13 { display: block; margin: 0.5mm auto 0; width: ${size === '50x30' ? '40mm' : '48mm'}; height: auto; }
</style>
</head>
<body>
${stickers.join('\n')}
</body>
</html>`;
}

// ---------------------------------------------------------------------------------------------
// The A4 scan book
// ---------------------------------------------------------------------------------------------

export interface ScanBookEntry {
  name: string;
  detail?: string | null;
  code: string;
}

export interface ScanBookOptions {
  title?: string;
  /** The pharmacy's trading name, printed in the page header. */
  pharmacyName?: string;
  /** `dd/mm/yyyy`, printed in the header so an old sheet is recognised as old. */
  printedOn?: string;
  stamp?: string | null;
  watermark?: DocumentWatermark | null;
}

export const SCAN_BOOK_COLUMNS = 3;
export const SCAN_BOOK_ROWS = 12;
export const SCAN_BOOK_PER_PAGE = SCAN_BOOK_COLUMNS * SCAN_BOOK_ROWS;

/** Entries sorted by name (case-insensitive), the order the book is read in. */
export function sortScanBook(entries: readonly ScanBookEntry[]): ScanBookEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.code.localeCompare(b.code),
  );
}

/**
 * The scan book: A4 pages, 3 across and 12 down (36 products a page), alphabetical, each cell the
 * product name above its barcode. Each page header shows the range it covers ("Amoxyl ... Diclo")
 * and "page 3 of 9", so a pharmacist finds an item in seconds and scans straight off the sheet.
 */
export function formatScanBookHtml(
  entries: readonly ScanBookEntry[],
  opts: ScanBookOptions = {},
): string {
  const sorted = sortScanBook(entries);
  sorted.forEach((e) => ean13Modules(e.code));
  const pages: ScanBookEntry[][] = [];
  for (let i = 0; i < sorted.length; i += SCAN_BOOK_PER_PAGE)
    pages.push(sorted.slice(i, i + SCAN_BOOK_PER_PAGE));
  if (pages.length === 0) pages.push([]);
  const title = opts.title ?? 'Scan book';
  const pageHtml = pages.map((page, pi) => {
    const first = page[0]?.name ?? '';
    const last = page[page.length - 1]?.name ?? '';
    const range = page.length > 0 ? `${escapeHtml(first)} &ndash; ${escapeHtml(last)}` : '';
    const cells = page.map(
      (e) =>
        `<div class="cell" data-code="${escapeHtml(e.code)}"><div class="n">${escapeHtml(e.name)}</div>${e.detail?.trim() ? `<div class="d">${escapeHtml(e.detail.trim())}</div>` : ''}${ean13Svg(e.code, { barHeight: 40 })}</div>`,
    );
    const stamp = opts.stamp?.trim()
      ? `<span class="stamp">${escapeHtml(opts.stamp.trim())}</span>`
      : '';
    return `<section class="page" data-page="${String(pi + 1)}">
<header><strong>${escapeHtml(title)}</strong>${opts.pharmacyName ? ` &middot; ${escapeHtml(opts.pharmacyName)}` : ''}${opts.printedOn ? ` &middot; ${escapeHtml(opts.printedOn)}` : ''} ${stamp}<span class="range">${range}</span><span class="pg">page ${String(pi + 1)} of ${String(pages.length)}</span></header>
<div class="grid">${cells.join('')}</div>
</section>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
${watermarkMeta(opts.watermark)}<title>${escapeHtml(title)}</title>
<style>
  @page { size: A4 portrait; margin: 8mm; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 8pt; }
  .page { page-break-after: always; break-after: page; }
  .page:last-child { page-break-after: auto; break-after: auto; }
  header { display: flex; gap: 3mm; align-items: baseline; border-bottom: 0.3mm solid #000; padding-bottom: 1mm; margin-bottom: 1.5mm; font-size: 9pt; }
  header .range { flex: 1; text-align: center; color: #333; }
  header .stamp { font-weight: 700; border: 0.3mm solid #000; padding: 0 1mm; }
  .grid { display: grid; grid-template-columns: repeat(${String(SCAN_BOOK_COLUMNS)}, 1fr); grid-auto-rows: 22.2mm; gap: 0 2mm; }
  .cell { box-sizing: border-box; border-bottom: 0.1mm dotted #888; padding: 0.6mm 1mm; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }
  .cell .n { font-weight: 700; line-height: 1.1; max-height: 2.2em; overflow: hidden; }
  .cell .d { font-size: 6.5pt; color: #333; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  svg.ean13 { display: block; width: 38mm; height: auto; margin-top: 0.4mm; }
</style>
</head>
<body>
${pageHtml.join('\n')}
</body>
</html>`;
}

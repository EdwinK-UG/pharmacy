import { EN_MESSAGES, type PrintMessages } from './i18n.js';
import { LABEL_SPECS, paginateLabel, type LabelDocument, type LabelSize } from './label.js';
import { toPrinterAscii } from './text.js';

/**
 * TSPL output for label printers (TSC's label language, spoken by the Xprinter XP-365B and most
 * 203 dpi thermal label printers). ESC/POS suits receipts; a label printer in its own language
 * prints exactly one label per page with no driver, no dialog and no gap-sensor guesswork.
 *
 * The pages, the lines and the wrapping are the SAME as the ESC/POS and HTML labels
 * (`paginateLabel`): this file only places each line with `TEXT x,y,...`, so a dose is never
 * clipped here either (a long dose continues on a second label, like everywhere else).
 *
 * Geometry (203 dpi = 8 dots per mm): the built-in font "1" is 8 x 12 dots; a line is
 * `LABEL_SPECS[size].lineDots` (20) apart, so the lines that fit are the same as for ESC/POS. A
 * bold line is printed twice, one dot apart (TSPL's built-in fonts have no bold).
 *
 * Hardware to confirm at the pilot (RUNBOOK §7.4): the gap, the print direction (`DIRECTION`) and
 * the density. The test label prints "TOP" and an outline so a wrong direction is obvious.
 */

export const TSPL_DOTS_PER_MM = 8;

/** Printer resolution: 203 dpi (8 dots/mm, nearly all label printers sold here) or 300 dpi (12 dots/mm). */
export type LabelDpi = 203 | 300;
export function dotsPerMm(dpi: LabelDpi | undefined): number {
  return dpi === 300 ? 12 : TSPL_DOTS_PER_MM;
}
const FONT = '1';
const CHAR_W = 8;
const CHAR_H = 12;
const TOP_MARGIN = 6;
const EOL = '\r\n';

export interface TsplOptions {
  messages?: PrintMessages;
  /** Gap between labels in mm (default 2). `blackMark: true` switches to a black-mark sensor. */
  gapMm?: number;
  blackMark?: boolean;
  /** 0 = print as designed, 1 = rotated 180 degrees (printer-dependent; default 1 as Xprinter ships). */
  direction?: 0 | 1;
  /** 0-15 (default 8). */
  density?: number;
  /** Copies of each label (default 1). */
  copies?: number;
  /** 203 (default) or 300 dpi: the label size and line spacing keep their millimetres. */
  dpi?: LabelDpi;
}

/** A TSPL string literal: ASCII only, no quotes or backslashes (they would end or escape it). */
export function tsplText(text: string): string {
  return toPrinterAscii(text)
    .replace(/"/g, "'")
    .replace(/\\/g, '/')
    .replace(/[\r\n]+/g, ' ');
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

function header(size: LabelSize, o: TsplOptions): string[] {
  const { widthMm, heightMm } = LABEL_SPECS[size];
  const gap = o.blackMark
    ? `BLINE ${String(clamp(o.gapMm ?? 2, 1, 10))} mm,0 mm`
    : `GAP ${String(clamp(o.gapMm ?? 2, 1, 10))} mm,0 mm`;
  return [
    `SIZE ${String(widthMm)} mm,${String(heightMm)} mm`,
    gap,
    `DIRECTION ${String(o.direction ?? 1)}`,
    `DENSITY ${String(clamp(o.density ?? 8, 0, 15))}`,
    'REFERENCE 0,0',
    'CLS',
  ];
}

function textCommand(x: number, y: number, text: string): string {
  return `TEXT ${String(x)},${String(y)},"${FONT}",0,1,1,"${tsplText(text)}"`;
}

/** Commands for one label (one page): header, the lines, `PRINT`. */
function labelCommands(
  lines: readonly { text: string; bold?: boolean }[],
  size: LabelSize,
  o: TsplOptions,
): string[] {
  const { widthMm, cols, lineDots } = LABEL_SPECS[size];
  const dpm = dotsPerMm(o.dpi);
  const widthDots = widthMm * dpm;
  // Line spacing keeps its millimetres at any resolution (20 dots at 203 dpi).
  const lineStep = Math.round((lineDots * dpm) / TSPL_DOTS_PER_MM);
  // Centre the text block: `cols` characters of 8 dots inside the label width.
  const x = Math.max(0, Math.floor((widthDots - cols * CHAR_W) / 2));
  const out = header(size, o);
  lines.forEach((line, i) => {
    if (line.text === '') return;
    const y = TOP_MARGIN + i * lineStep;
    out.push(textCommand(x, y, line.text));
    if (line.bold) out.push(textCommand(x + 1, y, line.text));
  });
  out.push(`PRINT ${String(clamp(o.copies ?? 1, 1, 99))},1`);
  return out;
}

function toBytes(commands: readonly string[]): Uint8Array {
  const text = commands.join(EOL) + EOL;
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

/** TSPL text (CRLF lines) for one dispensing label, all its pages. */
export function formatTsplLabelText(
  doc: LabelDocument,
  size: LabelSize,
  opts: TsplOptions = {},
): string {
  const pages = paginateLabel(doc, size, opts.messages ?? EN_MESSAGES);
  return pages.flatMap((p) => labelCommands(p, size, opts)).join(EOL) + EOL;
}

/** TSPL bytes for several labels, in order (one print job). */
export function formatTsplLabels(
  docs: readonly LabelDocument[],
  size: LabelSize,
  opts: TsplOptions = {},
): Uint8Array {
  const commands = docs.flatMap((d) =>
    paginateLabel(d, size, opts.messages ?? EN_MESSAGES).flatMap((p) =>
      labelCommands(p, size, opts),
    ),
  );
  return toBytes(commands);
}

/**
 * A test label for the Print setup screen: the pharmacy-independent facts needed to check the
 * printer (an outline, "TOP", the size and the direction). Contains no patient or drug data.
 */
export function formatTsplTestLabel(size: LabelSize, opts: TsplOptions = {}): Uint8Array {
  const { widthMm, heightMm } = LABEL_SPECS[size];
  const w = widthMm * dotsPerMm(opts.dpi);
  const h = heightMm * dotsPerMm(opts.dpi);
  const commands = [
    ...header(size, opts),
    `BOX 2,2,${String(w - 3)},${String(h - 3)},2`,
    textCommand(12, 10, 'DawaTill test label'),
    textCommand(
      12,
      30,
      `${String(widthMm)} x ${String(heightMm)} mm  direction ${String(opts.direction ?? 1)}`,
    ),
    textCommand(12, 50, 'TOP edge is here ^'),
    textCommand(12, h - 30, 'BOTTOM'),
    'PRINT 1,1',
  ];
  return toBytes(commands);
}

/** Height of the built-in font, for the geometry tests. */
export const TSPL_CHAR_HEIGHT_DOTS = CHAR_H;

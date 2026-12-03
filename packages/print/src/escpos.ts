import { toPrinterAscii } from './text.js';

/** ESC/POS control bytes used by receipts and labels. */
export const ESC_INIT = [0x1b, 0x40] as const; // ESC @
export const ESC_BOLD_ON = [0x1b, 0x45, 0x01] as const; // ESC E 1
export const ESC_BOLD_OFF = [0x1b, 0x45, 0x00] as const; // ESC E 0
export const ESC_FONT_A = [0x1b, 0x4d, 0x00] as const; // ESC M 0 (12x24)
export const ESC_FONT_B = [0x1b, 0x4d, 0x01] as const; // ESC M 1 (9x17)
export const ESC_CODEPAGE_PC437 = [0x1b, 0x74, 0x00] as const; // ESC t 0
export const GS_CUT_PARTIAL = [0x1d, 0x56, 0x42, 0x00] as const; // GS V B 0
export const GS_CUT_FULL = [0x1d, 0x56, 0x00] as const; // GS V 0

/** `ESC t n` code pages a receipt printer can be told to use (the text itself stays printer-safe ASCII). */
export const CODE_PAGES = ['cp437', 'cp850', 'cp858', 'cp1252'] as const;
export type CodePage = (typeof CODE_PAGES)[number];
const CODE_PAGE_N: Record<CodePage, number> = { cp437: 0, cp850: 2, cp858: 19, cp1252: 16 };

/** What the printer does at the end of a receipt: `none` for printers with no cutter (tear off by hand). */
export type CutMode = 'partial' | 'full' | 'none';

/**
 * Cash-drawer kick (`ESC p m t1 t2`): a pulse on the printer's drawer pin 2 (the usual one, `pin2`)
 * or pin 5, 50 ms on and 500 ms off. `off` sends nothing.
 */
export type DrawerPulse = 'off' | 'pin2' | 'pin5';
export const ESC_DRAWER_PIN2 = [0x1b, 0x70, 0x00, 0x19, 0xfa] as const;
export const ESC_DRAWER_PIN5 = [0x1b, 0x70, 0x01, 0x19, 0xfa] as const;
export const FORM_FEED = [0x0c] as const; // advances a label printer to the next label gap
export const LF = 0x0a;

/** ESC 3 n: line spacing in dots. Labels are short, so the 1/6" default would waste half the height. */
export const ESC_LINE_SPACING = 0x33;

/** Small byte builder so each format reads as a script of "text, bold, newline, cut". */
export class EscPosBuilder {
  private readonly bytes: number[] = [];

  raw(b: readonly number[]): this {
    this.bytes.push(...b);
    return this;
  }

  init(codePage: CodePage = 'cp437'): this {
    return this.raw(ESC_INIT).raw(
      codePage === 'cp437' ? ESC_CODEPAGE_PC437 : [0x1b, 0x74, CODE_PAGE_N[codePage]],
    );
  }

  font(f: 'A' | 'B'): this {
    return this.raw(f === 'A' ? ESC_FONT_A : ESC_FONT_B);
  }

  /** One line of text (folded to printer-safe ASCII) and a line feed. */
  line(text: string, opts: { bold?: boolean } = {}): this {
    if (opts.bold) this.raw(ESC_BOLD_ON);
    for (const ch of toPrinterAscii(text)) this.bytes.push(ch.charCodeAt(0));
    if (opts.bold) this.raw(ESC_BOLD_OFF);
    this.bytes.push(LF);
    return this;
  }

  lineSpacing(dots: number): this {
    return this.raw([0x1b, ESC_LINE_SPACING, dots & 0xff]);
  }

  feed(lines: number): this {
    for (let i = 0; i < lines; i += 1) this.bytes.push(LF);
    return this;
  }

  cut(mode: CutMode = 'partial'): this {
    if (mode === 'none') return this;
    return this.raw(mode === 'full' ? GS_CUT_FULL : GS_CUT_PARTIAL);
  }

  /** Opens the cash drawer wired to the printer (nothing when `off`). */
  drawer(pulse: DrawerPulse): this {
    if (pulse === 'pin2') return this.raw(ESC_DRAWER_PIN2);
    if (pulse === 'pin5') return this.raw(ESC_DRAWER_PIN5);
    return this;
  }

  formFeed(): this {
    return this.raw(FORM_FEED);
  }

  build(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Human-readable dump of an ESC/POS buffer for golden snapshots: control sequences are named
 * (`<INIT>`, `<BOLD>`, `<CUT>`) and text is kept as text, so a diff shows what changed.
 */
export function describeEscPos(bytes: Uint8Array): string {
  const names: Array<[readonly number[], string]> = [
    [ESC_INIT, '<INIT>'],
    [ESC_CODEPAGE_PC437, '<CP437>'],
    [ESC_BOLD_ON, '<BOLD>'],
    [ESC_BOLD_OFF, '</BOLD>'],
    [ESC_FONT_A, '<FONT-A>'],
    [ESC_FONT_B, '<FONT-B>'],
    [GS_CUT_PARTIAL, '<CUT>'],
    [GS_CUT_FULL, '<CUT-FULL>'],
    [ESC_DRAWER_PIN2, '<DRAWER-2>'],
    [ESC_DRAWER_PIN5, '<DRAWER-5>'],
    [[0x1b, 0x74, 0x02], '<CP850>'],
    [[0x1b, 0x74, 0x13], '<CP858>'],
    [[0x1b, 0x74, 0x10], '<CP1252>'],
    [FORM_FEED, '<FF>'],
  ];
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const hit = names.find(([seq]) => seq.every((b, k) => bytes[i + k] === b));
    if (hit) {
      out += hit[1];
      i += hit[0].length;
      continue;
    }
    const b = bytes[i] ?? 0;
    if (b === 0x1b && bytes[i + 1] === ESC_LINE_SPACING) {
      out += `<SPACING ${String(bytes[i + 2] ?? 0)}>`;
      i += 3;
      continue;
    }
    if (b === LF) out += '\n';
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else out += `<0x${b.toString(16).padStart(2, '0')}>`;
    i += 1;
  }
  return out;
}

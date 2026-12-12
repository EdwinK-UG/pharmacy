import { describe, expect, it } from 'vitest';
import { LABEL_SPECS, LABEL_SIZES, paginateLabel, type LabelDocument } from './label.js';
import { labelDocumentsFromReceipt } from './receipt.js';
import { longDoseLabel, pilotReceipt } from './test-fixtures.js';
import {
  FallbackTransport,
  MockPrinterTransport,
  RawBytesTransport,
  type PrinterTransport,
} from './transports.js';
import {
  formatTsplLabels,
  formatTsplLabelText,
  formatTsplTestLabel,
  dotsPerMm,
  tsplFont,
  tsplText,
  TSPL_CHAR_HEIGHT_DOTS,
  TSPL_DOTS_PER_MM,
} from './tspl.js';

const pilotLabel = labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument;
const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe('TSPL labels (final review B, item 5)', () => {
  it('golden: one 50x30 label is exactly these commands', async () => {
    await expect(
      formatTsplLabelText(pilotLabel, '50x30').replace(/\r\n/g, '\n'),
    ).toMatchFileSnapshot('./__golden__/label-pilot-50x30.tspl.txt');
  });

  it('golden: the 60x40 label', async () => {
    await expect(
      formatTsplLabelText(pilotLabel, '60x40').replace(/\r\n/g, '\n'),
    ).toMatchFileSnapshot('./__golden__/label-pilot-60x40.tspl.txt');
  });

  it('every label is one page: SIZE ... CLS ... PRINT, with the stock size and a gap', () => {
    for (const size of LABEL_SIZES) {
      const out = formatTsplLabelText(pilotLabel, size);
      const spec = LABEL_SPECS[size];
      expect(
        out.startsWith(`SIZE ${String(spec.widthMm)} mm,${String(spec.heightMm)} mm\r\n`),
      ).toBe(true);
      expect(out).toContain('GAP 2 mm,0 mm\r\n');
      expect(out).toContain('CLS\r\n');
      const pages = paginateLabel(pilotLabel, size).length;
      expect(out.match(/^PRINT 1,1$/gm)).toHaveLength(pages);
      expect(out.match(/^SIZE /gm)).toHaveLength(pages);
      expect(out.endsWith('PRINT 1,1\r\n')).toBe(true);
    }
  });

  it('prints every line of every page inside the label (nothing clipped), a long dose included', () => {
    for (const size of LABEL_SIZES) {
      for (const doc of [pilotLabel, longDoseLabel]) {
        const spec = LABEL_SPECS[size];
        const widthDots = spec.widthMm * TSPL_DOTS_PER_MM;
        const heightDots = spec.heightMm * TSPL_DOTS_PER_MM;
        const out = formatTsplLabelText(doc, size);
        const texts = [...out.matchAll(/^TEXT (\d+),(\d+),"1",0,1,1,"(.*)"$/gm)];
        expect(texts.length).toBeGreaterThan(0);
        for (const m of texts) {
          const x = Number(m[1]);
          const y = Number(m[2]);
          const content = m[3] ?? '';
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x + content.length * 8 + 1).toBeLessThanOrEqual(widthDots); // +1: the bold overstrike
          expect(y + TSPL_CHAR_HEIGHT_DOTS).toBeLessThanOrEqual(heightDots);
        }
        // the same lines as the ESC/POS and HTML labels, page by page
        const expected = paginateLabel(doc, size).flatMap((p) => p.map((l) => l.text));
        const printed = texts.map((m) => m[3]);
        for (const line of expected.filter((l) => l !== ''))
          expect(printed).toContain(tsplText(line));
        // the dose itself is on paper
        expect(printed.join(' ')).toContain(tsplText(doc.instructions.split(' ')[0] ?? ''));
      }
    }
  });

  it('at 300 dpi the text keeps its size on paper and still fits the label (review R4-S6)', () => {
    for (const dpi of [203, 300] as const) {
      const font = tsplFont(dpi);
      const dpm = dotsPerMm(dpi);
      // A character at least 1.0 mm wide and 1.5 mm high at either resolution.
      expect(font.widthDots / dpm).toBeGreaterThanOrEqual(1);
      expect(font.heightDots / dpm).toBeGreaterThanOrEqual(1.5);
      for (const size of LABEL_SIZES) {
        for (const doc of [pilotLabel, longDoseLabel]) {
          const spec = LABEL_SPECS[size];
          const widthDots = spec.widthMm * dpm;
          const heightDots = spec.heightMm * dpm;
          const out = formatTsplLabelText(doc, size, { dpi });
          const texts = [...out.matchAll(/^TEXT (\d+),(\d+),"(\d)",0,1,1,"(.*)"$/gm)];
          expect(texts.length).toBeGreaterThan(0);
          const ys = new Set<number>();
          for (const m of texts) {
            const x = Number(m[1]);
            const y = Number(m[2]);
            expect(m[3]).toBe(font.name);
            expect(x + (m[4] ?? '').length * font.widthDots + 1).toBeLessThanOrEqual(widthDots);
            expect(y + font.heightDots).toBeLessThanOrEqual(heightDots);
            ys.add(y);
          }
          // Lines never overlap: each starts at least one character height below the one above.
          const sorted = [...ys].sort((a, b) => a - b);
          for (let i = 1; i < sorted.length; i += 1) {
            expect((sorted[i] ?? 0) - (sorted[i - 1] ?? 0)).toBeGreaterThanOrEqual(font.heightDots);
          }
          // The same lines on paper as at 203 dpi.
          const at203 = formatTsplLabelText(doc, size).match(/^TEXT .*$/gm) ?? [];
          expect(texts.length).toBe(at203.length);
        }
      }
    }
    // The test label uses the same font, inside the outline.
    const test300 = text(formatTsplTestLabel('50x30', { dpi: 300 }));
    for (const m of test300.matchAll(/^TEXT (\d+),(\d+),"(\d)"/gm)) {
      expect(m[3]).toBe('2');
      expect(Number(m[2]) + 20).toBeLessThanOrEqual(30 * 12 - 3);
    }
  });

  it('a bold line is printed twice, one dot apart; a plain line once', () => {
    const out = formatTsplLabelText(pilotLabel, '50x30');
    const name = pilotLabel.tradingName.toUpperCase();
    const hits = [...out.matchAll(new RegExp(`^TEXT (\\d+),(\\d+),"1",0,1,1,"${name}"$`, 'gm'))];
    expect(hits.length).toBe(2);
    expect(Number(hits[1]?.[1]) - Number(hits[0]?.[1])).toBe(1);
    expect(hits[1]?.[2]).toBe(hits[0]?.[2]);
  });

  it('quotes, backslashes, newlines and non-ASCII can never break out of a TEXT string', () => {
    expect(tsplText('say "hi"\\now\nnew')).toBe("say 'hi'/now new");
    const nasty: LabelDocument = {
      ...pilotLabel,
      itemName: 'Co-trimoxazole "forte" \\ 480mg',
      patientName: 'Nakato "Sarah" Ñ',
    };
    const out = formatTsplLabelText(nasty, '60x40');
    for (const line of out.split('\r\n').filter((l) => l.startsWith('TEXT '))) {
      expect(line).toMatch(/^TEXT \d+,\d+,"1",0,1,1,"[^"\\]*"$/);
    }
    for (const b of formatTsplLabels([nasty], '60x40')) expect(b).toBeLessThan(128);
  });

  it('options: black-mark sensor, direction, density, copies', () => {
    const out = formatTsplLabelText(pilotLabel, '50x30', {
      blackMark: true,
      gapMm: 3,
      direction: 0,
      density: 12,
      copies: 2,
    });
    expect(out).toContain('BLINE 3 mm,0 mm');
    expect(out).toContain('DIRECTION 0');
    expect(out).toContain('DENSITY 12');
    expect(out).toContain('PRINT 2,1');
    expect(out).not.toContain('GAP ');
    // out-of-range values are clamped, not passed to the printer
    const wild = formatTsplLabelText(pilotLabel, '50x30', { density: 99, copies: 0, gapMm: 99 });
    expect(wild).toContain('DENSITY 15');
    expect(wild).toContain('PRINT 1,1');
    expect(wild).toContain('GAP 10 mm,0 mm');
  });

  it('a job of several labels is one byte stream, in order', () => {
    const a = { ...pilotLabel, itemName: 'Alpha 1mg' };
    const b = { ...pilotLabel, itemName: 'Bravo 2mg' };
    const out = text(formatTsplLabels([a, b], '50x30'));
    expect(out.indexOf('Alpha 1mg')).toBeGreaterThan(-1);
    expect(out.indexOf('Alpha 1mg')).toBeLessThan(out.indexOf('Bravo 2mg'));
  });

  it('the test label carries no patient or drug data and shows the direction', () => {
    const out = text(formatTsplTestLabel('50x30', { direction: 0 }));
    expect(out).toContain('DawaTill test label');
    expect(out).toContain('direction 0');
    expect(out).toContain('TOP edge');
    expect(out).toMatch(/BOX 2,2,\d+,\d+,2/);
    expect(out).not.toMatch(/Nakato|Amoxicillin/);
  });
});

describe('RawBytesTransport label language and the browser fallback', () => {
  it('sends TSPL for labels when asked, ESC/POS for receipts always', async () => {
    const sent: Array<{ text: string; target: string }> = [];
    const t = new RawBytesTransport(
      (bytes, target) => {
        sent.push({ text: text(bytes), target });
        return Promise.resolve();
      },
      { labelLanguage: 'tspl' },
    );
    await t.printLabels([pilotLabel], '50x30');
    await t.printReceipt(pilotReceipt);
    expect(sent[0]?.target).toBe('label');
    expect(sent[0]?.text.startsWith('SIZE 50 mm,30 mm')).toBe(true);
    expect(sent[1]?.target).toBe('receipt');
    expect(sent[1]?.text.startsWith('\x1b@')).toBe(true); // ESC @ (init)
    // default: ESC/POS labels as before
    const plain: string[] = [];
    await new RawBytesTransport((b) => {
      plain.push(text(b));
      return Promise.resolve();
    }).printLabels([pilotLabel], '50x30');
    expect(plain[0]?.startsWith('\x1b@')).toBe(true);
  });

  it('falls back to the dialog when direct printing fails, and says why once per job', async () => {
    const dialog = new MockPrinterTransport();
    const failing: PrinterTransport = {
      kind: 'failing',
      printReceipt: () => Promise.reject(new Error('Printer "X" was not found')),
      printLabels: () => Promise.reject(new Error('Printer "L" was not found')),
    };
    const why: string[] = [];
    const t = new FallbackTransport(failing, dialog, (err, kind) =>
      why.push(`${kind}: ${(err as Error).message}`),
    );
    await t.printReceipt(pilotReceipt);
    await t.printLabels([pilotLabel], '60x40');
    expect(dialog.printed).toHaveLength(1);
    expect(dialog.labels).toHaveLength(1);
    expect(why).toEqual(['receipt: Printer "X" was not found', 'label: Printer "L" was not found']);
  });

  it('does not use the dialog when direct printing works (no double print)', async () => {
    const direct = new MockPrinterTransport();
    const dialog = new MockPrinterTransport();
    const t = new FallbackTransport(direct, dialog);
    await t.printReceipt(pilotReceipt);
    expect(direct.printed).toHaveLength(1);
    expect(dialog.printed).toHaveLength(0);
  });
});

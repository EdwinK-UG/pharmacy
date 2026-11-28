import { describe, expect, it } from 'vitest';
import { describeEscPos } from './escpos.js';
import {
  EN_MESSAGES,
  registerPrintMessages,
  resolveMessages,
  warningTexts,
  type PrintMessages,
} from './i18n.js';
import {
  formatEscPosLabel,
  formatLabelsHtml,
  LABEL_SIZES,
  LABEL_SPECS,
  paginateLabel,
  type LabelDocument,
} from './label.js';
import { BackgroundPrintQueue } from './queue.js';
import {
  formatEscPosReceipt,
  formatReceiptHtml,
  formatReceiptText,
  labelDocumentsFromReceipt,
  layoutReceipt,
} from './receipt.js';
import {
  formatKampalaDate,
  formatKampalaTimestamp,
  groupThousands,
  toPrinterAscii,
  wrapText,
} from './text.js';
import { longDoseLabel, pilotReceipt, taxedReceipt } from './test-fixtures.js';
import {
  BrowserPrintTransport,
  MockPrinterTransport,
  RawBytesTransport,
  RoutingPrinterTransport,
  type PrinterTransport,
} from './transports.js';

describe('text helpers are locale- and ICU-independent', () => {
  it('groups integer UGX', () => {
    expect(groupThousands(0)).toBe('0');
    expect(groupThousands(999)).toBe('999');
    expect(groupThousands(1000)).toBe('1,000');
    expect(groupThousands(1234567)).toBe('1,234,567');
    expect(groupThousands(-2500)).toBe('-2,500');
  });

  it('formats dates in Africa/Kampala (UTC+3), including across midnight', () => {
    expect(formatKampalaDate('2026-11-28T09:15:00.000Z')).toBe('28/11/2026');
    expect(formatKampalaDate('2026-01-05T21:30:00.000Z')).toBe('06/01/2026'); // already tomorrow
    expect(formatKampalaTimestamp('2026-12-31T21:00:00.000Z')).toBe('01/01/2027 00:00');
    expect(formatKampalaDate('not a date')).toBe('not a date');
  });

  it('wraps without ever dropping text', () => {
    expect(wrapText('aaa bbb ccc', 7)).toEqual(['aaa bbb', 'ccc']);
    const long = wrapText('Supercalifragilisticexpialidocious', 10);
    expect(long.join('')).toBe('Supercalifragilisticexpialidocious');
    expect(long.every((l) => l.length <= 10)).toBe(true);
  });

  it('folds text to printer-safe ASCII', () => {
    expect(toPrinterAscii('Café Müller – 2×')).toBe('Cafe Muller - 2x');
    expect(toPrinterAscii('日本')).toBe('??');
  });
});

describe('identity on every document (PLAN §4.5, s.13(4)(a))', () => {
  it('prints pharmacy name and address on the receipt, every slip, and every label page', () => {
    const lay = layoutReceipt(pilotReceipt, { dose: 'tearOff' });
    expect(lay.slips).toHaveLength(2);
    for (const slip of lay.slips) {
      const t = slip.map((l) => l.text).join('\n');
      expect(t).toContain('TITANIUM FAMILY MEDICARE');
      expect(t).toContain('Masanafu, Sentema Road, Kampala');
    }
    for (const size of LABEL_SIZES) {
      for (const doc of [...labelDocumentsFromReceipt(pilotReceipt), longDoseLabel]) {
        for (const page of paginateLabel(doc, size)) {
          const t = page.map((l) => l.text).join('\n');
          expect(t).toContain('TITANIUM FAMILY MEDICARE');
          expect(t).toContain('Masanafu, Sentema Road, Kampala');
        }
      }
    }
  });

  it('prints the TIN only when it is set (null, empty and blank are all "not set")', () => {
    const unset: Array<string | null | undefined> = [null, undefined, '', '   '];
    for (const tin of unset) {
      const doc = { ...pilotReceipt, tin };
      expect(formatReceiptText(doc, { dose: 'tearOff' })).not.toMatch(/TIN/);
      expect(describeEscPos(formatEscPosReceipt(doc))).not.toMatch(/TIN/);
      expect(formatReceiptHtml(doc, { dose: 'tearOff' })).not.toMatch(/TIN/);
      for (const l of labelDocumentsFromReceipt(doc)) {
        expect(
          paginateLabel(l, '50x30')
            .flat()
            .map((x) => x.text)
            .join('\n'),
        ).not.toMatch(/TIN/);
        expect(formatLabelsHtml([l], '60x40')).not.toMatch(/TIN/);
      }
    }
    const set = { ...pilotReceipt, tin: '1000123456' };
    expect(formatReceiptText(set, { dose: 'tearOff' }).match(/TIN: 1000123456/g)).toHaveLength(3);
    for (const l of labelDocumentsFromReceipt(set)) {
      expect(
        paginateLabel(l, '50x30')
          .flat()
          .map((x) => x.text)
          .join('\n'),
      ).toContain('TIN: 1000123456');
      expect(formatLabelsHtml([l], '50x30')).toContain('TIN: 1000123456');
    }
  });

  it('never drops a pharmacy name or address however long, and wraps instead', () => {
    const doc: LabelDocument = {
      ...longDoseLabel,
      tradingName: 'The Very Long Trading Name Of A Community Pharmacy And Drug Shop Limited',
      address:
        'Plot 1234 Block 56, Some Extremely Long Road Name, Opposite The Big Market, Kampala',
    };
    for (const size of LABEL_SIZES) {
      for (const page of paginateLabel(doc, size)) {
        const text = page.map((l) => l.text).join(' ');
        for (const word of `${doc.tradingName.toUpperCase()} ${doc.address}`.split(' ')) {
          expect(text).toContain(word);
        }
        expect(page.length).toBeLessThanOrEqual(LABEL_SPECS[size].maxLines);
        expect(page.every((l) => l.text.length <= LABEL_SPECS[size].cols)).toBe(true);
      }
    }
  });
});

describe('labels never lose or clip clinical text', () => {
  const instructionsOf = (doc: LabelDocument, size: '50x30' | '60x40') =>
    paginateLabel(doc, size)
      .map((p) => p.map((l) => l.text).join(' '))
      .join(' ');

  it('keeps every word of the dose, in order, across continuation labels', () => {
    for (const size of LABEL_SIZES) {
      const text = instructionsOf(longDoseLabel, size);
      let at = 0;
      for (const w of longDoseLabel.instructions.split(' ')) {
        const idx = text.indexOf(w, at);
        expect(idx, `${w} missing on ${size}`).toBeGreaterThanOrEqual(at);
        at = idx + w.length;
      }
    }
  });

  it('keeps the dose in one piece when it fits on a continuation label', () => {
    const pages = paginateLabel(longDoseLabel, '50x30');
    expect(pages).toHaveLength(2);
    const where = pages.map((p) => p.some((l) => l.text.startsWith('Take 1 tablet')));
    expect(where).toEqual([false, true]);
    expect(pages[0]?.at(-1)?.text).toContain('continued on next label');
    expect(pages[1]?.at(-1)?.text).not.toContain('continued on next label');
  });

  it('splits only a dose longer than a whole label, still without losing a word', () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${String(i)}`);
    const doc = { ...longDoseLabel, instructions: words.join(' ') };
    const pages = paginateLabel(doc, '50x30');
    expect(pages.length).toBeGreaterThan(1);
    const text = pages.map((p) => p.map((l) => l.text).join(' ')).join(' ');
    for (const w of words) expect(text).toContain(`${w} `.trimEnd());
    for (const p of pages) expect(p.length).toBeLessThanOrEqual(LABEL_SPECS['50x30'].maxLines);
  });

  it('prints dispenser initials, or a write-in line when none is set', () => {
    const l = labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument;
    expect(
      paginateLabel(l, '50x30')
        .flat()
        .map((x) => x.text)
        .join('\n'),
    ).toContain('Dispensed by: EK');
    const blank = paginateLabel({ ...l, dispenserInitials: ' ' }, '50x30');
    expect(
      blank
        .flat()
        .map((x) => x.text)
        .join('\n'),
    ).toContain('Dispensed by: ____');
  });

  it('prints the standard warnings: default, chosen codes, in a fixed order, no duplicates', () => {
    expect(warningTexts(undefined, EN_MESSAGES)).toEqual(['Keep out of reach of children']);
    expect(warningTexts(['complete_course', 'shake_well', 'complete_course'], EN_MESSAGES)).toEqual(
      ['Shake well', 'Complete the course'],
    );
    const t = formatReceiptText(taxedReceipt, { dose: 'tearOff' });
    for (const w of ['Keep out of reach of children', 'Shake well', 'Complete the course']) {
      expect(t).toContain(`! ${w}`);
    }
  });

  it('omits the patient line when the patient is unknown', () => {
    const l = labelDocumentsFromReceipt(taxedReceipt)[0] as LabelDocument;
    expect(
      paginateLabel(l, '60x40')
        .flat()
        .map((x) => x.text)
        .join('\n'),
    ).not.toContain('Patient');
  });

  it('emits only printer-safe bytes (ASCII + control) even for accented names', () => {
    const l: LabelDocument = {
      ...(labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument),
      patientName: 'Nakató Zoë — 日本',
      itemName: 'Panadol® 500mg',
    };
    const bytes = formatEscPosLabel(l, '60x40');
    const described = describeEscPos(bytes);
    expect(described).toContain('Nakato Zoe - ??');
    // every text byte is 7-bit; control bytes are the known ESC/POS ones
    for (const b of bytes) expect(b).toBeLessThan(0x80);
  });

  it('ends labels with a form feed (or a cut for dual-mode printers)', () => {
    const l = labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument;
    expect(formatEscPosLabel(l, '50x30').at(-1)).toBe(0x0c);
    const cut = formatEscPosLabel(l, '50x30', { end: 'cut' });
    expect([...cut.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
  });
});

describe('receipt sections', () => {
  it('dose modes: list, tearOff and none', () => {
    const list = formatReceiptText(pilotReceipt, { dose: 'list' });
    expect(list).toContain('DOSAGE INSTRUCTIONS');
    expect(list).not.toContain('tear here');
    const tear = formatReceiptText(pilotReceipt, { dose: 'tearOff' });
    expect(tear).not.toContain('DOSAGE INSTRUCTIONS');
    expect(tear.match(/tear here/g)).toHaveLength(2);
    const none = formatReceiptText(pilotReceipt, { dose: 'none' });
    expect(none).not.toContain('Take 1 capsule');
    // default stays the compact list (the pre-M09 behaviour)
    expect(formatReceiptText(pilotReceipt)).toBe(list);
  });

  it('has no dose section or slip when nothing was given instructions', () => {
    const plain = { ...pilotReceipt, lines: pilotReceipt.lines.slice(2) };
    expect(layoutReceipt(plain, { dose: 'tearOff' }).slips).toHaveLength(0);
    expect(formatReceiptText(plain, { dose: 'tearOff' })).not.toContain('tear here');
  });

  it('keeps every line within the 42 columns of an 80 mm receipt', () => {
    for (const doc of [pilotReceipt, taxedReceipt]) {
      const lay = layoutReceipt(doc, { dose: 'tearOff' });
      for (const l of [...lay.body, ...lay.slips.flat()])
        expect(l.text.length).toBeLessThanOrEqual(42);
    }
  });

  it('starts ESC/POS with init and ends with feed and a partial cut', () => {
    const b = formatEscPosReceipt(pilotReceipt, { dose: 'tearOff' });
    expect([b[0], b[1]]).toEqual([0x1b, 0x40]);
    expect([...b.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
  });

  it('escapes HTML in names (a patient called <b>x</b> must not inject markup)', () => {
    const doc = { ...pilotReceipt, patientName: '<b>x</b> & "y"' };
    const html = formatReceiptHtml(doc, { dose: 'tearOff' });
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;');
    const lab = formatLabelsHtml(labelDocumentsFromReceipt(doc), '50x30');
    expect(lab).not.toContain('<b>x</b>');
  });

  it('sizes the HTML sheet to the label stock', () => {
    const docs = labelDocumentsFromReceipt(pilotReceipt);
    expect(formatLabelsHtml(docs, '50x30')).toContain('@page { size: 50mm 30mm; margin: 0; }');
    expect(formatLabelsHtml(docs, '60x40')).toContain('@page { size: 60mm 40mm; margin: 0; }');
    expect(formatLabelsHtml(docs, '50x30').match(/<section class="label"/g)).toHaveLength(2);
  });
});

describe('i18n catalogue', () => {
  it('falls back to English for an unknown locale and uses a registered one', () => {
    expect(resolveMessages('lg')).toBe(EN_MESSAGES);
    expect(resolveMessages(undefined)).toBe(EN_MESSAGES);
    const test: PrintMessages = {
      ...EN_MESSAGES,
      locale: 'xx',
      receipt: { ...EN_MESSAGES.receipt, total: 'SUM', thanks: 'Bye' },
    };
    registerPrintMessages(test);
    expect(resolveMessages('xx-UG')).toBe(test);
    const text = formatReceiptText(pilotReceipt, { messages: test });
    expect(text).toContain('SUM');
    expect(text).toContain('Bye');
    expect(text).not.toContain('Thank you');
  });
});

describe('background print queue never blocks the counter', () => {
  it('enqueue returns immediately and prints receipts and labels', async () => {
    const t = new MockPrinterTransport();
    const q = new BackgroundPrintQueue(t);
    const job = q.enqueue(pilotReceipt, { dose: 'tearOff' });
    expect(['queued', 'printing']).toContain(job.status); // returned before the print finished
    q.enqueueLabels(labelDocumentsFromReceipt(pilotReceipt), '50x30', pilotReceipt.receiptNumber);
    await q.idle();
    expect(t.printed).toHaveLength(1);
    expect(t.printed[0]?.options).toEqual({ dose: 'tearOff' });
    expect(t.labels).toHaveLength(1);
    expect(t.labels[0]?.docs).toHaveLength(2);
    expect(q.getRecentJobs().map((j) => j.status)).toEqual(['printed', 'printed']);
  });

  it('a throwing printer fails that job only; later jobs still print; retry works', async () => {
    const good = new MockPrinterTransport();
    let broken = true;
    const flaky: PrinterTransport = {
      kind: 'flaky',
      printReceipt: (d, o) =>
        broken ? Promise.reject(new Error('paper out')) : good.printReceipt(d, o),
      printLabels: (d, s) => good.printLabels(d, s),
    };
    const q = new BackgroundPrintQueue(flaky);
    const a = q.enqueue(pilotReceipt);
    q.enqueueLabels(labelDocumentsFromReceipt(pilotReceipt), '60x40', 'RCP-1');
    await q.idle();
    expect(a.status).toBe('failed');
    expect(a.error).toBe('paper out');
    expect(good.labels).toHaveLength(1);
    broken = false;
    q.retry(a.id);
    await q.idle();
    expect(a.status).toBe('printed');
    expect(a.error).toBeUndefined();
    expect(good.printed).toHaveLength(1);
  });

  it('a printer that never answers is failed after the timeout and does not stall the queue', async () => {
    const good = new MockPrinterTransport();
    const hung: PrinterTransport = {
      kind: 'hung',
      printReceipt: () => new Promise<void>(() => undefined),
      printLabels: (d, s) => good.printLabels(d, s),
    };
    const q = new BackgroundPrintQueue(hung, { timeoutMs: 20 });
    const a = q.enqueue(pilotReceipt);
    q.enqueueLabels(labelDocumentsFromReceipt(pilotReceipt), '50x30', 'RCP-1');
    await q.idle();
    expect(a.status).toBe('failed');
    expect(a.error).toMatch(/did not respond/);
    expect(good.labels).toHaveLength(1);
  });

  it('a formatting error is a failed job, not an exception at the counter', async () => {
    const q = new BackgroundPrintQueue({
      kind: 'bad',
      printReceipt: () => {
        throw new Error('boom');
      },
      printLabels: () => Promise.resolve(),
    });
    expect(() => q.enqueue(pilotReceipt)).not.toThrow();
    await q.idle();
    expect(q.getRecentJobs()[0]?.status).toBe('failed');
  });

  it('tells subscribers about each status change, and survives a broken subscriber', async () => {
    const q = new BackgroundPrintQueue(new MockPrinterTransport());
    const seen: string[] = [];
    const off = q.subscribe(() => seen.push(q.getRecentJobs()[0]?.status ?? '-'));
    q.subscribe(() => {
      throw new Error('broken screen');
    });
    q.enqueue(pilotReceipt);
    await q.idle();
    expect(seen).toContain('printing');
    expect(seen.at(-1)).toBe('printed');
    off();
    const n = seen.length;
    q.enqueue(pilotReceipt);
    await q.idle();
    expect(seen).toHaveLength(n);
  });

  it('retry ignores jobs that are still queued or unknown', async () => {
    const q = new BackgroundPrintQueue(new MockPrinterTransport());
    expect(q.retry('nope')).toBeNull();
    const j = q.enqueue(pilotReceipt);
    expect(q.retry(j.id)).toBeNull(); // still queued/printing
    await q.idle();
  });
});

describe('transports', () => {
  it('raw ESC/POS hands bytes to the device writer, labelled by target', async () => {
    const writes: Array<{ target: string; first: number }> = [];
    const t = new RawBytesTransport((bytes, target) => {
      writes.push({ target, first: bytes[0] ?? -1 });
      return Promise.resolve();
    });
    await t.printReceipt(pilotReceipt, { dose: 'tearOff' });
    await t.printLabels(labelDocumentsFromReceipt(pilotReceipt), '50x30');
    expect(writes).toEqual([
      { target: 'receipt', first: 0x1b },
      { target: 'label', first: 0x1b },
    ]);
  });

  it('browser print renders the HTML fallback for receipts and labels', async () => {
    const seen: Array<{ kind: string; html: string }> = [];
    const t = new BrowserPrintTransport((html, kind) => {
      seen.push({ kind, html });
      return Promise.resolve();
    });
    await t.printReceipt(pilotReceipt, { dose: 'tearOff' });
    await t.printLabels(labelDocumentsFromReceipt(pilotReceipt), '60x40');
    expect(seen.map((s) => s.kind)).toEqual(['receipt', 'label']);
    expect(seen[0]?.html).toContain('data-slip="1"');
    expect(seen[1]?.html).toContain('size: 60mm 40mm');
  });

  it('routing sends receipts and labels to different printers', async () => {
    const r = new MockPrinterTransport();
    const l = new MockPrinterTransport();
    const t = new RoutingPrinterTransport(r, l);
    await t.printReceipt(pilotReceipt);
    await t.printLabels(labelDocumentsFromReceipt(pilotReceipt), '50x30');
    expect([r.printed.length, r.labels.length, l.printed.length, l.labels.length]).toEqual([
      1, 0, 0, 1,
    ]);
  });
});

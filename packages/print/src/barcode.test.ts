import { describe, expect, it } from 'vitest';
import {
  ean13Modules,
  ean13Svg,
  formatBarcodeStickersHtml,
  formatEscPosBarcodeStickers,
  formatScanBookHtml,
  formatTsplBarcodeStickers,
  SCAN_BOOK_PER_PAGE,
  sortScanBook,
  type ScanBookEntry,
} from './barcode.js';
import { BackgroundPrintQueue } from './queue.js';
import {
  BrowserPrintTransport,
  FallbackTransport,
  MockPrinterTransport,
  RawBytesTransport,
} from './transports.js';

/** An EAN-13 with a correct check digit from 12 digits. */
function ean(body12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(body12[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body12}${String((10 - (sum % 10)) % 10)}`;
}

const L = [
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

/** An independent reader of the 95 modules, built from the L set alone (R = complement, G = reversed R). */
function decode(modules: string): string {
  const R = L.map((c) => [...c].map((b) => (b === '1' ? '0' : '1')).join(''));
  const G = R.map((c) => [...c].reverse().join(''));
  expect(modules).toHaveLength(95);
  expect(modules.slice(0, 3)).toBe('101');
  expect(modules.slice(45, 50)).toBe('01010');
  expect(modules.slice(92)).toBe('101');
  let parity = '';
  let digits = '';
  for (let i = 0; i < 6; i += 1) {
    const seven = modules.slice(3 + i * 7, 10 + i * 7);
    const l = L.indexOf(seven);
    if (l >= 0) {
      parity += 'L';
      digits += String(l);
    } else {
      parity += 'G';
      digits += String(G.indexOf(seven));
    }
  }
  for (let i = 0; i < 6; i += 1) digits += String(R.indexOf(modules.slice(50 + i * 7, 57 + i * 7)));
  return `${String(PARITY.indexOf(parity))}${digits}`;
}

describe('EAN-13 modules', () => {
  it('encodes and reads back every first digit, and any digit pattern', () => {
    for (let first = 0; first <= 9; first += 1) {
      const code = ean(`${String(first)}12345678901`.slice(0, 12));
      expect(decode(ean13Modules(code))).toBe(code);
    }
    for (const body of [
      '200000000000',
      '298765432109',
      '215000000001',
      '590123412345',
      '400638133393',
    ]) {
      expect(decode(ean13Modules(ean(body)))).toBe(ean(body));
    }
  });

  it('refuses a code whose check digit is wrong, so a mistyped code never prints', () => {
    expect(() => ean13Modules('4006381333932')).toThrow(/not a valid EAN-13/);
    expect(() => ean13Modules('12345')).toThrow();
    expect(() => ean13Modules('40063813339a1')).toThrow();
  });

  it('draws an svg with one rect per run of bars and the digits underneath', () => {
    const svg = ean13Svg(ean('200000000123'));
    expect(svg).toContain('<svg');
    expect(svg).toContain(
      'aria-label="2000000001236"'.replace('2000000001236', ean('200000000123')),
    );
    const bars = ean13Modules(ean('200000000123')).match(/1+/g) ?? [];
    expect((svg.match(/<rect /g) ?? []).length).toBe(bars.length);
    expect(ean13Svg(ean('200000000123'), { text: false })).not.toContain('<text');
  });
});

describe('barcode stickers', () => {
  const code = ean('200000000123');
  const docs = [{ name: 'Amoxyl 500 mg capsule', detail: 'Box of 100', code, copies: 3 }];

  it('TSPL: sends the name and the printer-drawn EAN-13 (12 digits) and the copies', () => {
    const text = new TextDecoder().decode(formatTsplBarcodeStickers(docs, '50x30'));
    expect(text).toContain('SIZE 50 mm,30 mm');
    expect(text).toContain('TEXT ');
    expect(text).toContain('"Amoxyl 500 mg capsule"');
    expect(text).toContain(`"EAN13",100,1,0,2,2,"${code.slice(0, 12)}"`);
    expect(text).toContain('PRINT 3,1');
    // The barcode sits inside the label: 95 modules x 2 dots from x, within 400 dots.
    const x = Number(/BARCODE (\d+),/.exec(text)?.[1]);
    expect(x + 190).toBeLessThanOrEqual(400);
    expect(x).toBeGreaterThan(0);
    const big = new TextDecoder().decode(formatTsplBarcodeStickers(docs, '60x40'));
    expect(big).toContain('SIZE 60 mm,40 mm');
    expect(big).toContain(`"EAN13",150,1,0,3,3,"${code.slice(0, 12)}"`);
    expect(Number(/BARCODE (\d+),/.exec(big)?.[1]) + 285).toBeLessThanOrEqual(480);
  });

  it('TSPL: cannot be broken by a quote or a backslash in the name, and refuses a bad code', () => {
    const text = new TextDecoder().decode(
      formatTsplBarcodeStickers([{ name: 'Say "hi" \\ now', code }], '50x30'),
    );
    expect(text).toContain('"Say \'hi\' / now"');
    expect(() =>
      formatTsplBarcodeStickers([{ name: 'X', code: '2000000001230' }], '50x30'),
    ).toThrow();
  });

  it('TSPL: a test-build stamp prints on the sticker, a production one does not', () => {
    const stamped = new TextDecoder().decode(
      formatTsplBarcodeStickers([{ name: 'X', code, stamp: 'TEST - NOT FOR SALE' }], '50x30'),
    );
    expect(stamped).toContain('TEST - NOT FOR SALE');
    expect(
      new TextDecoder().decode(formatTsplBarcodeStickers([{ name: 'X', code }], '50x30')),
    ).not.toContain('TEST');
  });

  it('ESC/POS: prints a native EAN-13 once per copy', () => {
    const bytes = formatEscPosBarcodeStickers([{ name: 'X', code, copies: 2 }], '50x30');
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    const needle = '1d6b430d' + [...code].map((c) => c.charCodeAt(0).toString(16)).join('');
    expect(hex.split(needle).length - 1).toBe(2);
  });

  it('browser fallback: one page per copy at the label size, with the bars', () => {
    const html = formatBarcodeStickersHtml(docs, '50x30');
    expect(html).toContain('@page { size: 50mm 30mm');
    expect(html.match(/class="sticker"/g)).toHaveLength(3);
    expect(html).toContain(`data-code="${code}"`);
    expect(html).toContain('<svg');
    expect(formatBarcodeStickersHtml([{ name: '<b>x</b>', code }], '60x40')).not.toContain(
      '<b>x</b>',
    );
  });
});

describe('barcode stickers through the print queue', () => {
  const code = ean('200000000123');

  it('prints on the mock path and on the browser path', async () => {
    const mock = new MockPrinterTransport();
    const q = new BackgroundPrintQueue(mock);
    q.enqueueStickers([{ name: 'A', code }], '50x30', 'Shelf stickers');
    await q.idle();
    expect(q.getRecentJobs()[0]).toMatchObject({
      kind: 'stickers',
      status: 'printed',
      receiptNumber: 'Shelf stickers',
    });
    expect(mock.stickers).toHaveLength(1);

    const html: string[] = [];
    const q2 = new BackgroundPrintQueue(
      new BrowserPrintTransport((h) => (html.push(h), Promise.resolve())),
    );
    q2.enqueueStickers([{ name: 'A', code }], '50x30');
    await q2.idle();
    expect(html[0]).toContain('class="sticker"');
  });

  it('sends TSPL to a TSPL label printer and ESC/POS to an ESC/POS one', async () => {
    const sent: Uint8Array[] = [];
    const tspl = new RawBytesTransport((b) => (sent.push(b), Promise.resolve()), {
      labelLanguage: 'tspl',
    });
    const escpos = new RawBytesTransport((b) => (sent.push(b), Promise.resolve()));
    await tspl.printBarcodeStickers([{ name: 'A', code }], '50x30');
    await escpos.printBarcodeStickers([{ name: 'A', code }], '50x30');
    expect(new TextDecoder().decode(sent[0])).toContain('BARCODE ');
    expect(new TextDecoder().decode(sent[1])).not.toContain('BARCODE ');
  });

  it('falls back to the browser when the printer fails, and fails clearly with no sticker path', async () => {
    const html: string[] = [];
    const broken = new RawBytesTransport(() => Promise.reject(new Error('printer off')), {
      labelLanguage: 'tspl',
    });
    const t = new FallbackTransport(
      broken,
      new BrowserPrintTransport((h) => (html.push(h), Promise.resolve())),
    );
    const q = new BackgroundPrintQueue(t);
    q.enqueueStickers([{ name: 'A', code }], '50x30');
    await q.idle();
    expect(q.getRecentJobs()[0]?.status).toBe('printed');
    expect(html).toHaveLength(1);

    const noPath = new BackgroundPrintQueue({
      kind: 'x',
      printReceipt: () => Promise.resolve(),
      printLabels: () => Promise.resolve(),
    });
    noPath.enqueueStickers([{ name: 'A', code }], '50x30');
    await noPath.idle();
    expect(noPath.getRecentJobs()[0]).toMatchObject({ status: 'failed' });
    expect(noPath.getRecentJobs()[0]?.error).toMatch(/cannot print barcode stickers/);
  });
});

describe('scan book', () => {
  const entries: ScanBookEntry[] = Array.from({ length: 80 }, (_, i) => ({
    name: `Item ${String.fromCharCode(65 + (i % 26))}${String(i).padStart(3, '0')}`,
    detail: 'Tablet',
    code: ean(`20${String(i).padStart(10, '0')}`),
  }));

  it('sorts by name and puts 36 on an A4 page, with the range and page count in each header', () => {
    expect(SCAN_BOOK_PER_PAGE).toBe(36);
    const html = formatScanBookHtml(entries, {
      pharmacyName: 'Titanium Family Medicare',
      printedOn: '02/12/2026',
    });
    expect(html).toContain('@page { size: A4 portrait');
    expect(html.match(/class="page"/g)).toHaveLength(3); // 80 products = 36 + 36 + 8
    expect(html).toContain('page 1 of 3');
    expect(html).toContain('page 3 of 3');
    expect(html).toContain('Titanium Family Medicare');
    expect(html).toContain('02/12/2026');
    expect(html.match(/class="cell"/g)).toHaveLength(80);
    for (const e of entries) expect(html).toContain(`data-code="${e.code}"`);
    const sorted = sortScanBook([...entries].reverse());
    expect(sorted.map((e) => e.name)).toEqual(
      [...entries]
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
    );
    expect(html.indexOf(sorted[0]?.code ?? '')).toBeLessThan(html.indexOf(sorted[79]?.code ?? ''));
  });

  it('escapes names, refuses a bad code, and still prints an empty book', () => {
    const code = ean('200000000123');
    expect(formatScanBookHtml([{ name: '<script>x</script>', code }])).not.toContain('<script>x');
    expect(() => formatScanBookHtml([{ name: 'X', code: '2000000001230' }])).toThrow();
    expect(formatScanBookHtml([])).toContain('page 1 of 1');
  });
});

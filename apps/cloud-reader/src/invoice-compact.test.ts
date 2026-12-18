import type { CloudInvoiceResponse } from '@dawa/cloud-reading';
import { describe, expect, it } from 'vitest';
import { readSettings } from './env.js';
import type { Env } from './env.js';
import { handleRequest } from './index.js';
import { COMPACT_COLUMNS, MAX_COMPACT_ROWS, parseCompactInvoice } from './invoice-compact.js';
import {
  freeReaderPromptFor,
  freeReaderPromptVersion,
  invoicePromptFor,
  parseInvoiceReply,
  promptVersionFor,
} from './invoice-read.js';
import {
  COMPACT_FIELDS,
  INVOICE_PROMPT,
  INVOICE_PROMPT_COMPACT,
  PROMPT_VERSION,
} from './prompts.js';
import { normalizeInvoicePage, toNumber } from './sanity.js';
import { JPEG, NOW, form, harness, post, vendor } from './test-helpers.js';

// Synthetic invoices only: invented names, batches and prices.
const PAGE = {
  supplier: 'Test Supplies Ltd',
  invoice_number: 'T-0001',
  invoice_date: '2026-11-30',
  total: 98000,
  lines: [
    {
      description: 'ALPHAZOL 500MG CAPS',
      pack: '10x10',
      qty: 5,
      free_qty: null,
      batch: 'ZZ2409',
      expiry: '2028-09',
      unit_price: 12000,
      amount: 60000,
    },
    {
      description: 'BETAMED SYRUP 100ML',
      pack: null,
      qty: 3,
      free_qty: 1,
      batch: null,
      expiry: null,
      unit_price: 8000,
      amount: 24000,
    },
    {
      description: 'GAMMA TABS 250MG',
      pack: '100s',
      qty: 2,
      free_qty: null,
      batch: 'Q-77/A',
      expiry: '2027-12',
      unit_price: 7000,
      amount: 14000,
    },
  ],
};

/** The compact text a model would write for a JSON page (synthetic data; `-` for null). */
function toCompact(p: typeof PAGE): string {
  const c = (v: unknown) => (v === null || v === undefined ? '-' : String(v));
  // The columns come from the SAME list the prompt is built from, in the prompt's order.
  const rows = p.lines.map((l) =>
    COMPACT_COLUMNS.map((name) => c((l as Record<string, unknown>)[name])).join('|'),
  );
  return [
    `supplier: ${p.supplier}`,
    `invoice_number: ${p.invoice_number}`,
    `invoice_date: ${c(p.invoice_date)}`,
    `total: ${c(p.total)}`,
    'rows:',
    ...rows,
    'end',
  ].join('\n');
}

const L = PAGE.lines as [
  (typeof PAGE.lines)[number],
  (typeof PAGE.lines)[number],
  (typeof PAGE.lines)[number],
];

const normalised = (text: string, format: 'json' | 'compact') => {
  const r = parseInvoiceReply(text, format);
  return r ? normalizeInvoicePage(r.answer, NOW) : null;
};

describe('compact column order and pack', () => {
  it('the prompt asks for the columns in the order the parser reads them', () => {
    const asked = COMPACT_FIELDS.map(([name]) => name);
    expect(asked).toEqual([...COMPACT_COLUMNS]);
    // The prompt names the columns, in that order, exactly as the JSON keys, joined by |.
    expect(INVOICE_PROMPT_COMPACT).toContain(`: ${asked.join('|')}.`);
    // ... and says what each holds (the JSON schema's types), pack included.
    expect(INVOICE_PROMPT_COMPACT).toContain('pack text, or -');
    // Every column the JSON prompt's schema names is a column here.
    for (const [name] of COMPACT_FIELDS) expect(INVOICE_PROMPT).toContain(`"${name}"`);
  });

  it('the example row in the prompt reads back with its pack in the pack field', () => {
    const from = INVOICE_PROMPT_COMPACT.indexOf('For example: ') + 'For example: '.length;
    const row = INVOICE_PROMPT_COMPACT.slice(
      from,
      INVOICE_PROMPT_COMPACT.indexOf('. Write a single'),
    );
    const r = parseCompactInvoice(`rows:\n${row}\nend`);
    expect(r?.badRows).toBe(0);
    const page = normalizeInvoicePage(r?.answer ?? {}, NOW);
    expect(page.lines[0]).toMatchObject({ packText: 'btl', qty: 5, batchNo: 'AB123' });
  });

  it('every pack value survives the round trip, and none is empty', () => {
    const viaCompact = normalised(toCompact(PAGE), 'compact');
    const packs = viaCompact?.lines.map((l) => l.packText);
    expect(packs).toEqual(['10x10', '', '100s']);
    expect(packs).toEqual(normalised(JSON.stringify(PAGE), 'json')?.lines.map((l) => l.packText));
  });
});

describe('compact invoice parser', () => {
  it('yields exactly what the JSON path yields for the same content', () => {
    const viaJson = normalised(JSON.stringify(PAGE), 'json');
    const viaCompact = normalised(toCompact(PAGE), 'compact');
    expect(viaCompact).not.toBeNull();
    expect(viaCompact).toEqual(viaJson);
  });

  it('is deep-equal for odd values too (bad numbers, bad dates, odd batch, empty page)', () => {
    const odd = {
      ...PAGE,
      invoice_date: null,
      total: null,
      lines: [
        { ...L[0], qty: 'x5', expiry: '2027-13' },
        { ...L[1], batch: 'Batch No. ab12', amount: 'UGX 24000' },
        { ...L[2], unit_price: 1, amount: 99999 },
      ],
    };
    expect(normalised(toCompact(odd as never), 'compact')).toEqual(
      normalised(JSON.stringify(odd), 'json'),
    );
    const empty = { ...PAGE, lines: [] };
    expect(normalised(toCompact(empty), 'compact')).toEqual(
      normalised(JSON.stringify(empty), 'json'),
    );
  });

  it('reads nulls: - and an empty field', () => {
    const r = parseCompactInvoice(
      'supplier: -\ninvoice_number: -\ninvoice_date: -\ntotal: -\nrows:\nA B|-|1||-|-|10|10\nend',
    );
    expect(r?.answer).toEqual({
      supplier: '',
      invoice_number: '',
      invoice_date: null,
      total: null,
      lines: [
        {
          description: 'A B',
          pack: null,
          qty: '1',
          free_qty: null,
          batch: null,
          expiry: null,
          unit_price: '10',
          amount: '10',
        },
      ],
    });
    expect(r?.badRows).toBe(0);
  });

  it('keeps a colon inside a header value', () => {
    const r = parseCompactInvoice('supplier: Test: Ltd\nrows:\nend');
    expect(r?.answer.supplier).toBe('Test: Ltd');
  });

  it('a pipe left in a description makes the row malformed: flagged, not guessed', () => {
    const text = toCompact(PAGE).replace('ALPHAZOL 500MG CAPS', 'ALPHAZOL | 500MG CAPS');
    const r = parseCompactInvoice(text);
    expect(r?.badRows).toBe(1);
    const page = normalizeInvoicePage(r?.answer ?? {}, NOW);
    expect(page.lines).toHaveLength(3);
    expect(page.lines[0]).toMatchObject({
      qty: 0,
      unitCost: 0,
      lineTotal: 0,
      arithmetic: 'mismatch',
    });
    expect(page.lines[0]?.uncertain).toEqual(
      expect.arrayContaining(['qty', 'unitCost', 'lineTotal']),
    );
    expect(page.lines[1]?.description).toBe('BETAMED SYRUP 100ML');
  });

  it('a Markdown-style row with leading and trailing pipes is read, not lost', () => {
    const md = toCompact(PAGE)
      .split('\n')
      .map((l, i) => (i >= 5 && l !== 'end' ? `| ${l.split('|').join(' | ')} |` : l))
      .join('\n');
    expect(normalised(md, 'compact')).toEqual(normalised(JSON.stringify(PAGE), 'json'));
  });

  it('a malformed row whose first field is empty still survives, amber and counted', () => {
    const r = parseCompactInvoice('rows:\n|ITEM|10s|2|\n||||||\n-|-|3|-|-|-|1|1\nend');
    expect(r?.badRows).toBeGreaterThanOrEqual(1);
    const page = normalizeInvoicePage(r?.answer ?? {}, NOW);
    expect(page.lines.some((l) => l.description === 'ITEM' && l.uncertain.includes('qty'))).toBe(
      true,
    );
    // The all-empty line is kept visible too (as its own text), never silently dropped.
    expect(page.lines.length).toBe(3);
  });

  it('separator and fence lines are not items', () => {
    const text = [
      'supplier: S',
      'rows:',
      '~~~',
      '|---|:---:|---|---|---|---|---|---|',
      '---|---|---|---|---|---|---|---',
      'A|-|1|-|-|-|1|1',
      '~~~',
      'end',
    ].join('\n');
    const r = parseCompactInvoice(text);
    expect(r?.badRows).toBe(0);
    expect((r?.answer.lines as unknown[]).length).toBe(1);
  });

  it('too few fields and non-numeric numbers are flagged, never a crash', () => {
    const r = parseCompactInvoice('rows:\nONLY|THREE|FIELDS\nDRUG|-|many|-|-|2027-99|ten|N/A\nend');
    expect(r?.badRows).toBe(1);
    const page = normalizeInvoicePage(r?.answer ?? {}, NOW);
    expect(page.lines).toHaveLength(2);
    expect(page.lines[1]?.uncertain).toEqual(
      expect.arrayContaining(['qty', 'unitCost', 'lineTotal', 'expiryDate']),
    );
  });

  it('a truncated reply (no closing end) is rejected like truncated JSON', () => {
    const text = toCompact(PAGE).replace(/\nend$/, '');
    expect(parseCompactInvoice(text)).toBeNull();
    expect(parseCompactInvoice(toCompact(PAGE).slice(0, 120))).toBeNull();
    expect(parseInvoiceReply(JSON.stringify(PAGE).slice(0, 100), 'json')).toBeNull();
  });

  it('ignores prose and a code fence around the block, and a repeated column-name line', () => {
    const text = `Here is the invoice:\n\`\`\`\n${toCompact(PAGE).replace('rows:\n', 'rows:\ndescription|pack|qty|free_qty|batch|expiry|unit_price|amount\n')}\n\`\`\`\nHope this helps!`;
    expect(normalised(text, 'compact')).toEqual(normalised(JSON.stringify(PAGE), 'json'));
  });

  it('rejects text with no rows block', () => {
    expect(parseCompactInvoice('I cannot read this image')).toBeNull();
    expect(parseCompactInvoice('')).toBeNull();
  });

  it('caps the rows and the reply size', () => {
    const many = Array.from(
      { length: MAX_COMPACT_ROWS + 50 },
      (_, i) => `D${String(i)}|-|1|-|-|-|1|1`,
    );
    const r = parseCompactInvoice(`rows:\n${many.join('\n')}\nend`);
    expect((r?.answer.lines as unknown[]).length).toBe(MAX_COMPACT_ROWS);
    expect(r?.badRows).toBe(50);
    expect(parseCompactInvoice(`rows:\n${'x'.repeat(200_000)}\nend`)).toBeNull();
  });

  it('survives hostile input quickly', () => {
    const t = Date.now();
    for (const s of [
      '|'.repeat(100_000),
      `rows:\n${'|'.repeat(50_000)}\nend`,
      `rows:\n${'a|'.repeat(500)}\n`.repeat(100) + 'end',
      `${'\n'.repeat(100_000)}rows:\nend`,
      `rows:${' '.repeat(100_000)}\nend`,
      '\u0000￿\r\r\n'.repeat(1000),
    ]) {
      expect(() => parseCompactInvoice(s)).not.toThrow();
    }
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('toNumber', () => {
  it('keeps the production behaviour: a comma is always a thousands separator', () => {
    expect(toNumber('1,5')).toBe(15);
    expect(toNumber('2,50')).toBe(250);
    expect(toNumber('1,500')).toBe(1500);
    expect(toNumber('12,345,678')).toBe(12345678);
    expect(toNumber('UGX 12,000')).toBe(12000);
    expect(toNumber('3.5')).toBe(3.5);
    expect(toNumber('x,5')).toBeNull();
  });
});

describe('invoice format config', () => {
  it('defaults to json; only the exact value switches', () => {
    expect(readSettings({}).invoiceFormat).toBe('json');
    expect(readSettings({ INVOICE_FORMAT: 'weird' }).invoiceFormat).toBe('json');
    expect(readSettings({ INVOICE_FORMAT: ' Compact ' }).invoiceFormat).toBe('compact');
  });

  it('picks the prompt and version per format', () => {
    expect(invoicePromptFor('json')).toBe(INVOICE_PROMPT);
    expect(invoicePromptFor('compact')).toBe(INVOICE_PROMPT_COMPACT);
    expect(promptVersionFor('invoice', 'json')).toBe(PROMPT_VERSION);
    expect(promptVersionFor('pack', 'compact')).toBe(PROMPT_VERSION);
    expect(promptVersionFor('invoice', 'compact')).not.toBe(PROMPT_VERSION);
  });

  it('keeps every instruction of the JSON prompt in the compact one', () => {
    for (const phrase of [
      'pharmaceutical supplier invoice from Uganda',
      'UGX',
      'skipping header, subtotal and total rows',
      'Copy batch numbers exactly',
      'Numbers without thousands separators',
      'YYYY-MM',
      'YYYY-MM-DD',
    ]) {
      expect(INVOICE_PROMPT_COMPACT).toContain(phrase);
    }
  });
});

describe('Worker with INVOICE_FORMAT', () => {
  const env = (over: Partial<Env> = {}): Env => ({
    LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
    ...over,
  });
  const run = async (over: Partial<Env>, reply: (n: number) => string) => {
    const h = harness();
    h.script((_r, n) => ({ ok: true, text: reply(n), latencyMs: 1 }));
    const res = await handleRequest(
      await post('/v1/read/invoice', form({ images: [JPEG, JPEG] })),
      env(over),
      h.deps,
    );
    return { h, res, body: (await res.json()) as CloudInvoiceResponse };
  };

  it('default: the JSON prompt with the pack note, thinking left to the model', async () => {
    const { h, body } = await run({}, () => JSON.stringify(PAGE));
    expect(
      h.calls.every((c) => c.prompt === freeReaderPromptFor('json') && !c.disableThinking),
    ).toBe(true);
    expect(body.meta.promptVersion).toBe(freeReaderPromptVersion('json'));
  });

  it('compact: same response body as JSON, different request', async () => {
    const json = await run({}, () => JSON.stringify(PAGE));
    const compact = await run({ INVOICE_FORMAT: 'compact' }, () => toCompact(PAGE));
    expect(compact.h.calls.every((c) => c.prompt === freeReaderPromptFor('compact'))).toBe(true);
    expect(compact.body.meta.promptVersion).toBe(freeReaderPromptVersion('compact'));
    const strip = ({ meta: _m, ...rest }: CloudInvoiceResponse) => rest;
    expect(strip(compact.body)).toEqual(strip(json.body));
  });

  it('a malformed compact row adds a note; an unusable page is a failed page', async () => {
    const bad = toCompact(PAGE).replace('BETAMED SYRUP 100ML|', 'BETA | MED|');
    const r = await run({ INVOICE_FORMAT: 'compact' }, (n) =>
      n === 0 ? bad : 'sorry, no table here',
    );
    expect(r.res.status).toBe(200);
    expect(r.body.failedPages).toEqual([1]);
    expect(r.body.notes.some((n) => n.includes('could not be read cleanly'))).toBe(true);
  });

  it('a cut-off compact answer (max_tokens) is a provider error like JSON', async () => {
    const h = harness();
    h.script(() => ({ ok: false, kind: 'error', message: 'The answer was cut off', latencyMs: 1 }));
    const res = await handleRequest(
      await post('/v1/read/invoice', form({})),
      env({ INVOICE_FORMAT: 'compact' }),
      h.deps,
    );
    expect(res.status).toBe(502);
  });
});

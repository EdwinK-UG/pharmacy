import { describe, expect, it } from 'vitest';
import type { CloudMatchLine } from '@dawa/cloud-reading';
import { applyReview, matchPromptFor, parseMatch, parseReview, reviewPromptFor } from './max.js';
import { parseMatchBody } from './max-routes.js';
import { normalizeInvoicePage } from './sanity.js';
import { NOW } from './test-helpers.js';

const line = (over: Record<string, unknown> = {}) => ({
  description: 'AMOXICILLIN 500MG CAPS',
  pack: '10x10',
  qty: 5,
  free_qty: null,
  batch: 'AMX2409',
  expiry: '2028-09',
  unit_price: 12000,
  amount: 60000,
  ...over,
});
const page = (lines: Record<string, unknown>[]) => ({
  supplier: 'S1 Pharma Ltd',
  invoice_number: 'INV-1',
  invoice_date: '2026-11-30',
  total: null,
  lines,
});
const norm = (p: Record<string, unknown>) => normalizeInvoicePage(p, NOW);

describe('cloud reading Max: the check of a page', () => {
  it('puts the first read in the prompt', () => {
    const p = reviewPromptFor(page([line()]));
    expect(p).toContain('"AMOXICILLIN 500MG CAPS"');
    expect(p).toContain('"changes"');
  });

  it('reads the check answer, and refuses one with no page', () => {
    const r = parseReview(
      JSON.stringify({
        page: page([line()]),
        changes: [{ line: 1, field: 'qty', reason: 'photo says 50' }],
      }),
    );
    expect(r?.changes).toEqual([{ line: 1, field: 'qty', reason: 'photo says 50' }]);
    expect(parseReview('{"changes": []}')).toBeNull();
    expect(parseReview('not json')).toBeNull();
  });

  it('marks every value the check changed, with its reason, and leaves the rest alone', () => {
    const first = norm(page([line(), line({ description: 'ORS', qty: 2, amount: 24000 })]));
    const reviewed = norm(
      page([
        line({ qty: 50, amount: 600000 }),
        line({ description: 'ORS', qty: 2, amount: 24000 }),
      ]),
    );
    const out = applyReview(first, reviewed, [{ line: 1, field: 'qty', reason: 'photo says 50' }]);
    expect(out.page.lines[0]?.qty).toBe(50);
    expect(out.page.lines[0]?.uncertain).toEqual(expect.arrayContaining(['qty', 'lineTotal']));
    expect(out.page.lines[0]?.reviewNotes?.[0]).toBe('quantity "5" → "50" (photo says 50)');
    expect(out.page.lines[1]?.reviewNotes).toBeUndefined();
    expect(out.changed).toBe(2);
  });

  it('marks a line the check added, a value it calls unclear, and says when lines were removed', () => {
    const first = norm(page([line(), line({ description: 'TOTAL', qty: null })]));
    const reviewed = norm(page([line()]));
    const out = applyReview(first, reviewed, [{ line: 1, field: 'batch', reason: 'unclear' }]);
    expect(out.page.lines[0]?.uncertain).toContain('batchNo');
    expect(out.page.lines[0]?.reviewNotes).toEqual(['batch is unclear on the photo']);
    expect(out.notes[0]).toContain('removed 1 line');

    const added = applyReview(
      norm(page([line()])),
      norm(page([line(), line({ description: 'ORS' })])),
      [],
    );
    expect(added.page.lines[1]?.reviewNotes).toEqual(['Added by the check']);
    expect(added.page.lines[1]?.uncertain.length).toBeGreaterThan(5);
  });

  it('marks every header value the check changed, with its reason, so a new total is never silent', () => {
    const first = norm({ ...page([line()]), total: 60000 });
    const reviewed = norm({
      ...page([line()]),
      supplier: 'S1 Pharma Limited',
      invoice_number: 'INV-7',
      invoice_date: '2026-11-03',
      total: 66000,
    });
    const out = applyReview(first, reviewed, [
      { line: 0, field: 'total', reason: 'photo says 66,000' },
      { line: 0, field: 'invoice_number', reason: 'the 1 is a 7' },
    ]);
    expect(out.page.header.uncertain).toEqual(['supplier', 'invoiceNo', 'invoiceDate', 'total']);
    expect(out.page.header.reviewNotes).toEqual([
      'supplier "S1 Pharma Ltd" → "S1 Pharma Limited"',
      'invoice number "INV-1" → "INV-7" (the 1 is a 7)',
      'invoice date "2026-11-30" → "2026-11-03"',
      'invoice total "60000" → "66000" (photo says 66,000)',
    ]);
    expect(out.changed).toBe(4);

    // Unchanged header: nothing marked. A header value the check calls unclear is marked.
    const same = applyReview(first, first, [{ line: 0, field: 'invoice_date', reason: 'unclear' }]);
    expect(same.page.header.uncertain).toEqual(['invoiceDate']);
    expect(same.page.header.reviewNotes).toEqual(['invoice date is unclear on the photo']);
    expect(applyReview(first, first, []).page.header.uncertain).toBeUndefined();
  });

  it('keeps header changes with line 0 (or none) from the check answer', () => {
    const r = parseReview(
      JSON.stringify({
        page: page([line()]),
        changes: [
          { field: 'total', reason: 'photo says 66,000' },
          { line: 0, field: 'qty', reason: 'not a header field, no line' },
        ],
      }),
    );
    expect(r?.changes).toEqual([{ line: 0, field: 'total', reason: 'photo says 66,000' }]);
  });
});

describe('cloud reading Max: the product match', () => {
  const lines: CloudMatchLine[] = [
    {
      line: 1,
      description: 'AMOXIL 500MG CAPS',
      packText: '10x10',
      candidates: [
        { id: 'p1', name: 'Amoxicillin', strength: '500 mg', form: 'capsule' },
        { id: 'p2', name: 'Amoxicillin', strength: '250 mg', form: 'capsule' },
      ],
    },
    { line: 2, description: 'ORS', packText: '', candidates: [{ id: 'p9', name: 'Zinc' }] },
  ];

  it('sends the lines and their candidates, and asks for ids only', () => {
    const p = matchPromptFor(lines);
    expect(p).toContain('"p2"');
    expect(p).toContain('null');
  });

  it("keeps a pick only when it is one of that line's own candidates", () => {
    const picks = parseMatch(
      JSON.stringify({
        picks: [
          { line: 1, pick: 'p1', reason: 'same strength' },
          { line: 2, pick: 'p1', reason: 'invented' },
          { line: 3, pick: 'p9', reason: 'no such line' },
        ],
      }),
      lines,
    );
    expect(picks).toEqual([
      { line: 1, pick: 'p1', reason: 'same strength' },
      { line: 2, pick: null, reason: 'The answer was not one of the products offered.' },
    ]);
    expect(parseMatch('{}', lines)).toBeNull();
  });

  it('checks and trims the request the app sends', () => {
    const good = {
      licence: '{}',
      session: 'sess-abcdef123',
      lines: [
        {
          line: 1,
          description: ' AMOXIL\n500MG ',
          packText: '10x10',
          candidates: [{ id: 'p1', name: 'Amoxicillin', packs: ['Box of 100'], price: 5 }],
        },
        { line: 2, description: 'NO CANDIDATES', packText: '', candidates: [] },
      ],
    };
    const r = parseMatchBody(good);
    expect(typeof r).toBe('object');
    if (typeof r === 'object') {
      expect(r.lines).toEqual([
        {
          line: 1,
          description: 'AMOXIL 500MG',
          packText: '10x10',
          candidates: [{ id: 'p1', name: 'Amoxicillin', packs: ['Box of 100'] }],
        },
      ]);
    }
    expect(parseMatchBody({ ...good, session: 'x' })).toBe('No read session was sent');
    expect(
      parseMatchBody({
        ...good,
        lines: [{ ...good.lines[0], candidates: Array(6).fill({ id: 'a', name: 'b' }) }],
      }),
    ).toContain('At most 5');
    expect(parseMatchBody({ ...good, lines: [good.lines[1]] })).toContain('No line has');
  });
});

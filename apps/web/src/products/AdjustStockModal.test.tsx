import { readStockSpeech, resolveStockLine } from '../label-capture/stock-speech.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { StockAdjustmentForm } from './AdjustStockModal.js';

it('shows the open count, its units, expiry and differences, and requires a reason', () => {
  const html = renderToStaticMarkup(
    <StockAdjustmentForm
      info={{
        productId: 'p-fixture',
        name: 'Cedar Test Tablets',
        medicine: true,
        unit: 'tablets',
        batches: [
          { id: 'b-fixture', number: 'B-01', expiry: '2099-01-31', qty: 5, downOnly: true },
        ],
      }}
      busy={false}
      onSave={() => undefined}
    />,
  );
  expect(html).toContain('Count in tablets');
  expect(html).toContain('B-01');
  expect(html).toContain('On hand 5');
  expect(html).toContain('Reduce only');
  expect(html).toContain('value="5"');
  expect(html).toContain('max="5"');
  expect(html).toContain('Total change: 0');
  expect(html).toContain('Reason (required)');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save adjustment/);
});

it('asks for a fresh count of the review batch, including when the ledger is negative', () => {
  const html = renderToStaticMarkup(
    <StockAdjustmentForm
      info={{
        productId: 'p-fixture',
        name: 'Cedar Test Tablets',
        medicine: true,
        unit: 'tablets',
        batches: [
          { id: 'b-fixture', number: 'B-01', expiry: '2099-01-31', qty: -2, downOnly: false },
        ],
      }}
      review={{
        productId: 'p-fixture',
        productName: 'Cedar Test Tablets',
        batchId: 'b-fixture',
        batchIds: ['b-fixture'],
        batchNo: 'B-01',
        observedQtyBase: 4,
        ledgerQtyBase: -2,
        activity: [],
        token: 'fixture',
      }}
      busy={false}
      onSave={() => undefined}
    />,
  );
  expect(html).toContain('Ledger balance -2');
  expect(html).toMatch(/<input[^>]*aria-label="Counted quantity for batch B-01"[^>]*value=""/);
  expect(html).not.toContain('Add found batch');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Confirm shelf count/);
});

it('uses only an exact spoken lot and refuses a stale product or pack', () => {
  const units = [
    { level: 'piece', name: 'Tablet', baseQty: 1 },
    { level: 'box', name: 'Box', baseQty: 100 },
  ];
  const product = {
    id: 'a',
    name: 'Paracetamol',
    form: 'tablet',
    strength: '500 mg',
    barcodes: [],
    units,
  };
  const phrase =
    'paracetamol five hundred milligrams three boxes and ten loose tablets batch p four eight expiry december twenty twenty eight';
  const reading = resolveStockLine(readStockSpeech(phrase, [product]), 'a');
  if (!reading) throw new Error('Expected catalogue match');
  const render = (strength = '500 mg', size = 100, batch = 'P48') =>
    renderToStaticMarkup(
      <StockAdjustmentForm
        busy={false}
        onSave={() => undefined}
        spoken={reading}
        info={{
          productId: 'a',
          name: 'Paracetamol',
          identity: { brand: 'Paracetamol', strength, form: 'tablet' },
          medicine: true,
          unit: 'Tablet',
          packs: [{ level: 'box', name: 'Box', base_qty: size }],
          batches: [
            { id: 'one', number: batch, expiry: '2028-12-31', qty: 52, downOnly: false },
            { id: 'two', number: 'Q81', expiry: '2030-12-31', qty: 7, downOnly: false },
          ],
        }}
      />,
    );
  expect(render()).toContain('value="310"');
  expect(render()).toContain('value="7"');
  expect(render('250 mg')).not.toContain('value="310"');
  expect(render('500 mg', 24)).not.toContain('value="310"');
  expect(render('500 mg', 100, 'P-48')).toContain('Count not applied');
  expect(render('500 mg', 100, 'R31')).toContain('Use as found batch');
});

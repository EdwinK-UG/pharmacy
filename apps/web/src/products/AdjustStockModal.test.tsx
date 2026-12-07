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

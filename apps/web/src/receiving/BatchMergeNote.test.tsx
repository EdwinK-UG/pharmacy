import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BatchMergeNote } from './BatchMergeNote.js';
import type { PlanLine } from './batch-merge-plan.js';

const existing = {
  id: 'b1',
  productId: 'p1',
  batchNo: 'AB12',
  expiryDate: '2028-06-30',
  status: 'available' as const,
  batchAuto: false,
};
const render = (step: PlanLine | undefined) =>
  renderToStaticMarkup(
    <BatchMergeNote
      step={step}
      index={2}
      batchNo="ab 12"
      invoiceExpiry="2028-07-31"
      onChoose={() => undefined}
      onCorrectExpiry={() => undefined}
    />,
  );

describe('BatchMergeNote', () => {
  it('shows nothing for a new batch', () => {
    expect(render({ rowKey: 'r', action: 'new' })).toBe('');
    expect(render(undefined)).toBe('');
  });

  it('says the receipt adds to the batch already in stock', () => {
    const html = render({ rowKey: 'r', action: 'existing', existing, expiryChanged: false });
    expect(html).toContain('Adds to the batch already in stock');
  });

  it('asks about a different expiry with the three choices, in amber', () => {
    const html = render({ rowKey: 'r', action: 'ask', reason: 'expiry', existing });
    expect(html).toContain('border-amber-500');
    expect(html).toContain('already in stock with expiry 2028-06-30');
    expect(html).toContain('this line says 2028-07-31');
    expect(html).toContain('grn-line-merge-existing-2');
    expect(html).toContain('grn-line-merge-correct-2');
    expect(html).toContain('grn-line-merge-separate-2');
  });

  it('a batch that cannot be added to offers only a separate batch', () => {
    const html = render({
      rowKey: 'r',
      action: 'ask',
      reason: 'status',
      existing: { ...existing, status: 'recalled' },
    });
    expect(html).toContain('is recalled');
    expect(html).not.toContain('grn-line-merge-existing-2');
    expect(html).toContain('grn-line-merge-separate-2');
  });
});

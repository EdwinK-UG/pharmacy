import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DraftInvoiceLine } from '@dawa/ingest';
import { QuickAddProductModal } from '../components/QuickAddProductModal.js';
import {
  buildQuickAddPrefill,
  matchPatchForNewProduct,
  savedFromQuickAdd,
} from './quick-add-prefill.js';

const line = (over: Partial<DraftInvoiceLine> = {}): DraftInvoiceLine => ({
  rowId: 'row-1',
  lineIndex: 0,
  description: 'AMOXYL 500MG CAPS',
  packText: '10x10',
  packBaseQty: 100,
  batchNo: 'B1',
  expiryDate: '2028-08-31',
  invoicedQty: 1,
  receivedQty: 1,
  freeQty: 0,
  unitCostUgx: 18_500,
  lineTotalUgx: 18_500,
  verified: false,
  ...over,
});

describe('buildQuickAddPrefill', () => {
  it('suggests the name, pack and barcode the invoice line already has', () => {
    expect(buildQuickAddPrefill(line({ gtin: ' 6161100123456 ' }))).toEqual({
      brandName: 'AMOXYL 500MG CAPS',
      packBaseQty: 100,
      barcode: '6161100123456',
    });
  });

  it('tidies the description and leaves out what the line does not say', () => {
    expect(
      buildQuickAddPrefill(line({ description: '  Cough   Syrup \n 100ml ', packBaseQty: 1 })),
    ).toEqual({ brandName: 'Cough Syrup 100ml' });
    expect(buildQuickAddPrefill(line({ description: '   ', packBaseQty: 0, gtin: '' }))).toEqual(
      {},
    );
  });

  it('never carries clinical or price data', () => {
    const keys = Object.keys(buildQuickAddPrefill(line({ gtin: '6161100123456' })));
    expect(keys.sort()).toEqual(['barcode', 'brandName', 'packBaseQty']);
  });
});

describe('matching a line to the product just created', () => {
  const input = {
    units: [
      { level: 'tablet', name: 'tablet', baseQty: 1, sellPriceUgx: 25, splittable: true },
      { level: 'pack', name: 'Pack (100)', baseQty: 100, sellPriceUgx: 2500, splittable: true },
    ],
  };

  it('matches the line to the new product at the unit level equal to its pack', () => {
    expect(matchPatchForNewProduct(line(), savedFromQuickAdd('prod-new', input))).toEqual({
      matchedProductId: 'prod-new',
      matchedUnitLevel: 'pack',
      matchSource: 'manual',
    });
  });

  it('falls back to the first unit level when the user changed the pack size', () => {
    expect(
      matchPatchForNewProduct(line({ packBaseQty: 30 }), savedFromQuickAdd('prod-new', input)),
    ).toMatchObject({ matchedProductId: 'prod-new', matchedUnitLevel: 'tablet' });
  });
});

describe('QuickAddProductModal prefill', () => {
  const noop = () => undefined;
  const html = (prefill?: Parameters<typeof QuickAddProductModal>[0]['prefill']) =>
    renderToStaticMarkup(
      <QuickAddProductModal
        open
        onClose={noop}
        onSave={() => Promise.resolve()}
        {...(prefill ? { prefill } : {})}
      />,
    );

  it('starts the form from the suggestion, leaving generic, strength and price for the user', () => {
    const out = html(buildQuickAddPrefill(line({ gtin: '6161100123456' })));
    expect(out).toContain('value="AMOXYL 500MG CAPS"');
    expect(out).toContain('value="100"');
    expect(out).toContain('value="6161100123456"');
    // the generic stays "— Select Generic —" and the price/strength stay empty
    expect(out).toContain('<option value="" selected="">— Select Generic —</option>');
    expect(out).toMatch(/data-testid="qa-price"[^>]*value=""/);
    expect(out).toMatch(/data-testid="qa-strength"[^>]*value=""/);
  });

  it('is unchanged without a prefill', () => {
    const out = html();
    expect(out).toMatch(/data-testid="qa-brand"[^>]*value=""/);
    expect(out).toContain('value="10"');
  });

  it('fills in a strip of 10, which a pack of 100 takes (ADR-032)', () => {
    const out = html(buildQuickAddPrefill(line()));
    expect(out).toMatch(/data-testid="qa-strip-qty"[^>]*value="10"/);
    expect(out).toContain('A strip lets the counter sell and count loose strips.');
  });

  it('says a pack of 10 is one strip, so the default adds no separate strip', () => {
    const out = html();
    expect(out).toMatch(/data-testid="qa-strip-qty"[^>]*value="10"/);
    expect(out).toContain('This pack is one strip, so no separate strip is added.');
  });
});

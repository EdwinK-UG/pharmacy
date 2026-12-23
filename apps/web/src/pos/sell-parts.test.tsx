import { calculateTenderSummary, ugx, type TenderPaymentLine } from '@dawa/core';
import type { BackgroundPrintQueue, PrintJobStatus } from '@dawa/print';
import type { SearchHit } from '@dawa/search';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CartLineRow, type CartLineActions } from './CartLineRow.js';
import { CartTotalsBar } from './CartTotalsBar.js';
import { PrintStatusBar } from './PrintStatusBar.js';
import { reprintLastSale } from './reprint.js';
import type { CartLine, PosProductRecord } from './RetailPos.js';
import { SearchResultsList } from './SearchResultsList.js';
import { TenderDialog } from './TenderDialog.js';

/** The Sell screen's parts (review T5): what each shows the cashier, rendered on their own. */

const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'");

const product = (over: Partial<PosProductRecord> & { id: string }): PosProductRecord => ({
  brandName: 'Panadol',
  genericId: 'gen-paracetamol',
  genericName: 'Paracetamol',
  synonyms: [],
  strengthValue: '500',
  strengthUnit: 'mg',
  dosageForm: 'tablet',
  regClass: 'OTC',
  units: [
    { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 25_000, splittable: true },
    { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
  ],
  barcodes: [],
  batches: [],
  totalSellableBase: 1200,
  ...over,
});

const hit = (productId: string): SearchHit => ({ productId }) as SearchHit;

describe('SearchResultsList', () => {
  const panadol = product({ id: 'p1' });
  const gone = product({ id: 'p2', brandName: 'Calpol', totalSellableBase: 0 });
  const productsById = new Map([
    [panadol.id, panadol],
    [gone.id, gone],
  ]);
  const html = renderToStaticMarkup(
    <SearchResultsList
      hits={[hit('p1'), hit('p2'), hit('not-loaded')]}
      selectedIdx={1}
      productsById={productsById}
      onPick={noop}
      onSuggest={noop}
    />,
  );

  it('says the stock in the smallest unit and what the price is for (review R3-S8)', () => {
    expect(text(html)).toContain('1,200 tablets in stock');
    expect(text(html)).toContain('UGX 25,000 / box (100)');
    expect(text(html)).not.toMatch(/base in stock/);
  });

  it('an out-of-stock result says so and offers an alternative', () => {
    expect(text(html)).toContain('Out of stock');
    expect(html.match(/Suggest alternative/g)).toHaveLength(1);
  });

  it('marks the selected result, and skips a hit whose product is not loaded', () => {
    expect(html.match(/<li /g)).toHaveLength(2);
    expect(html.match(/data-selected="true"/g)).toHaveLength(1);
    expect(html.indexOf('data-selected="true"')).toBeGreaterThan(html.indexOf('Panadol'));
  });

  it('shows the price of the unit a pick adds: the strip by default, the pack if the owner chose it (ADR-032)', () => {
    const striped = product({
      id: 'p3',
      units: [
        { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 25_000, splittable: true },
        { level: 'strip', name: 'Strip (10)', baseQty: 10, sellPriceUgx: 2_500, splittable: true },
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
      ],
    });
    const list = (choice?: 'strip' | 'pack') =>
      text(
        renderToStaticMarkup(
          <SearchResultsList
            hits={[hit('p3')]}
            selectedIdx={0}
            productsById={new Map([[striped.id, striped]])}
            {...(choice ? { saleUnitChoice: choice } : {})}
            onPick={noop}
            onSuggest={noop}
          />,
        ),
      );
    expect(list()).toContain('UGX 2,500 / strip (10)');
    expect(list('pack')).toContain('UGX 25,000 / box (100)');
  });
});

describe('CartLineRow', () => {
  const line: CartLine = {
    lineKey: 'k1',
    productId: 'p1',
    brandName: 'Panadol',
    strengthLabel: '500mg',
    dosageForm: 'tablet',
    unitLevel: 'box',
    unitName: 'Box (100)',
    unitBaseQty: 100,
    unitPriceUgx: 25_000,
    qty: 2,
    discountUgx: 0,
    batchId: 'b1',
    batchNo: 'B-001',
    expiryDate: '2028-06-30',
    costBaseUgx: 150,
    dosageShorthand: '',
    labelInstructions: null,
    unallocatedNegative: false,
    requestUnitLevel: 'box',
  };
  const actions = new Proxy({} as CartLineActions, { get: () => noop });
  const render = (over: Partial<Parameters<typeof CartLineRow>[0]> = {}) =>
    renderToStaticMarkup(
      <CartLineRow
        line={line}
        idx={0}
        selected={false}
        open={false}
        phone={false}
        setQtyShown={false}
        newPriceUgx={null}
        newPriceUnit={null}
        actions={actions}
        {...over}
      />,
    );

  it('shows the line with its batch and expiry, and no price note when the price is unchanged', () => {
    const html = render();
    expect(text(html)).toContain('Panadol');
    expect(text(html)).toContain('Batch: B-001');
    expect(text(html)).toContain('Exp 06/2028');
    expect(html).not.toContain('cart-line-price-change');
  });

  it('a price changed since the cart was quoted is shown, with one tap to take it (review R3-N9)', () => {
    const html = render({ newPriceUgx: 27_500, newPriceUnit: 'Box (100)' });
    expect(html).toContain('data-testid="cart-line-price-change"');
    expect(text(html)).toContain('Price changed to UGX 27,500 / box (100)');
    expect(html).toContain('data-testid="cart-line-use-new-price"');
    expect(text(html)).toContain('Use new price');
  });

  it('the selected line is marked, and the quantity buttons are labelled', () => {
    const html = render({ selected: true });
    expect(html).toContain('data-selected="true"');
    expect(html).toContain('aria-label="Decrease quantity"');
    expect(html).toContain('aria-label="Increase quantity"');
  });
});

describe('CartTotalsBar', () => {
  it('shows the total in whole UGX, and both pay buttons follow `disabled`', () => {
    const on = renderToStaticMarkup(
      <CartTotalsBar netTotalUgx={57_500} disabled={false} onExactCash={noop} onTender={noop} />,
    );
    expect(text(on)).toContain('UGX 57,500');
    expect(on).not.toMatch(/disabled=""/);
    const off = renderToStaticMarkup(
      <CartTotalsBar netTotalUgx={0} disabled onExactCash={noop} onTender={noop} />,
    );
    expect(off.match(/disabled=""/g)).toHaveLength(2);
  });
});

describe('PrintStatusBar', () => {
  const queue = { subscribe: () => noop, retry: noop } as unknown as BackgroundPrintQueue;
  const job = (over: Partial<PrintJobStatus>): PrintJobStatus => ({
    id: 'j1',
    kind: 'receipt',
    receiptNumber: 'R-0001',
    status: 'printed',
    ...over,
  });

  it('shows the receipt and label status', () => {
    const html = renderToStaticMarkup(
      <PrintStatusBar
        jobs={{
          saleId: 'sale-1',
          receipt: job({}),
          labels: job({ id: 'j2', kind: 'labels', status: 'queued' }),
        }}
        queue={queue}
        onReprint={() => Promise.resolve()}
      />,
    );
    expect(text(html)).toContain('Receipt R-0001: printed');
    expect(text(html)).toContain('Labels: queued');
    expect(html).not.toContain('print-error');
  });

  it('in the Android shell, says what was only shown and what went to a printer', () => {
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    try {
      const html = renderToStaticMarkup(
        <PrintStatusBar
          jobs={{
            saleId: 'sale-1',
            receipt: job({ onScreen: true }),
            labels: job({ kind: 'labels' }),
          }}
          queue={queue}
          onReprint={() => Promise.resolve()}
        />,
      );
      expect(text(html)).toContain('Receipt R-0001: preview only');
      expect(text(html)).toContain('Labels: sent to the printer');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['queued', 'printed'],
    ['printing', 'printed'],
    ['printed', 'printing'],
    ['printed', 'failed'],
  ] as const)(
    'on a phone, Reprint waits for the printer (receipt %s, labels %s)',
    (receipt, labels) => {
      const button = (html: string) => /<button[^>]*print-reprint[^>]*>/.exec(html)?.[0] ?? '';
      const bar = () =>
        button(
          renderToStaticMarkup(
            <PrintStatusBar
              jobs={{
                saleId: 'sale-1',
                receipt: job({ status: receipt }),
                labels: job({ id: 'j2', kind: 'labels', status: labels }),
              }}
              queue={queue}
              onReprint={() => Promise.resolve()}
            />,
          ),
        );
      // As before in Chrome and on Windows.
      expect(bar()).not.toContain('disabled=""');
      vi.stubGlobal('navigator', { userAgent: 'Android' });
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
      try {
        expect(bar().includes('disabled=""')).toBe(labels !== 'failed');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('a failed job shows its error next to Reprint', () => {
    const html = renderToStaticMarkup(
      <PrintStatusBar
        jobs={{
          saleId: 'sale-1',
          receipt: job({ status: 'failed', error: 'Printer is off' }),
          labels: null,
        }}
        queue={queue}
        onReprint={() => Promise.resolve()}
      />,
    );
    expect(text(html)).toContain('Printer is off');
    expect(text(html)).toContain('Reprint');
    expect(html).not.toContain('print-status-labels');
  });

  it('Reprint writes the record first, then prints the receipt and labels (ADR-034)', async () => {
    const order: string[] = [];
    const q = { retry: (id: string) => (order.push(`print ${id}`), null) };
    const jobs = {
      saleId: 'sale-1',
      receipt: job({}),
      labels: job({ id: 'j2', kind: 'labels' }),
    };
    const error = await reprintLastSale(jobs, q, (j) => {
      order.push(`record ${j.saleId}`);
      return Promise.resolve();
    });
    expect(error).toBeNull();
    expect(order).toEqual(['record sale-1', 'print j1', 'print j2']);
  });

  it('when the record cannot be written, nothing is printed and the reason shows', async () => {
    const printed: string[] = [];
    const q = { retry: (id: string) => (printed.push(id), null) };
    const error = await reprintLastSale(
      { saleId: 'sale-1', receipt: job({}), labels: null },
      q,
      () => Promise.reject(new Error('Sign in to continue')),
    );
    expect(printed).toEqual([]);
    expect(error).toBe('Not reprinted: Sign in to continue');
  });
});

describe('TenderDialog', () => {
  const render = (payments: TenderPaymentLine[]) =>
    renderToStaticMarkup(
      <TenderDialog
        roundingStep={0}
        onRoundingStep={noop}
        error={null}
        summary={calculateTenderSummary(ugx(12_500), ugx(0), payments, 0)}
        payments={payments}
        momoMethod="momo_mtn"
        onMomoMethod={noop}
        momoAmountStr=""
        onMomoAmount={noop}
        momoRef=""
        onMomoRef={noop}
        momoRefInputRef={createRef<HTMLInputElement>()}
        onAddCash={noop}
        onAddMomo={noop}
        onRemovePayment={noop}
        onCancel={noop}
        onComplete={noop}
        submitting={false}
      />,
    );
  const completeBtn = (html: string) =>
    /<button[^>]*data-testid="complete-sale-btn"[^>]*>/.exec(html)?.[0] ?? '';

  it('is a dialog the key handler recognises, showing what is still to pay', () => {
    const html = render([]);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-pos-dialog="tender"');
    expect(text(html)).toContain('Remaining');
    expect(text(html)).toContain('UGX 12,500');
    expect(completeBtn(html)).toContain('disabled');
  });

  it('once paid in full it shows the change and lets the sale complete', () => {
    const html = render([{ method: 'cash', amountUgx: ugx(20_000) }]);
    expect(text(html)).toContain('Change Due');
    expect(text(html)).toContain('UGX 7,500');
    expect(completeBtn(html)).not.toContain('disabled');
    expect(html).toContain('aria-label="Remove payment"');
  });
});

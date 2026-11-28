import { describe, expect, it } from 'vitest';
import { describeEscPos } from './escpos.js';
import {
  formatEscPosLabel,
  formatLabelsHtml,
  formatLabelText,
  type LabelDocument,
} from './label.js';
import {
  formatEscPosReceipt,
  formatReceiptHtml,
  formatReceiptText,
  labelDocumentsFromReceipt,
} from './receipt.js';
import { longDoseLabel, pilotReceipt, taxedReceipt } from './test-fixtures.js';

/**
 * Golden snapshots: the files in `__golden__/` ARE the expected paper. A change that moves a
 * line, drops the pharmacy address or prints a TIN nobody set shows up as a readable diff.
 * Regenerate deliberately with `pnpm --filter @dawa/print test -- -u` and review the diff.
 */
const golden = (name: string) => `./__golden__/${name}`;

const pilotLabel: LabelDocument = labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument;

describe('golden: 80 mm receipt', () => {
  it('pilot receipt with a tear-off dose section (no label printer)', async () => {
    await expect(formatReceiptText(pilotReceipt, { dose: 'tearOff' })).toMatchFileSnapshot(
      golden('receipt-pilot-tearoff.txt'),
    );
  });

  it('pilot receipt with the compact dose list (a label printer prints the labels)', async () => {
    await expect(formatReceiptText(pilotReceipt, { dose: 'list' })).toMatchFileSnapshot(
      golden('receipt-pilot-list.txt'),
    );
  });

  it('receipt with TIN, phone, rounding and no patient or initials', async () => {
    await expect(formatReceiptText(taxedReceipt, { dose: 'tearOff' })).toMatchFileSnapshot(
      golden('receipt-taxed-tearoff.txt'),
    );
  });

  it('ESC/POS bytes of the tear-off receipt', async () => {
    await expect(
      describeEscPos(formatEscPosReceipt(pilotReceipt, { dose: 'tearOff' })),
    ).toMatchFileSnapshot(golden('receipt-pilot-tearoff.escpos.txt'));
  });

  it('HTML fallback of the tear-off receipt', async () => {
    await expect(formatReceiptHtml(pilotReceipt, { dose: 'tearOff' })).toMatchFileSnapshot(
      golden('receipt-pilot-tearoff.html'),
    );
  });
});

describe('golden: dispensing labels', () => {
  for (const size of ['50x30', '60x40'] as const) {
    it(`pilot label as text, ${size} mm`, async () => {
      await expect(formatLabelText(pilotLabel, size)).toMatchFileSnapshot(
        golden(`label-pilot-${size}.txt`),
      );
    });

    it(`pilot label as ESC/POS, ${size} mm`, async () => {
      await expect(describeEscPos(formatEscPosLabel(pilotLabel, size))).toMatchFileSnapshot(
        golden(`label-pilot-${size}.escpos.txt`),
      );
    });

    it(`pilot labels as HTML, ${size} mm`, async () => {
      await expect(
        formatLabelsHtml(labelDocumentsFromReceipt(pilotReceipt), size),
      ).toMatchFileSnapshot(golden(`label-pilot-${size}.html`));
    });
  }

  it('a long dose continues on a second 50x30 label', async () => {
    await expect(formatLabelText(longDoseLabel, '50x30')).toMatchFileSnapshot(
      golden('label-long-dose-50x30.txt'),
    );
  });

  it('a label with a TIN, phone, three warnings and no initials (write-in line)', async () => {
    const doc = labelDocumentsFromReceipt(taxedReceipt)[0] as LabelDocument;
    await expect(formatLabelText(doc, '60x40')).toMatchFileSnapshot(
      golden('label-taxed-60x40.txt'),
    );
  });
});

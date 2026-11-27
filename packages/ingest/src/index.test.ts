import { describe, expect, it } from 'vitest';
import { evaluateOcrTokenRecall, SYNTHETIC_UGANDA_INVOICE } from './synthetic-invoice.js';

describe('@dawa/ingest synthetic invoice fixture', () => {
  it('has consistent line arithmetic and total', () => {
    let sum = 0;
    for (const line of SYNTHETIC_UGANDA_INVOICE.lines) {
      expect(line.qty * line.unitCostUgx).toBe(line.amountUgx);
      sum += line.amountUgx;
    }
    expect(sum).toBe(SYNTHETIC_UGANDA_INVOICE.totalUgx);
  });

  it('computes OCR token recall accurately', () => {
    const res = evaluateOcrTokenRecall(
      ['INV-2026-0418', 'AMOXICILLIN 500MG AMX2604', 'TOTAL 609000'],
      ['INV-2026-0418', 'AMX2604', '609,000', 'MISSING_TOKEN'],
    );
    expect(res.found).toEqual(['INV-2026-0418', 'AMX2604', '609,000']);
    expect(res.missing).toEqual(['MISSING_TOKEN']);
    expect(res.recall).toBe(0.75);
  });
});

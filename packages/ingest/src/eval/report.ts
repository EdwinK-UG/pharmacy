import type { PagePreprocessInfo, ReaderFlags } from '../photo-reader.js';
import {
  emptyCounts,
  evaluateInvoice,
  mergeCounts,
  summarize,
  type DescriptionMatcher,
  type InvoiceCounts,
  type Metrics,
  type PredInvoice,
} from './metrics.js';
import type { TruthInvoice } from './truth.js';

export interface PagePrediction {
  file: string;
  page: number;
  timings: { preprocessMs: number; ocrMs: number; orientationMs?: number };
  tokenCount: number;
  preprocess: PagePreprocessInfo;
  error?: string;
}

export interface InvoiceRun {
  /** Truth file name (for the full report only). */
  truthFile: string;
  truth: TruthInvoice;
  pred: PredInvoice;
  pages: PagePrediction[];
}

export interface TimingSummary {
  pages: number;
  preprocessMs: { mean: number; median: number; p90: number };
  orientationMs: { mean: number; median: number; p90: number };
  ocrMs: { mean: number; median: number; p90: number };
  totalMs: { mean: number; median: number; p90: number };
}

export interface InvoiceSummary {
  label: string;
  supplier: string;
  pages: number;
  truthLines: number;
  predictedLines: number;
  matchedLines: number;
  lineRecall: number | null;
  qty: number | null;
  unitPrice: number | null;
  amount: number | null;
  batch: number | null;
  expiry: number | null;
  /** Full report only. */
  file?: string;
}

export interface ImageSummary {
  label: string;
  supplier: string;
  page: number;
  tokenCount: number;
  timings: { preprocessMs: number; ocrMs: number; orientationMs?: number };
  preprocess: PagePreprocessInfo;
  error?: string;
  file?: string;
}

export interface VariantReport {
  name: string;
  flags: ReaderFlags;
  metrics: Metrics;
  bySupplier: Record<string, Metrics>;
  perInvoice: InvoiceSummary[];
  perImage: ImageSummary[];
  timing: TimingSummary;
  /** Full report only: what was read and what was expected (INVOICE CONTENT: do not share). */
  raw?: Array<{ label: string; truth: TruthInvoice; pred: PredInvoice }>;
}

export interface ReaderEvalReport {
  schema: 1;
  generatedAt: string;
  /** True: no invoice text, names, numbers or file names are in this file. */
  aggregateOnly: boolean;
  environment: Record<string, string | number | boolean | null>;
  dataset: {
    invoices: number;
    images: number;
    truthLines: number;
    suppliers: Record<string, { invoices: number; images: number; truthLines: number }>;
  };
  variants: VariantReport[];
  /** Each variant against the first (the baseline): change in the headline rates, in points. */
  comparison: Array<{ variant: string; against: string; deltas: Record<string, number | null> }>;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i] ?? 0;
}
function stats(values: number[]): { mean: number; median: number; p90: number } {
  const s = [...values].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
  const round = (v: number): number => Math.round(v);
  return { mean: round(mean), median: round(quantile(s, 0.5)), p90: round(quantile(s, 0.9)) };
}

/** Stable anonymous labels: supplier strings sorted, then S1, S2, ... */
export function supplierLabels(invoices: ReadonlyArray<{ supplier: string }>): Map<string, string> {
  const names = [...new Set(invoices.map((i) => i.supplier))].sort();
  return new Map(names.map((n, i) => [n, `S${String(i + 1)}`]));
}

const pct = (v: number | null): number | null => (v === null ? null : Math.round(v * 1000) / 10);

export function buildVariantReport(
  name: string,
  flags: ReaderFlags,
  runs: readonly InvoiceRun[],
  matcher: DescriptionMatcher | undefined,
  options: { aggregateOnly: boolean },
): VariantReport {
  const labels = supplierLabels(runs.map((r) => r.truth));
  const total = emptyCounts();
  const bySupCounts = new Map<string, { counts: InvoiceCounts; n: number }>();
  const perInvoice: InvoiceSummary[] = [];
  const perImage: ImageSummary[] = [];
  const raw: NonNullable<VariantReport['raw']> = [];
  const pre: number[] = [];
  const ocr: number[] = [];
  const ori: number[] = [];
  const tot: number[] = [];

  runs.forEach((run, idx) => {
    const label = `inv-${String(idx + 1).padStart(2, '0')}`;
    const sup = labels.get(run.truth.supplier) ?? 'S?';
    const counts = evaluateInvoice(run.truth, run.pred, matcher);
    mergeCounts(total, counts);
    const g = bySupCounts.get(sup) ?? { counts: emptyCounts(), n: 0 };
    mergeCounts(g.counts, counts);
    g.n++;
    bySupCounts.set(sup, g);
    const m = summarize(counts, 1);
    const entry: InvoiceSummary = {
      label,
      supplier: sup,
      pages: run.pages.length,
      truthLines: m.lines.truth,
      predictedLines: m.lines.predicted,
      matchedLines: m.lines.matched,
      lineRecall: pct(m.lines.recall),
      qty: pct(m.fieldsOnTruth.qty.rate),
      unitPrice: pct(m.fieldsOnTruth.unitPrice.rate),
      amount: pct(m.fieldsOnTruth.amount.rate),
      batch: pct(m.fieldsOnTruth.batch.rate),
      expiry: pct(m.fieldsOnTruth.expiry.rate),
    };
    if (!options.aggregateOnly) entry.file = run.truthFile;
    perInvoice.push(entry);
    run.pages.forEach((p) => {
      const img: ImageSummary = {
        label,
        supplier: sup,
        page: p.page,
        tokenCount: p.tokenCount,
        timings: {
          preprocessMs: Math.round(p.timings.preprocessMs),
          ocrMs: Math.round(p.timings.ocrMs),
          orientationMs: Math.round(p.timings.orientationMs ?? 0),
        },
        preprocess: p.preprocess,
      };
      if (p.error) img.error = 'ocr_failed';
      if (!options.aggregateOnly) img.file = p.file;
      perImage.push(img);
      pre.push(p.timings.preprocessMs);
      ocr.push(p.timings.ocrMs);
      ori.push(p.timings.orientationMs ?? 0);
      tot.push(p.timings.preprocessMs + p.timings.ocrMs + (p.timings.orientationMs ?? 0));
    });
    if (!options.aggregateOnly) raw.push({ label, truth: run.truth, pred: run.pred });
  });

  const bySupplier: Record<string, Metrics> = {};
  for (const [sup, g] of [...bySupCounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    bySupplier[sup] = summarize(g.counts, g.n);
  }
  const report: VariantReport = {
    name,
    flags,
    metrics: summarize(total, runs.length),
    bySupplier,
    perInvoice,
    perImage,
    timing: {
      pages: tot.length,
      preprocessMs: stats(pre),
      orientationMs: stats(ori),
      ocrMs: stats(ocr),
      totalMs: stats(tot),
    },
  };
  if (!options.aggregateOnly) report.raw = raw;
  return report;
}

/** The headline rates (percent) used to compare variants. */
export function headlineRates(m: Metrics): Record<string, number | null> {
  return {
    lineRecall: pct(m.lines.recall),
    linePrecision: pct(m.lines.precision),
    exactLine: pct(m.lines.exactLine.rate),
    description: pct(m.fieldsOnTruth.description.rate),
    qty: pct(m.fieldsOnTruth.qty.rate),
    unitPrice: pct(m.fieldsOnTruth.unitPrice.rate),
    amount: pct(m.fieldsOnTruth.amount.rate),
    batch: pct(m.fieldsOnTruth.batch.rate),
    expiry: pct(m.fieldsOnTruth.expiry.rate),
    invoiceNo: pct(m.header.invoiceNo.rate),
    date: pct(m.header.date.rate),
    grandTotal: pct(m.header.grandTotal.rate),
    arithmeticConsistent: pct(m.arithmetic.predConsistent.rate),
    matchTop1: pct(m.matching.top1.rate ?? m.matching.agreeTop1.rate),
    matchTop3: pct(m.matching.top3.rate ?? m.matching.agreeIn3.rate),
  };
}

export function compareVariants(
  variants: readonly VariantReport[],
): ReaderEvalReport['comparison'] {
  const base = variants[0];
  if (!base) return [];
  const b = headlineRates(base.metrics);
  return variants.slice(1).map((v) => {
    const h = headlineRates(v.metrics);
    const deltas: Record<string, number | null> = {};
    for (const k of Object.keys(b)) {
      const x = h[k];
      const y = b[k];
      deltas[k] =
        x === null || x === undefined || y === null || y === undefined
          ? null
          : Math.round((x - y) * 10) / 10;
    }
    return { variant: v.name, against: base.name, deltas };
  });
}

export function buildReport(
  variants: VariantReport[],
  runs: readonly InvoiceRun[],
  environment: ReaderEvalReport['environment'],
  options: { aggregateOnly: boolean },
): ReaderEvalReport {
  const labels = supplierLabels(runs.map((r) => r.truth));
  const suppliers: ReaderEvalReport['dataset']['suppliers'] = {};
  for (const r of runs) {
    const l = labels.get(r.truth.supplier) ?? 'S?';
    const s = (suppliers[l] ??= { invoices: 0, images: 0, truthLines: 0 });
    s.invoices++;
    s.images += r.truth.images.length;
    s.truthLines += r.truth.line_items.length;
  }
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    aggregateOnly: options.aggregateOnly,
    environment,
    dataset: {
      invoices: runs.length,
      images: runs.reduce((n, r) => n + r.truth.images.length, 0),
      truthLines: runs.reduce((n, r) => n + r.truth.line_items.length, 0),
      suppliers,
    },
    variants,
    comparison: compareVariants(variants),
  };
}

/**
 * Guard for `--aggregate-only`: throws when the report holds anything that could be invoice
 * content: a `raw` block, a file name, or a long free-text string. Cheap and strict on purpose.
 */
export function assertAggregateOnly(report: ReaderEvalReport): void {
  const seen: string[] = [];
  const visit = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (v.length > 60) seen.push(`${path}: long string`);
      if (/\.(jpe?g|png|webp|heic|pdf)$/i.test(v)) seen.push(`${path}: file name`);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => visit(x, `${path}[${String(i)}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'raw' || k === 'file') seen.push(`${path}.${k}: not allowed`);
        else visit(x, `${path}.${k}`);
      }
    }
  };
  visit(report, 'report');
  if (seen.length > 0)
    throw new Error(`Report is not aggregate-only: ${seen.slice(0, 5).join('; ')}`);
}

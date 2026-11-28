import type { ExportIdentity, ReportDocument } from '../model.js';
import { formatStamp, reportFileName } from '../format.js';
import { reportExportMetadata } from './watermark.js';

export type ExportFormat = 'xlsx' | 'pdf';

export interface ExportedFile {
  fileName: string;
  mime: string;
  bytes: Uint8Array;
}

const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

/**
 * Builds an Excel or PDF file of a report. The writer libraries are imported here, on demand, so
 * they stay out of the main bundle and cost nothing until someone exports (PLAN §4.1 budgets).
 * Everything is local: no request leaves the device.
 */
export async function exportReport(
  report: ReportDocument,
  format: ExportFormat,
  identity: ExportIdentity,
  /** Slug of the period/filters used in the file name. */
  rangeSlug: string,
  nowMs: number = Date.now(),
): Promise<ExportedFile> {
  const meta = await reportExportMetadata(`${report.kind}:${rangeSlug}`, nowMs);
  const stamp = formatStamp(nowMs);
  const fileName = reportFileName(report.kind, rangeSlug, format);
  if (format === 'xlsx') {
    const { buildXlsx } = await import('./xlsx.js');
    return { fileName, mime: MIME.xlsx, bytes: await buildXlsx(report, identity, meta, stamp) };
  }
  const { buildPdf } = await import('./pdf.js');
  return { fileName, mime: MIME.pdf, bytes: await buildPdf(report, identity, meta, stamp) };
}

/** Hands the file to the browser as a download. */
export function saveExportedFile(file: ExportedFile): void {
  const blob = new Blob([file.bytes as BlobPart], { type: file.mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

import { saveFile, type SavedFile } from '../../files/save-file.js';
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
    // Built in a worker: a long workbook took over a second, with the screen frozen (R4-P2).
    const { buildXlsxOffThread } = await import('./xlsx-off-thread.js');
    const bytes = await buildXlsxOffThread({ doc: report, identity, meta, stamp });
    return { fileName, mime: MIME.xlsx, bytes };
  }
  const { buildPdf } = await import('./pdf.js');
  return { fileName, mime: MIME.pdf, bytes: await buildPdf(report, identity, meta, stamp) };
}

/**
 * Saves the file: to `Downloads\DawaTill\` in the desktop app, or as a browser download. Returns
 * where it went, for the screen to show.
 */
export function saveExportedFile(file: ExportedFile): Promise<SavedFile> {
  return saveFile(file.fileName, file.bytes, file.mime);
}

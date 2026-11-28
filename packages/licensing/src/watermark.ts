import { sha256Hex } from './keys.js';

/**
 * Licence-ID watermark (PLAN §14.3 layer 4). A leaked or resold copy can be traced to its source
 * licence because every export carries the licence id in its metadata, plus a short tag derived
 * from (licence id, kind, reference) that is awkward to strip consistently or to forge for
 * another licence.
 */
export interface ExportWatermark {
  licenceId: string;
  /** `wm_` + 16 hex characters. */
  tag: string;
  kind: string;
  exportedAt: string;
}

export function makeWatermark(
  licenceId: string | null,
  kind: string,
  reference: string,
  exportedAtMs: number,
): ExportWatermark {
  const id = licenceId ?? 'lic_unlicensed';
  return {
    licenceId: id,
    tag: `wm_${sha256Hex(`dawa-wm-v1\n${id}\n${kind}\n${reference}`).slice(0, 16)}`,
    kind,
    exportedAt: new Date(exportedAtMs).toISOString(),
  };
}

/** Does `tag` match this licence, kind and reference? (Vendor-side tracing.) */
export function watermarkMatches(wm: ExportWatermark, reference: string): boolean {
  return makeWatermark(wm.licenceId, wm.kind, reference, 0).tag === wm.tag;
}

/**
 * Fields for a PDF's document-information dictionary (and XMP): the invisible, in-metadata mark.
 * Pass these to whichever PDF writer M13 uses.
 */
export function pdfInfoWatermark(wm: ExportWatermark): Record<string, string> {
  return {
    DawaLicenceId: wm.licenceId,
    DawaWatermark: wm.tag,
    Keywords: `${wm.licenceId} ${wm.tag}`,
  };
}

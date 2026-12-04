import { resizeToJpeg } from '../reading/resize.js';

/**
 * The copy of the photo kept with the prescription (ADR-024 section 8). The cloud read uses the
 * 1600 px image; the archive only has to be readable on screen, so it is shrunk to about 1200 px and
 * then stepped down until it is at most ~380 KB. Prescriptions are kept 5 years: this keeps the
 * database and every backup snapshot (a JSON snapshot with the photo as base64 text, because the
 * snapshot format has no binary type) from growing by megabytes per prescription.
 */
export const ARCHIVE_MAX_BYTES = 380_000;

/** Long edge and JPEG quality, tried in order; the last rung is kept if nothing fits. */
export const ARCHIVE_LADDER: ReadonlyArray<readonly [longEdge: number, quality: number]> = [
  [1200, 0.8],
  [1200, 0.65],
  [1000, 0.6],
  [800, 0.55],
];

export async function archiveCopy(
  source: Blob,
  encode: (b: Blob, edge: number, quality: number) => Promise<Blob> = resizeToJpeg,
): Promise<Blob> {
  let last: Blob = source;
  for (const [edge, quality] of ARCHIVE_LADDER) {
    last = await encode(source, edge, quality);
    if (last.size <= ARCHIVE_MAX_BYTES) return last;
  }
  return last;
}

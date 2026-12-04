import { packFieldsFromScan, type PackFields } from '../products/scan-code.js';
import { extractPackFields, withCode, type OcrLine, type PackExtraction } from './pack-extract.js';

/**
 * Reads the text on a photo of a pack with the offline PaddleOCR models the invoice photo reader
 * uses (the same local assets under /ocr-models/ and /ort/: nothing leaves the device). Separate
 * from the invoice reader's loader so that one is untouched.
 */

interface PaddleItem {
  text?: string;
  confidence?: number;
  score?: number;
  poly?: Array<[number, number] | number[]>;
  box?: Array<[number, number] | number[]>;
}

type Predict = (input: Blob) => Promise<Array<{ items: PaddleItem[] }>>;

let cached: { predict: Predict } | null = null;

async function engine(): Promise<{ predict: Predict }> {
  if (cached) return cached;
  const { PaddleOCR } = await import('@paddleocr/paddleocr-js');
  cached = (await PaddleOCR.create({
    textDetectionModelName: 'PP-OCRv6_tiny_det',
    textRecognitionModelName: 'PP-OCRv6_tiny_rec',
    textDetectionModelAsset: { url: '/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar' },
    textRecognitionModelAsset: { url: '/ocr-models/PP-OCRv6_tiny_rec_onnx_infer.tar' },
    ortOptions: { backend: 'wasm', wasmPaths: '/ort/' },
  })) as unknown as { predict: Predict };
  return cached;
}

function toLines(items: readonly PaddleItem[]): OcrLine[] {
  const out: OcrLine[] = [];
  for (const item of items) {
    const text = (item.text ?? '').trim();
    if (!text) continue;
    const pts = item.poly ?? item.box ?? [];
    const xs = pts.map((p) => p[0] ?? 0);
    const ys = pts.map((p) => p[1] ?? 0);
    const minX = xs.length ? Math.min(...xs) : 0;
    const maxX = xs.length ? Math.max(...xs) : 40;
    const minY = ys.length ? Math.min(...ys) : 0;
    const maxY = ys.length ? Math.max(...ys) : 14;
    out.push({
      text,
      x: minX,
      y: minY,
      width: Math.max(10, maxX - minX),
      height: Math.max(10, maxY - minY),
      confidence: item.confidence ?? item.score ?? 0.6,
    });
  }
  return out;
}

const MAX_SIDE = 1400;

/**
 * Phone photos are large; the models are small. Scales to a working size, and (for the second pass)
 * stretches the contrast, which brings out grey inkjet dots on varnish.
 */
export type PrepareMode = 'plain' | 'contrast' | 'rotate90' | 'rotate270';

export async function prepareImage(blob: Blob, mode: PrepareMode): Promise<Blob> {
  // A 50 MP phone photo decoded in full is ~200 MB: let the decoder scale big files while it reads.
  const bitmap =
    blob.size > 1_500_000
      ? await createImageBitmap(blob, { resizeWidth: MAX_SIDE, resizeQuality: 'medium' }).catch(
          () => createImageBitmap(blob),
        )
      : await createImageBitmap(blob);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  if (scale === 1 && mode === 'plain') {
    bitmap.close();
    return blob;
  }
  const sideways = mode === 'rotate90' || mode === 'rotate270';
  const canvas = new OffscreenCanvas(sideways ? h : w, sideways ? w : h);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    return blob;
  }
  // Phone photos often arrive turned 90 degrees with no orientation tag: the reader can turn them.
  if (mode === 'rotate90') {
    ctx.translate(h, 0);
    ctx.rotate(Math.PI / 2);
  } else if (mode === 'rotate270') {
    ctx.translate(0, w);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  if (mode === 'contrast') {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      const g = Math.round(0.299 * (d[i] ?? 0) + 0.587 * (d[i + 1] ?? 0) + 0.114 * (d[i + 2] ?? 0));
      d[i] = d[i + 1] = d[i + 2] = g;
      hist[g] = (hist[g] ?? 0) + 1;
    }
    // Stretch between the 2nd and 98th percentile.
    const total = w * h;
    let lo = 0;
    let hi = 255;
    for (let acc = 0, v = 0; v < 256; v++) {
      acc += hist[v] ?? 0;
      if (acc >= total * 0.02) {
        lo = v;
        break;
      }
    }
    for (let acc = 0, v = 255; v >= 0; v--) {
      acc += hist[v] ?? 0;
      if (acc >= total * 0.02) {
        hi = v;
        break;
      }
    }
    const span = Math.max(24, hi - lo);
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.max(0, Math.min(255, (((d[i] ?? 0) - lo) * 255) / span));
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(img, 0, 0);
  }
  return canvas.convertToBlob({ type: 'image/png' });
}

/**
 * True when the text the OCR returned looks turned on its side: many tall, narrow boxes (a rotated
 * line comes back as single-character tokens). The median width / height of the boxes is below 1.
 */
export function looksSideways(lines: readonly OcrLine[]): boolean {
  if (lines.length === 0) return true; // nothing read at all: a sideways photo is a likely reason
  const ratios = lines.map((l) => l.width / Math.max(1, l.height)).sort((a, b) => a - b);
  const median = ratios[Math.floor(ratios.length / 2)] ?? 1;
  return median < 1;
}

const scoreOf = (f: PackExtraction): number =>
  (f.expiry[0]?.confidence ?? 0) + (f.batch[0]?.confidence ?? 0);

export interface PackReading {
  lines: OcrLine[];
  fields: PackExtraction;
  /** Batch and expiry of a GS1 DataMatrix found in the photo (exact, preferred over the OCR). */
  code: PackFields | null;
  /** Milliseconds for the whole read. */
  ms: number;
  /** Which reader produced this: the pack's own 2D code, the cloud reader, or this computer. */
  source?: 'code' | 'cloud' | 'offline';
  /** The cloud reader's plain-language notes ("the photos disagree on the batch"). */
  notes?: string[];
  /** Set when cloud reading failed and this computer read it instead: what to tell the clerk. */
  fellBack?: string;
}

/**
 * Reads one photo. A second pass with stretched contrast runs only when the first did not find both
 * a batch and an expiry; the better of the two (more fields, then higher confidence) is kept.
 */
export async function readPackPhoto(
  file: Blob,
  recognize: (img: Blob) => Promise<OcrLine[]> = async (img) => {
    const e = await engine();
    const res = await e.predict(img);
    return toLines(res[0]?.items ?? []);
  },
  decodeCode: (img: Blob) => Promise<string | null> = async (img) => {
    const { decodeDataMatrixFromBlob } = await import('../pos/zxing-scanner.js');
    return decodeDataMatrixFromBlob(img);
  },
  prepare: (img: Blob, mode: PrepareMode) => Promise<Blob> = prepareImage,
): Promise<PackReading> {
  const t0 = performance.now();
  const plain = await prepare(file, 'plain');
  // The 2D code (if the photo has one) is decoded alongside the OCR: it is exact, so it wins.
  const codePromise = decodeCode(plain)
    .then((text) => (text ? packFieldsFromScan(text) : null))
    .catch(() => null);
  const first = await recognize(plain);
  const code = await codePromise;
  let lines = first;
  let fields = extractPackFields(first);
  // With both batch and expiry from the code there is nothing more to read: skip the second pass.
  // A second pass (contrast stretched, for faint grey print) costs as much as the first, so it runs
  // only when no expiry was found; a missing batch alone does not trigger it.
  // Nothing found and the text looks sideways: try the photo turned 90 and 270 degrees, keep the best.
  let turned = false;
  let emptyTurns = 0;
  if (
    fields.expiry.length === 0 &&
    fields.batch.length === 0 &&
    !code?.expiryIso &&
    looksSideways(first)
  ) {
    for (const mode of ['rotate90', 'rotate270'] as const) {
      const alt = await prepare(file, mode)
        .then((img) => recognize(img))
        .catch(() => [] as OcrLine[]);
      if (alt.length === 0) emptyTurns++;
      let fa = extractPackFields(alt);
      // A turned reading is trusted for a batch only when it also found an expiry: on real photos a
      // batch alone from a turned read was nearly always wrong.
      if (fa.expiry.length === 0) fa = { ...fa, batch: [] };
      if (scoreOf(fa) > scoreOf(fields)) {
        lines = alt;
        fields = fa;
        turned = true;
      }
    }
  }
  // Nothing at all in the photo, upright or turned: a third and fourth pass would only say so again.
  const nothingAnywhere = first.length === 0 && emptyTurns === 2;
  if (!turned && !nothingAnywhere && fields.expiry.length === 0 && !code?.expiryIso) {
    const second = await prepare(file, 'contrast')
      .then((img) => recognize(img))
      .catch(() => [] as OcrLine[]);
    const f2 = extractPackFields(second);
    const score = (f: PackExtraction): number =>
      (f.expiry[0]?.confidence ?? 0) + (f.batch[0]?.confidence ?? 0);
    if (score(f2) > score(fields)) {
      lines = second;
      fields = f2;
    }
    // Keep the lines of both for the product suggestion: the brand may be read in either.
    const all = [...lines, ...(lines === second ? first : second)];
    const seen = new Set<string>();
    lines = all.filter((l) => {
      const k = l.text.trim().toUpperCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  if (code) fields = withCode(fields, code);
  return { lines, fields, code, ms: Math.round(performance.now() - t0) };
}

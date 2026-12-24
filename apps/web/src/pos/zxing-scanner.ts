import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { isAndroidShell } from '../ui/is-android-shell.js';

let zxingPrepared = false;

/**
 * A phone whose Android System WebView is older than 97 does not know the content rule that lets the
 * reader (WebAssembly) run, so it refuses every reader. The smallest valid module shows it at once,
 * without loading the reader. Null when barcodes can be read. `untilThen` is what works without it.
 */
export function barcodeReaderProblem(
  untilThen = 'type the name or use a barcode scanner',
): string | null {
  if (!isAndroidShell()) return null;
  try {
    new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    return null;
  } catch {
    // Android 7 to 9 use Chrome for this, later ones Android System WebView.
    return `This phone cannot read barcodes with its camera yet. Update Android System WebView and Chrome in the Play Store, then open the app again. Until then, ${untilThen}.`;
  }
}

/**
 * Decodes a GS1 DataMatrix or 1D retail barcode from an image/camera capture offline
 * using locally bundled `/zxing/reader/zxing_reader.wasm` (zero external network calls).
 */
function prepareOnce(): void {
  if (!zxingPrepared) {
    prepareZXingModule({
      fireImmediately: true,
      overrides: {
        locateFile: (path: string) =>
          path.endsWith('.wasm') ? '/zxing/reader/zxing_reader.wasm' : `/zxing/reader/${path}`,
      },
    });
    zxingPrepared = true;
  }
}

const READ_OPTIONS = {
  formats: ['DataMatrix', 'EAN-13', 'EAN-8', 'UPC-A', 'Code128', 'QRCode'],
  maxNumberOfSymbols: 1,
} as const;

/** One camera frame (cheap settings, called several times a second). */
export async function decodeBarcodeFromImageData(frame: ImageData): Promise<string | null> {
  prepareOnce();
  const results = await readBarcodes(frame, {
    ...READ_OPTIONS,
    formats: [...READ_OPTIONS.formats],
  });
  return results[0]?.text || null;
}

export async function decodeBarcodeFromBlob(
  blob: Blob,
  untilThen?: string,
): Promise<string | null> {
  const problem = barcodeReaderProblem(untilThen);
  if (problem) throw new Error(problem);
  prepareOnce();
  const results = await readBarcodes(blob, {
    formats: ['DataMatrix', 'EAN-13', 'EAN-8', 'UPC-A', 'Code128', 'QRCode'],
    tryHarder: true,
    maxNumberOfSymbols: 1,
  });

  const first = results[0];
  return first?.text ? first.text : null;
}

/**
 * A GS1 DataMatrix in a photo of a pack (fast settings: the one symbol, no exhaustive search). Used by
 * the "read batch & expiry from a photo" assistant next to the OCR.
 */
export async function decodeDataMatrixFromBlob(blob: Blob): Promise<string | null> {
  prepareOnce();
  const results = await readBarcodes(blob, {
    formats: ['DataMatrix'],
    tryHarder: false,
    maxNumberOfSymbols: 1,
  });
  return results[0]?.text || null;
}

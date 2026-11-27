import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';

let zxingPrepared = false;

/**
 * Decodes a GS1 DataMatrix or 1D retail barcode from an image/camera capture offline
 * using locally bundled `/zxing/reader/zxing_reader.wasm` (zero external network calls).
 */
export async function decodeBarcodeFromBlob(blob: Blob): Promise<string | null> {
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

  const results = await readBarcodes(blob, {
    formats: ['DataMatrix', 'EAN-13', 'EAN-8', 'UPC-A', 'Code128', 'QRCode'],
    tryHarder: true,
    maxNumberOfSymbols: 1,
  });

  const first = results[0];
  return first?.text ? first.text : null;
}

import { afterEach, expect, it, vi } from 'vitest';
import { barcodeReaderProblem, decodeBarcodeFromBlob } from './zxing-scanner.js';

afterEach(() => vi.unstubAllGlobals());

it('reads barcodes where WebAssembly may run', () => {
  expect(barcodeReaderProblem()).toBeNull();
});

it('says what to do on a phone whose WebView refuses the reader, instead of an internal error', async () => {
  vi.stubGlobal('WebAssembly', {
    ...WebAssembly,
    Module: function () {
      throw new Error('Wasm code generation disallowed by embedder');
    },
  });
  expect(barcodeReaderProblem()).toContain('Update Android System WebView');
  await expect(decodeBarcodeFromBlob(new Blob(['x']))).rejects.toThrow('use a barcode scanner');
});

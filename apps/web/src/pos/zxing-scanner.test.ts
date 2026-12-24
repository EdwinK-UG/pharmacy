import { afterEach, expect, it, vi } from 'vitest';
import { barcodeReaderProblem, decodeBarcodeFromBlob } from './zxing-scanner.js';

const shell = vi.hoisted(() => ({ android: false }));
vi.mock('../ui/is-android-shell.js', () => ({ isAndroidShell: () => shell.android }));

afterEach(() => vi.unstubAllGlobals());

it('reads barcodes where WebAssembly may run', () => {
  expect(barcodeReaderProblem()).toBeNull();
});

it('says what to do on a phone whose WebView refuses the reader, instead of an internal error', async () => {
  shell.android = true;
  vi.stubGlobal('WebAssembly', {
    ...WebAssembly,
    Module: function () {
      throw new Error('Wasm code generation disallowed by embedder');
    },
  });
  expect(barcodeReaderProblem()).toContain('Update Android System WebView');
  await expect(decodeBarcodeFromBlob(new Blob(['x']))).rejects.toThrow('use a barcode scanner');
  expect(barcodeReaderProblem('use Paste join link')).toMatch(/Until then, use Paste join link\.$/);
  // Nothing changes in Chrome or on Windows, where there is no such thing to update.
  shell.android = false;
  expect(barcodeReaderProblem()).toBeNull();
});

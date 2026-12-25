import { afterEach, expect, it, vi } from 'vitest';
import { extractInvoiceFromImageFile } from '../receiving/ocr-extractor.js';

vi.mock('./is-android-shell.js', () => ({ isAndroidShell: () => true }));

afterEach(() => vi.unstubAllGlobals());

it('says what to do when an old phone cannot read the photo of an invoice', async () => {
  vi.stubGlobal('WebAssembly', {
    ...WebAssembly,
    Module: function () {
      throw new Error('Wasm code generation disallowed by embedder');
    },
  });
  const photo = new File(['x'], 'invoice.jpg', { type: 'image/jpeg' });
  await expect(extractInvoiceFromImageFile(photo)).rejects.toThrow(
    /Update Android System WebView .+ type the lines\.$/,
  );
});

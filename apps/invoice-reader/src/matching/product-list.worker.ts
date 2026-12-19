import { parseUntrustedProductTable, type ParsedTablePreview } from './product-list.js';

export interface ProductListWorkerRequest {
  id: number;
  filename: string;
  buffer: ArrayBuffer;
}

export type ProductListWorkerResponse =
  | { id: number; ok: true; preview: ParsedTablePreview }
  | { id: number; ok: false; error: string };

self.addEventListener('message', (event: MessageEvent<ProductListWorkerRequest>) => {
  const { id, filename, buffer } = event.data;
  try {
    const preview = parseUntrustedProductTable(filename, new Uint8Array(buffer));
    const reply: ProductListWorkerResponse = { id, ok: true, preview };
    self.postMessage(reply);
  } catch (err) {
    const reply: ProductListWorkerResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(reply);
  }
});

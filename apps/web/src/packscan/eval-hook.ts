import { searchNda } from '../reference/nda-client.js';
import type { NdaEntry } from '@dawa/core';
import type { OcrLine, PackExtraction } from './pack-extract.js';
import { readPackPhoto } from './pack-ocr.js';
import { suggestProducts, type ProductCandidate, type ProductSuggestion } from './pack-product.js';

/**
 * Evaluation hook (installed only by the separate evaluation page apps/web/pack-eval.html, never by the app):
 * lets `pnpm pack:eval` run the same on-device reader on a photo file inside a headless browser.
 * Nothing here talks to a network.
 */

export interface PackEvalHook {
  read(
    base64: string,
    mime: string,
  ): Promise<{ lines: OcrLine[]; fields: PackExtraction; ms: number }>;
  products(
    lines: OcrLine[],
    shop: Array<{ brand: string; generic?: string; strength?: string }>,
  ): Promise<ProductSuggestion[]>;
}

function toBlob(base64: string, mime: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function installPackEvalHook(): () => void {
  const hook: PackEvalHook = {
    async read(base64, mime) {
      const r = await readPackPhoto(toBlob(base64, mime));
      return { lines: r.lines, fields: r.fields, ms: r.ms };
    },
    async products(lines, shop) {
      const shopCands: ProductCandidate[] = shop.map((s, i) => ({
        kind: 'product',
        id: `shop-${String(i)}`,
        brand: s.brand,
        generic: s.generic ?? '',
        strengthText: s.strength ?? '',
      }));
      return suggestProducts(lines, {
        searchCatalogue: (q) => {
          const toks = q
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((t) => t.length >= 4);
          return Promise.resolve(
            shopCands.filter((c) =>
              toks.some((t) => `${c.brand} ${c.generic}`.toLowerCase().includes(t.slice(0, 5))),
            ),
          );
        },
        searchNda: async (q, n) => {
          const entries = await searchNda(q, n).catch(() => [] as NdaEntry[]);
          return entries.map((e) => ({
            kind: 'nda' as const,
            id: e.nda,
            brand: e.brand,
            generic: e.generic,
            strengthText: e.strengthText,
          }));
        },
      });
    },
  };
  const win = window as unknown as { __DAWA_PACK_EVAL__?: PackEvalHook };
  win.__DAWA_PACK_EVAL__ = hook;
  return () => {
    delete win.__DAWA_PACK_EVAL__;
  };
}

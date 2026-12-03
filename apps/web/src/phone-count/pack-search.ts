import type { CountPack, CountPackProduct } from '@dawa/core';

/** Finding a product in the count pack on the phone: by barcode, or by the words of its name. */

export interface PackIndex {
  products: ReadonlyArray<CountPackProduct>;
  byId: ReadonlyMap<string, CountPackProduct>;
  byBarcode: ReadonlyMap<string, CountPackProduct>;
  /** Lower-case word lists, same order as `products`. */
  words: ReadonlyArray<ReadonlyArray<string>>;
}

const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export function buildPackIndex(pack: Pick<CountPack, 'products'> | null): PackIndex {
  const products = pack?.products ?? [];
  const byId = new Map<string, CountPackProduct>();
  const byBarcode = new Map<string, CountPackProduct>();
  for (const p of products) {
    byId.set(p.id, p);
    for (const b of p.barcodes) byBarcode.set(b, p);
  }
  return {
    products,
    byId,
    byBarcode,
    words: products.map((p) => tokens(`${p.name} ${p.strength} ${p.form}`)),
  };
}

/** Every typed word must begin a word of the name; names that start with the first word come first. */
export function searchPack(index: PackIndex, query: string, limit = 8): CountPackProduct[] {
  const q = tokens(query);
  if (q.length === 0) return [];
  const scored: Array<{ p: CountPackProduct; score: number }> = [];
  for (const [i, p] of index.products.entries()) {
    const words = index.words[i] ?? [];
    if (!q.every((t) => words.some((w) => w.startsWith(t)))) continue;
    const first = words[0] ?? '';
    scored.push({ p, score: first.startsWith(q[0] ?? '') ? 0 : 1 });
  }
  scored.sort((a, b) => a.score - b.score || a.p.name.localeCompare(b.p.name));
  return scored.slice(0, limit).map((s) => s.p);
}

/** What to show for a pack product: `Amoxyl 500 mg capsule`. */
export function packProductLabel(p: CountPackProduct): string {
  return [p.name, p.strength].filter(Boolean).join(' ');
}

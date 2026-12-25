import type { CountPackProduct } from '@dawa/core';

/** Products of the catalogue as a phone needs them: names, barcodes, pack units. Never a price. */
export function packProductsFromCatalogue(
  products: Iterable<{
    id: string;
    brandName: string;
    genericName?: string;
    strengthValue: string;
    strengthUnit: string;
    dosageForm: string;
    kind?: string;
    barcodes: string[];
    units: ReadonlyArray<{ level: string; name: string; baseQty: number }>;
  }>,
): CountPackProduct[] {
  const out: CountPackProduct[] = [];
  for (const p of products) {
    if (p.units.length === 0) continue;
    out.push({
      id: p.id,
      name: p.brandName,
      ...(p.genericName && p.genericName.length <= 250 && p.genericName !== p.brandName
        ? { genericName: p.genericName }
        : {}),
      strength: p.strengthValue ? `${p.strengthValue} ${p.strengthUnit}`.trim() : '',
      form: p.dosageForm,
      kind: p.kind ?? 'medicine',
      barcodes: [...new Set(p.barcodes.map((b) => b.trim()).filter(Boolean))].slice(0, 20),
      // Only what a phone needs to count: no sell price.
      units: p.units.map((u) => ({ level: u.level, name: u.name, baseQty: u.baseQty })),
    });
  }
  return out;
}

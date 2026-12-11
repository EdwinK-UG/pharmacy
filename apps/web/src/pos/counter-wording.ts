import { pluralUnitWord } from '@dawa/core';
import type { PosProductRecord } from './RetailPos.js';

/**
 * A unit's name as a counter assistant says it for `n` of them: "1 tablet", "1,200 tablets",
 * "3 strips" for "Strip (10)", "2 suppositories", "3 boxes", "500 ml". Plain words, no "base
 * units" (review R3-S8); spelt as labels spell it (`pluralUnitWord`, review of #189).
 */
export function unitWordFor(name: string, n: number): string {
  const word = name
    .replace(/\(.*?\)/g, '')
    .trim()
    .toLowerCase();
  return pluralUnitWord(word || 'unit', n);
}

/** "1,200 tablets in stock", in the product's smallest unit; "Out of stock" when none is sellable. */
export function stockWording(prod: Pick<PosProductRecord, 'units' | 'totalSellableBase'>): string {
  if (prod.totalSellableBase <= 0) return 'Out of stock';
  const base = prod.units.find((u) => u.baseQty === 1);
  const n = prod.totalSellableBase;
  return `${n.toLocaleString('en-US')} ${unitWordFor(base?.name ?? '', n)} in stock`;
}

/** The unit a result's price is for ("box", "strip (10)"): the pack Enter adds. */
export function priceUnitWording(unitName: string | undefined): string {
  return (unitName ?? '').trim().toLowerCase() || 'unit';
}

/**
 * The alternative offered for a product that is out of stock: another product of the same generic
 * and form that is in stock, the best-stocked first, then the cheapest per smallest unit (review
 * R3-N10; it used to be the first one found).
 */
export function pickAlternative(
  target: Pick<PosProductRecord, 'id' | 'genericId' | 'dosageForm'>,
  products: Iterable<PosProductRecord>,
): PosProductRecord | null {
  const perBase = (p: PosProductRecord) => {
    const u = p.units.find((x) => x.baseQty === 1) ?? p.units[0];
    return u ? u.sellPriceUgx / u.baseQty : Number.POSITIVE_INFINITY;
  };
  let best: PosProductRecord | null = null;
  for (const p of products) {
    if (
      p.id === target.id ||
      p.totalSellableBase <= 0 ||
      p.genericId === null ||
      p.genericId !== target.genericId ||
      p.dosageForm !== target.dosageForm
    ) {
      continue;
    }
    if (
      !best ||
      p.totalSellableBase > best.totalSellableBase ||
      (p.totalSellableBase === best.totalSellableBase && perBase(p) < perBase(best))
    ) {
      best = p;
    }
  }
  return best;
}

/**
 * What the cashier is told when a parked or saved cart comes back and was checked again: today's
 * prices (review R3-N9, as ruled on #189) and today's stock. Null when nothing changed.
 */
export function recheckNotice(
  re: { repriced: boolean; restocked: boolean },
  how: 'parked' | 'saved',
): string | null {
  const parts = [
    re.repriced ? `Prices changed since this cart was ${how}: it now has today's prices.` : null,
    re.restocked
      ? `Stock changed since this cart was ${how}: its batches were checked again.`
      : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(' ') : null;
}

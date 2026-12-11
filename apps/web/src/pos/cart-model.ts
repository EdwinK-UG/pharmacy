import { allocateProductForCart, priceSplitPieces } from '@dawa/core';
import { buildCartLine } from './cart-line.js';
import type { CartLine, PosProductRecord, PosUnitOption } from './RetailPos.js';

/**
 * The cart as the cashier thinks of it: one REQUEST per product and unit ("2 boxes of amoxicillin"),
 * which FEFO may split into several lines (one per batch, plus a no-stock rest). Everything that
 * changes a request (quantity, unit, Set qty, restoring a parked cart) rebuilds ALL of its lines
 * together, so batches are never allocated twice and labels, doses and discounts stay consistent
 * (final review A, items 5, 10, 11 and 12).
 */

/** The unit the cashier asked in. Lines written before this field existed use their own unit. */
export const requestUnitOf = (l: Pick<CartLine, 'unitLevel' | 'requestUnitLevel'>): string =>
  l.requestUnitLevel ?? l.unitLevel;

export const lineGroupKey = (l: Pick<CartLine, 'productId' | 'unitLevel' | 'requestUnitLevel'>) =>
  `${l.productId}|${requestUnitOf(l)}`;

/** How many of `unit` the lines add up to, or null when they are not a whole number of it. */
export function groupQtyInUnit(
  lines: readonly Pick<CartLine, 'qty' | 'unitBaseQty'>[],
  unit: Pick<PosUnitOption, 'baseQty'>,
): number | null {
  const base = lines.reduce((a, l) => a + l.qty * l.unitBaseQty, 0);
  return base > 0 && base % unit.baseQty === 0 ? base / unit.baseQty : null;
}

/**
 * The pack price a request was quoted at, when every one of its lines carries the same one (the
 * price `planRequest` planned it at). Null otherwise (lines of an older cart, or lines quoted at
 * different prices): the request is then planned at today's price, never at an average of two
 * prices (review of #189).
 */
export function requestQuotedPrice(
  lines: readonly Pick<CartLine, 'quotedPackPriceUgx'>[],
): number | null {
  const first = lines[0]?.quotedPackPriceUgx;
  if (first === undefined || !Number.isSafeInteger(first)) return null;
  return lines.every((l) => l.quotedPackPriceUgx === first) ? first : null;
}

/**
 * Another scan or search of a product already in the cart, in the same unit, is one more of that
 * request: its key and the quantity to rebuild it at. It is then rebuilt at the price its lines were
 * quoted at, so one request never carries two prices and nothing is averaged (review of #189).
 * Null when the product is not in the cart in that unit (a new request).
 */
export function rescanRequest(
  cart: readonly CartLine[],
  productId: string,
  unit: Pick<PosUnitOption, 'level' | 'baseQty'>,
  addQty: number,
): { key: string; qty: number } | null {
  const key = `${productId}|${unit.level}`;
  const request = cart.filter((l) => lineGroupKey(l) === key);
  const already = request.length > 0 ? groupQtyInUnit(request, unit) : null;
  return already === null ? null : { key, qty: already + addQty };
}

/**
 * The pack price a change to the cart is planned at, so an open cart keeps the price it was scanned
 * at (R3-N9): the request's quoted price when it is rebuilt in the same unit (a quantity change, a
 * repeat scan: `replaceKeys`) or when a scanned GS1 lot of that product and unit gets lines of its
 * own (`lot`). Null, so today's price, for a new request, a change of unit, or lines that disagree.
 */
export function quoteForChange(
  cart: readonly CartLine[],
  change: { productId: string; unitLevel: string; replaceKeys: readonly string[]; lot: boolean },
): number | null {
  const lines =
    change.replaceKeys.length > 0
      ? cart.filter((l) => change.replaceKeys.includes(lineGroupKey(l)))
      : change.lot
        ? cart.filter((l) => lineGroupKey(l) === `${change.productId}|${change.unitLevel}`)
        : [];
  if (lines.length === 0 || !lines.every((l) => requestUnitOf(l) === change.unitLevel)) {
    return null;
  }
  return requestQuotedPrice(lines);
}

/** Spreads a carried discount over rebuilt lines, never above a line's own gross (item 12). */
export function distributeDiscount(lines: CartLine[], totalUgx: number): CartLine[] {
  let left = Math.max(0, totalUgx);
  return lines.map((l) => {
    const d = Math.min(l.qty * l.unitPriceUgx, left);
    left -= d;
    return { ...l, discountUgx: d, discountReason: d > 0 ? (l.discountReason ?? null) : null };
  });
}

export interface PlanRequestInput {
  prod: PosProductRecord;
  targetUnit: PosUnitOption;
  qty: number;
  existing: readonly { batchId: string | null; qtyBase: number }[];
  asOfIso: string;
  overrideBatchId?: string | undefined;
  /** A line of the request being rebuilt: label meta and the discount it carries over. */
  preserved?: CartLine | undefined;
  carriedDiscountUgx?: number;
  carriedDiscountReason?: string | null;
  lineKey: () => string;
}

export interface PlannedRequest {
  lines: CartLine[];
  /** Base units no batch could cover (they became one unallocated line). */
  shortfallBase: number;
}

/** The smallest unit of a product, falling back to its dosage form when none is defined. */
export function baseUnitOf(prod: PosProductRecord, fallback: PosUnitOption): PosUnitOption {
  return (
    prod.units.find((u) => u.baseQty === 1) ?? {
      level: prod.dosageForm,
      name: prod.dosageForm,
      baseQty: 1,
      sellPriceUgx: fallback.sellPriceUgx,
      splittable: fallback.splittable,
    }
  );
}

/**
 * FEFO-allocates one request and prices it: whole packs at the pack price, a pack that straddles a
 * batch boundary pro-rated so the lines add up to exactly packs x pack price (item 10).
 * Throws what `allocateProductForCart` throws (a pack that may not be split, ...).
 */
export function planRequest(input: PlanRequestInput): PlannedRequest {
  const { prod, targetUnit } = input;
  const baseUnit = baseUnitOf(prod, targetUnit);
  const fefo = allocateProductForCart({
    batches: prod.batches,
    units: prod.units.length > 0 ? prod.units : [targetUnit],
    existingCartAllocations: input.existing,
    targetUnit,
    requestedQty: input.qty,
    asOfDateIso: input.asOfIso,
    ...(input.overrideBatchId ? { overrideBatchId: input.overrideBatchId } : {}),
  });
  const shortfallBase = fefo.shortfallBase as number;

  const pieces = fefo.allocations.map((a) => ({
    batchId: a.batchId as string | null,
    batchNo: a.batchNo as string | null,
    expiryDate: a.expiryDate as string | null,
    costBase: a.costPerBaseUnit as number,
    qtyBase: a.qtyBase as number,
    negative: false,
  }));
  if (shortfallBase > 0) {
    pieces.push({
      batchId: null,
      batchNo: 'UNALLOCATED',
      expiryDate: null,
      costBase: 0,
      qtyBase: shortfallBase,
      negative: true,
    });
  }
  const priced = priceSplitPieces({
    packBaseQty: targetUnit.baseQty,
    packPriceUgx: targetUnit.sellPriceUgx,
    piecesBase: pieces.map((p) => p.qtyBase),
  });

  const lines: CartLine[] = [];
  pieces.forEach((piece, i) => {
    for (const seg of priced[i] ?? []) {
      const unit =
        seg.unit === 'requested' ? targetUnit : { ...baseUnit, sellPriceUgx: seg.unitPriceUgx };
      lines.push({
        ...buildCartLine({
          lineKey: input.lineKey(),
          prod,
          unit,
          qty: seg.qty,
          batch: {
            batchId: piece.batchId,
            batchNo: piece.batchNo,
            expiryDate: piece.expiryDate,
            costBaseUgx: piece.costBase,
          },
          unallocatedNegative: piece.negative,
          preserved: input.preserved,
        }),
        requestUnitLevel: targetUnit.level,
        quotedPackPriceUgx: targetUnit.sellPriceUgx,
      });
    }
  });
  const withDiscount = distributeDiscount(
    lines.map((l) => ({ ...l, discountReason: input.carriedDiscountReason ?? null })),
    input.carriedDiscountUgx ?? 0,
  );
  return { lines: withDiscount, shortfallBase };
}

/** Replaces every line of the given requests with `newLines` (at the first one's place), or appends. */
export function replaceGroups(
  cart: CartLine[],
  keys: readonly string[],
  newLines: CartLine[],
): CartLine[] {
  const keySet = new Set(keys);
  const first = cart.findIndex((l) => keySet.has(lineGroupKey(l)));
  if (first < 0) return [...cart, ...newLines];
  const out: CartLine[] = [];
  cart.forEach((l, i) => {
    if (i === first) out.push(...newLines);
    if (!keySet.has(lineGroupKey(l))) out.push(l);
  });
  return out;
}

/** Dose, instructions and warnings belong to the item: set them on every line of the request. */
export function updateGroupMeta(
  cart: CartLine[],
  key: string,
  patch: (l: CartLine) => Partial<CartLine>,
): CartLine[] {
  return cart.map((l) => (lineGroupKey(l) === key ? { ...l, ...patch(l) } : l));
}

/** "Set qty" suggests dose units. It is only a quantity when the dose unit IS the base unit. */
export function doseUnitIsBaseUnit(doseWord: string, baseUnitName: string | undefined): boolean {
  if (doseWord.trim().toLowerCase() === 'ml' || !baseUnitName) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\(.*?\)/g, '')
      .trim()
      .replace(/s$/, '');
  const a = norm(doseWord);
  const b = norm(baseUnitName);
  return a.length >= 3 && b.length >= 3 && (a === b || a.startsWith(b) || b.startsWith(a));
}

/** Which batches a request takes, and how much of each: what a re-check of stock can change. */
const stockSignature = (lines: readonly CartLine[]): string =>
  lines.map((l) => `${l.batchId ?? '-'}:${String(l.qty)}x${String(l.unitBaseQty)}`).join('|');

/**
 * Re-checks a cart that was parked or saved as a draft against TODAY's stock, prices and expiry
 * (item 5). Each request is allocated again, so a batch that sold out, expired or was recalled
 * since is not kept: what cannot be covered becomes a no-stock line, which the command layer sells
 * only with the negative-stock approval. A request that cannot be rebuilt is kept as it was; the
 * command layer still refuses an oversold batch.
 *
 * Prices: a cart coming back (parked, or saved and restored) is charged today's price, and
 * `repriced` says a request's price changed so the cashier can be told (review R3-N9, as ruled on
 * #189). A cart that stays open (`prices: 'quoted'`, e.g. re-checked after a refused sale) keeps
 * the price each request was scanned at.
 */
export function reallocateCart(
  cart: readonly CartLine[],
  productsById: ReadonlyMap<string, PosProductRecord>,
  asOfIso: string,
  newKey: () => string,
  prices: 'today' | 'quoted' = 'today',
): { cart: CartLine[]; changed: boolean; repriced: boolean; restocked: boolean } {
  const out: CartLine[] = [];
  const done = new Set<string>();
  let restocked = false;
  let repriced = false;
  for (const line of cart) {
    const key = lineGroupKey(line);
    if (done.has(key)) continue;
    done.add(key);
    const group = cart.filter((l) => lineGroupKey(l) === key);
    const prod = productsById.get(line.productId);
    const unit = prod?.units.find((u) => u.level === requestUnitOf(line));
    const qty = unit ? groupQtyInUnit(group, unit) : null;
    if (!prod || !unit || qty === null) {
      out.push(...group);
      continue;
    }
    const quoted = prices === 'quoted' ? requestQuotedPrice(group) : null;
    try {
      const plan = planRequest({
        prod,
        targetUnit: quoted === null ? unit : { ...unit, sellPriceUgx: quoted },
        qty,
        existing: out
          .filter((l) => l.productId === prod.id)
          .map((l) => ({ batchId: l.batchId, qtyBase: l.qty * l.unitBaseQty })),
        asOfIso,
        preserved: group[0],
        carriedDiscountUgx: group.reduce((a, l) => a + l.discountUgx, 0),
        carriedDiscountReason: group.find((l) => l.discountUgx > 0)?.discountReason ?? null,
        lineKey: newKey,
      });
      const gross = (ls: readonly CartLine[]) => ls.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0);
      if (gross(plan.lines) !== gross(group)) repriced = true;
      if (stockSignature(plan.lines) !== stockSignature(group)) restocked = true;
      out.push(...plan.lines);
    } catch {
      out.push(...group);
    }
  }
  return { cart: out, changed: restocked || repriced, repriced, restocked };
}

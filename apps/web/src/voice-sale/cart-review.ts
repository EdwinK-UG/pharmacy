import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';
import { lineGroupKey, requestUnitOf } from '../pos/cart-model.js';
import { OWNER_CONFIRM_MS } from '../auth/owner-confirm.js';

// Stored in local carts only. No patient indicator, approval, speech or transcript.
export function voiceProduct(prod: PosProductRecord): string {
  return JSON.stringify([
    prod.id,
    prod.kind,
    prod.brandName,
    prod.genericName,
    prod.strengthValue,
    prod.strengthUnit,
    prod.dosageForm,
    prod.regClass,
    prod.units.map((u) => [u.level, u.name, u.baseQty, u.splittable]).sort(),
  ]);
}

// Include non-voice items in a merged group. Do not retain label text beyond this session.
export function reviewKey(cart: readonly CartLine[]): string {
  const groups = new Set(cart.filter((l) => l.voiceProduct).map(lineGroupKey));
  return JSON.stringify(
    cart
      .filter((l) => groups.has(lineGroupKey(l)))
      .map((l) => [
        lineGroupKey(l),
        l.voiceProduct,
        l.qty,
        l.unitLevel,
        l.unitBaseQty,
        l.dosageShorthand,
        l.labelInstructions,
        l.labelWarnings,
        l.suggestedBaseQty,
      ]),
  );
}
export interface CartReview {
  cashier: string;
  key: string;
  scope: string;
  issued: number;
  reviewers: string[];
}

export function coversCart(
  review: CartReview | null,
  cart: readonly CartLine[],
  cashier: string,
  scope: string,
  now = Date.now(),
): review is CartReview {
  return (
    !!review &&
    review.cashier === cashier &&
    review.scope === scope &&
    review.key === reviewKey(cart) &&
    now >= review.issued &&
    now - review.issued < OWNER_CONFIRM_MS
  );
}

export function checkVoiceCart(
  cart: readonly CartLine[],
  products: ReadonlyMap<string, PosProductRecord>,
  registered: ReadonlySet<string>,
): string {
  const details: string[] = [];
  const keys = new Set(cart.filter((l) => l.voiceProduct).map(lineGroupKey));
  for (const key of keys) {
    const group = cart.filter((l) => lineGroupKey(l) === key);
    const first = group[0];
    if (!first) continue;
    const product = products.get(first.productId);
    const unit = product?.units.find((u) => u.level === requestUnitOf(first));
    if (
      !product ||
      !unit ||
      ((product.kind ?? 'medicine') === 'medicine' && !registered.has(product.id)) ||
      group.some(
        (l) =>
          l.voiceProduct !== voiceProduct(product) ||
          !product.units.some((u) => u.level === l.unitLevel && u.baseQty === l.unitBaseQty),
      )
    ) {
      throw new Error(
        'Product or unit changed. Remove ' + first.brandName + ' and check it again.',
      );
    }
    const base = group.reduce((total, l) => total + l.qty * l.unitBaseQty, 0);
    if (
      base <= 0 ||
      base % unit.baseQty ||
      group.some(
        (l) =>
          l.dosageShorthand !== first.dosageShorthand ||
          l.labelInstructions !== first.labelInstructions ||
          (l.suggestedBaseQty != null && base !== l.suggestedBaseQty) ||
          (l.dosageShorthand && !l.labelInstructions),
      )
    ) {
      throw new Error(
        'Check quantity and label directions for ' + first.brandName + ' in Sell before paying.',
      );
    }
    details.push(
      [
        product.brandName,
        product.genericName,
        product.strengthValue + product.strengthUnit,
        product.dosageForm,
        product.regClass,
        String(base / unit.baseQty) + ' ' + unit.name + ' (' + String(base) + ' base units)',
        first.labelInstructions,
        first.labelWarnings?.join(', '),
      ]
        .filter(Boolean)
        .join(' · '),
    );
  }
  return details.join('\n');
}

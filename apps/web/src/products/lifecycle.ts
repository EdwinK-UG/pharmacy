import {
  noExpiryStockBase,
  productHistory,
  stockOnHandBase,
  type ProductKind,
  type ProductLifecycle,
  type RegulatoryClass,
} from '@dawa/core';
import { actorId } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';

/**
 * Removing, discontinuing and reactivating a product, and editing its kind (P1c). The rules are in
 * `@dawa/core` (`product-lifecycle.ts`): the command bus enforces them, so this file only reads what
 * the screen needs to explain the choice and then dispatches the op.
 */

export interface ProductEditInfo {
  id: string;
  brandName: string;
  kind: ProductKind;
  /** The medicine class; 'Unclassified' when none was given (as after some move-ins). */
  regClass: RegulatoryClass;
  lifecycle: ProductLifecycle;
  /** True when the product has any batch, movement, sale, receipt line or count. */
  hasHistory: boolean;
  /** Stock on hand in base units (tablets, pieces, ml ...). */
  onHandBase: number;
  /** The part of it that has no expiry date. */
  noExpiryBase: number;
}

function ctxFor(deviceId: string) {
  return { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() };
}

export async function loadProductEditInfo(productId: string): Promise<ProductEditInfo> {
  const { db } = await getAppLedger();
  const p = await db
    .selectFrom('products')
    .select(['id', 'brand_name', 'kind', 'reg_class', 'lifecycle'])
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  const [history, onHand, noExpiry] = await Promise.all([
    productHistory(db, productId),
    stockOnHandBase(db, productId),
    noExpiryStockBase(db, productId),
  ]);
  return {
    id: p.id,
    brandName: p.brand_name,
    kind: p.kind as ProductKind,
    regClass: p.reg_class as RegulatoryClass,
    lifecycle: p.lifecycle as ProductLifecycle,
    hasHistory: history.hasHistory,
    onHandBase: onHand,
    noExpiryBase: noExpiry,
  };
}

export async function removeProduct(productId: string, reason: string): Promise<void> {
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch({ type: 'product.removed', payload: { productId, reason } }, ctxFor(deviceId));
}

export async function discontinueProduct(
  productId: string,
  reason: string,
  stockOnHandBase: number,
): Promise<void> {
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch(
    { type: 'product.discontinued', payload: { productId, reason, stockOnHandBase } },
    ctxFor(deviceId),
  );
}

export async function reactivateProduct(productId: string, reason: string): Promise<void> {
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch(
    { type: 'product.reactivated', payload: { productId, reason } },
    ctxFor(deviceId),
  );
}

export async function setProductKind(productId: string, kind: ProductKind): Promise<void> {
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch(
    { type: 'product.upserted', payload: { productId, fields: { kind } } },
    ctxFor(deviceId),
  );
}

/**
 * Gives a medicine its class; a Controlled Drug is also marked controlled, as Quick add does. A
 * class that is already set is changed only by an owner or a pharmacist (the command bus checks).
 */
export async function setProductClass(productId: string, regClass: RegulatoryClass): Promise<void> {
  const { db, bus, deviceId } = await getAppLedger();
  const p = await db
    .selectFrom('products')
    .select('reg_class')
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  // Changing a class that is already set is for an owner or a pharmacist: the command bus checks.
  if (p.reg_class === regClass) return;
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId, fields: { regClass, isControlled: regClass === 'Controlled' } },
    },
    ctxFor(deviceId),
  );
}

/**
 * Ops that change who may do what, owner settings, patient records, device removals, wholesale
 * price lists or the catalogue (products, pack prices, barcodes) count only when the user who wrote
 * them held the right at that point of the ledger (ADR-033). Every device applies ops in the
 * same (hlc, id) order (ADR-025), so each one reaches the same answer, in a rebuild too.
 */
import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import {
  authorizeOp,
  loadAuthFacts,
  type AuthFacts,
  guardBarcodeMove,
  guardProductClassChange,
  PermissionDeniedError,
} from './authorization.js';
import type { LedgerOpPayloadMap, LedgerOpType, Op } from './ops.js';

type DbOrTrx = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/** The op types checked again when they are applied. */
export const PERMISSION_CHECKED_OPS: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'user.created',
  'user.updated',
  'user.credential_set',
  'role.permissions_set',
  'setting.changed',
  'patient.erased',
  'sync.device_removed',
  'price_list.upserted',
  'price_list_item.set',
  'product.upserted',
  'product_unit.upserted',
  'product_barcode.upserted',
]);

/** Ops after which the users and roles read for these checks are read again. */
const CHANGES_USERS_OR_ROLES: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'user.created',
  'user.updated',
  'user.credential_set',
  'role.permissions_set',
]);

/**
 * During a replay, the users and roles read once and kept until an op changes them, so checking
 * catalogue ops again costs no extra statement per op. Keyed by the replay's transaction.
 */
const replayFacts = new WeakMap<object, { facts?: AuthFacts }>();

/** Runs a replay with the users and roles kept between checks (see `replayFacts`). */
export async function withCheckFactsKept<T>(trx: DbOrTrx, work: () => Promise<T>): Promise<T> {
  replayFacts.set(trx, {});
  try {
    return await work();
  } finally {
    replayFacts.delete(trx);
  }
}

/** Called after an op is applied: one that changes users or roles makes the next check read them. */
export function noteOpApplied(trx: DbOrTrx, op: Pick<Op, 'type'>): void {
  if (!CHANGES_USERS_OR_ROLES.has(op.type)) return;
  const kept = replayFacts.get(trx);
  if (kept) kept.facts = undefined;
}

/** The `sync_conflicts` kind for an op that was not applied (ADR-033). */
export const NOT_PERMITTED_CONFLICT = 'not_permitted';

/**
 * True when the op's writer (with its approver) may issue it, judged on the projections as they
 * stand just before it: the same rule `dispatch` applies before writing an op.
 */
export async function opPermittedHere(trx: DbOrTrx, op: Op): Promise<boolean> {
  if (!PERMISSION_CHECKED_OPS.has(op.type)) return true;
  try {
    const t = trx as Transaction<LedgerDatabase>;
    const kept = replayFacts.get(trx);
    if (kept) kept.facts ??= await loadAuthFacts(t);
    const auth = await authorizeOp(
      t,
      op.type,
      op.payload,
      {
        actorUserId: op.actorUserId,
        approverUserId: op.approverUserId ?? null,
        deviceId: op.deviceId,
      },
      kept?.facts,
    );
    // The same catalogue guards `dispatch` runs after the role check.
    if (op.type === 'product.upserted') {
      await guardProductClassChange(
        t,
        op.payload as LedgerOpPayloadMap['product.upserted'],
        auth,
        false,
      );
    } else if (op.type === 'product_barcode.upserted') {
      await guardBarcodeMove(t, op.payload as LedgerOpPayloadMap['product_barcode.upserted'], auth);
    }
    return true;
  } catch (err) {
    if (err instanceof PermissionDeniedError) return false;
    throw err;
  }
}

/** Records an op that was not applied, for the owner (Devices & sync, Needs attention). */
export async function recordNotPermittedOp(trx: DbOrTrx, op: Op): Promise<void> {
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: NOT_PERMITTED_CONFLICT,
      code: op.type,
      winner_id: op.actorUserId,
      winner_product_id: null,
      loser_id: op.id,
      loser_product_id: null,
      device_id: op.deviceId,
      at_hlc: op.hlc,
    })
    .onConflict((oc) => oc.column('op_id').doNothing())
    .execute();
}

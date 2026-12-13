/**
 * Ops that change who may do what, owner settings, patient records, device removals or wholesale
 * price lists count only when the user who wrote them held the right at that point of the ledger
 * (ADR-033). Every device applies ops in the
 * same (hlc, id) order (ADR-025), so each one reaches the same answer, in a rebuild too.
 */
import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import { authorizeOp, PermissionDeniedError } from './authorization.js';
import type { LedgerOpType, Op } from './ops.js';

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
]);

/** The `sync_conflicts` kind for an op that was not applied (ADR-033). */
export const NOT_PERMITTED_CONFLICT = 'not_permitted';

/**
 * True when the op's writer (with its approver) may issue it, judged on the projections as they
 * stand just before it: the same rule `dispatch` applies before writing an op.
 */
export async function opPermittedHere(trx: DbOrTrx, op: Op): Promise<boolean> {
  if (!PERMISSION_CHECKED_OPS.has(op.type)) return true;
  try {
    await authorizeOp(trx as Transaction<LedgerDatabase>, op.type, op.payload, {
      actorUserId: op.actorUserId,
      approverUserId: op.approverUserId ?? null,
      deviceId: op.deviceId,
    });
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

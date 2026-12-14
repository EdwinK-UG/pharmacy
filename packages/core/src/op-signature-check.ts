/**
 * The signature check every device runs when it applies an op of `SIGNED_OPS` (ADR-035), in
 * ledger order, next to the permission check of ADR-033. Same answer on every device and in a
 * rebuild, because it reads only projections as they stand at that point of the order.
 */
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { opSignatureValid, SIGNED_OPS } from './op-signing.js';
import type { LedgerOpPayloadMap, Op } from './ops.js';

type DbOrTrx = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/** `sync_conflicts` kind: an op that needed its writer's signature and had none that fits. */
export const NOT_SIGNED_CONFLICT = 'not_signed' as const;
/** `sync_conflicts` kind: a signing key set again right after a restore (shown on every device). */
export const KEY_AFTER_RESTORE_CONFLICT = 'signing_key_restored' as const;

export type SignatureState =
  /** Nothing to check, or a valid signature. */
  | 'ok'
  /** Not applied: listed under Devices & sync. */
  | 'not_signed'
  /** Applied: a person's own new key, set right after a restore on this device. */
  | 'key_after_restore';

/** The key an op sets (a password with a new signing key, or a new user with one). */
function newKeyOf(op: Op): { userId: string; publicKey: string } | null {
  if (op.type === 'user.credential_set') {
    const p = op.payload as LedgerOpPayloadMap['user.credential_set'];
    return p.kind === 'password' && p.signingKey
      ? { userId: p.userId, publicKey: p.signingKey.publicKey }
      : null;
  }
  if (op.type === 'user.created') {
    const p = op.payload as LedgerOpPayloadMap['user.created'];
    return p.signingKey ? { userId: p.userId, publicKey: p.signingKey.publicKey } : null;
  }
  return null;
}

export async function opSignatureState(trx: DbOrTrx, op: Op): Promise<SignatureState> {
  if (!SIGNED_OPS.has(op.type)) return 'ok';
  const newKey = newKeyOf(op);
  const target = newKey?.userId ?? op.actorUserId;
  // One statement: the writer's key, the key the op replaces, and whether a restore vouches for
  // this op's payload (its credentials were left out of the backup, so it was re-written).
  const r = await sql<{ actor_key: string | null; target_key: string | null; redacted: number }>`
    SELECT (SELECT signing_public_key FROM users WHERE id = ${op.actorUserId}) AS actor_key,
           (SELECT signing_public_key FROM users WHERE id = ${target}) AS target_key,
           EXISTS (SELECT 1 FROM redacted_ops WHERE op_id = ${op.id}) AS redacted
  `.execute(trx);
  const row = r.rows[0];
  const actorKey = row?.actor_key ?? null;
  const targetKey = row?.target_key ?? null;
  if (Number(row?.redacted ?? 0) === 1) return 'ok';

  const signedByActor = actorKey !== null && opSignatureValid(op, actorKey);
  // A person with a key signs everything of these types made in their name.
  if (actorKey !== null && !signedByActor) {
    if (newKey && target === op.actorUserId && (await keyAfterRestore(trx, op, newKey.publicKey))) {
      return 'key_after_restore';
    }
    return 'not_signed';
  }
  // Someone else's key is replaced only by a person who signs with their own.
  if (newKey && targetKey !== null && target !== op.actorUserId && !signedByActor) {
    return 'not_signed';
  }
  return 'ok';
}

/**
 * A person's new key with no signature by the old one counts only when the device that wrote it
 * restored a backup earlier in its own chain, has not set a key after that restore yet, and the
 * op is signed by the new key itself. Backups never carry the old key's secret half.
 */
async function keyAfterRestore(trx: DbOrTrx, op: Op, newPublicKey: string): Promise<boolean> {
  if (!opSignatureValid(op, newPublicKey)) return false;
  const r = await sql<{ restore_op: string | null; used: number }>`
    SELECT x.id AS restore_op,
           EXISTS (SELECT 1 FROM sync_conflicts c
                   WHERE c.kind = ${KEY_AFTER_RESTORE_CONFLICT} AND c.code = x.id
                     AND c.winner_id = ${op.actorUserId}) AS used
    FROM (SELECT id FROM ops
          WHERE device_id = ${op.deviceId} AND seq < ${op.seq} AND type = 'ledger.restored'
          ORDER BY seq DESC LIMIT 1) AS x
  `.execute(trx);
  const row = r.rows[0];
  return row?.restore_op != null && Number(row.used) === 0;
}

/** Lists an op that was not applied for want of a signature, or a key set after a restore. */
export async function recordSignatureState(
  trx: DbOrTrx,
  op: Op,
  state: Exclude<SignatureState, 'ok'>,
): Promise<void> {
  let code: string = op.type;
  if (state === 'key_after_restore') {
    const r = await sql<{ id: string }>`
      SELECT id FROM ops
      WHERE device_id = ${op.deviceId} AND seq < ${op.seq} AND type = 'ledger.restored'
      ORDER BY seq DESC LIMIT 1
    `.execute(trx);
    code = r.rows[0]?.id ?? op.type;
  }
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: state === 'not_signed' ? NOT_SIGNED_CONFLICT : KEY_AFTER_RESTORE_CONFLICT,
      code,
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

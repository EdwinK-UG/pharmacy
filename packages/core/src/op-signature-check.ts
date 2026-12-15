/**
 * The signature check every device runs when it applies an op of `SIGNED_OPS` (ADR-035), in
 * ledger order, next to the permission check of ADR-033. Same answer on every device and in a
 * rebuild, because it reads only projections as they stand at that point of the order.
 */
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { canonicalJson } from './canonical.js';
import { REDACTABLE_OP_TYPES, sha256HexSync } from './hash-chain.js';
import { opSignatureValid, SIGNED_OPS } from './op-signing.js';
import { SYSTEM_PRINCIPAL_ID } from './permissions.js';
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
  // One statement: the writer's key, the key the op replaces, and, for a credential op this device
  // restored from a backup (its credentials were left out, so its signature no longer fits), the
  // placeholder digest the restore noted here and the payload as stored.
  const r = await sql<{
    actor_key: string | null;
    target_key: string | null;
    restored_digest: string | null;
    stored_payload: string | null;
  }>`
    SELECT (SELECT signing_public_key FROM users WHERE id = ${op.actorUserId}) AS actor_key,
           (SELECT signing_public_key FROM users WHERE id = ${target}) AS target_key,
           l.payload_digest AS restored_digest,
           CASE WHEN l.op_id IS NULL THEN NULL
                ELSE (SELECT payload FROM ops WHERE id = ${op.id}) END AS stored_payload
    FROM (SELECT 1) AS one
    LEFT JOIN local_restored_ops l ON l.op_id = ${op.id}
  `.execute(trx);
  const row = r.rows[0];
  const actorKey = row?.actor_key ?? null;
  const targetKey = row?.target_key ?? null;
  if (restoredHere(op, row?.restored_digest ?? null, row?.stored_payload ?? null)) return 'ok';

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
 * A credential op whose payload this device replaced with a placeholder when it restored a backup
 * (ADR-011 §4): only on this device (the note is device-local), only a type a backup redacts, and
 * only the very placeholder the backup listed. Another device holds the original, which verifies.
 */
function restoredHere(op: Op, digest: string | null, stored: string | null): boolean {
  if (digest === null || stored === null || !REDACTABLE_OP_TYPES.has(op.type)) return false;
  try {
    return sha256HexSync(canonicalJson(JSON.parse(stored))) === digest;
  } catch {
    return false;
  }
}

/**
 * A person's new key with no signature by the old one counts only straight after a restore: the
 * device that wrote it restored a backup earlier in its own chain, nobody has written anything on
 * that device since (only its own upkeep), no key was set after that restore yet, and the op is
 * signed by the new key itself. Backups never carry the old key's secret half.
 */
async function keyAfterRestore(trx: DbOrTrx, op: Op, newPublicKey: string): Promise<boolean> {
  if (!opSignatureValid(op, newPublicKey)) return false;
  const r = await sql<{ restore_op: string | null; used: number; since: number }>`
    SELECT x.id AS restore_op,
           EXISTS (SELECT 1 FROM sync_conflicts c
                   WHERE c.kind = ${KEY_AFTER_RESTORE_CONFLICT} AND c.code = x.id
                     AND c.winner_id = ${op.actorUserId}) AS used,
           EXISTS (SELECT 1 FROM ops o
                   WHERE o.device_id = ${op.deviceId} AND o.seq > x.seq AND o.seq < ${op.seq}
                     AND o.actor_user_id <> ${SYSTEM_PRINCIPAL_ID}) AS since
    FROM (SELECT id, seq FROM ops
          WHERE device_id = ${op.deviceId} AND seq < ${op.seq} AND type = 'ledger.restored'
          ORDER BY seq DESC LIMIT 1) AS x
  `.execute(trx);
  const row = r.rows[0];
  return row?.restore_op != null && Number(row.used) === 0 && Number(row.since) === 0;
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

import {
  canonicalJson,
  computeOpHash,
  LOCKED_CREDENTIAL_HASH,
  REDACTABLE_OP_TYPES,
  redactCredentials,
  sha256Hex,
  type OpHashInput,
} from '@dawa/core';
import { BackupIntegrityError } from './errors.js';

/**
 * Leaves the credential hashes out of one op for a backup (ADR-011 §3, §4).
 *
 * Only `user.created` and `user.credential_set` ever hold credential hashes, so only those are
 * touched; any other op is copied as it is. BEFORE a credential op is changed, its own hash is
 * recomputed: a backup must never launder an edit. If an op was altered after it was written, the
 * backup is refused with `BackupIntegrityError` instead of recording a redaction that would later
 * pass as genuine. For the ops that are redacted, the sha256 of the new payload is returned so a
 * restored ledger can detect a later edit.
 */
export async function redactOpForBackup(
  op: OpHashInput & { hash: string },
): Promise<{ payload: unknown; digest: string | null }> {
  if (!REDACTABLE_OP_TYPES.has(op.type)) return { payload: op.payload, digest: null };
  const r = redactCredentials(op.payload, LOCKED_CREDENTIAL_HASH);
  if (!r.redacted) return { payload: op.payload, digest: null };
  const computed = await computeOpHash(op);
  if (computed !== op.hash) {
    throw new BackupIntegrityError(
      `The ledger failed its integrity check at ${op.type} ${op.id} (device ${op.deviceId}, record ${String(op.seq)}): it was changed after it was written. No backup was made. Run "Verify ledger integrity" on the Audit page and ask for help before backing up.`,
    );
  }
  return { payload: r.value, digest: await sha256Hex(canonicalJson(r.value)) };
}

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalJson } from './canonical.js';

export const GENESIS_HASH = '0'.repeat(64);

export interface OpHashInput {
  id: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
  seq: number;
  hlc: string;
  actorUserId: string;
  approverUserId?: string | null;
  type: string;
  payload: unknown;
  schemaVersion: number;
  prevHash: string;
}

export interface ChainedOp extends OpHashInput {
  hash: string;
}

export interface DeviceChainHead {
  seq: number;
  hash: string;
}

/**
 * Ops a backup may carry with the credential hashes replaced by the locked placeholder
 * (ADR-011 §4). Only these two types can ever be link-verified: nothing else (a sale, a stock
 * movement, a price) can hide behind the redaction list.
 */
export const REDACTABLE_OP_TYPES: ReadonlySet<string> = new Set([
  'user.created',
  'user.credential_set',
]);

/**
 * Ops whose payload an erasure on request may replace with a placeholder (ADR-024 section 6).
 * Kept apart from `REDACTABLE_OP_TYPES` on purpose: a backup's restore record can vouch only for
 * credential ops, and only a chained `patient.erased` op can vouch for these.
 */
export const SCRUBBABLE_OP_TYPES: ReadonlySet<string> = new Set(['patient.upserted']);

export interface VerifyChainOptions {
  /**
   * Credential ops restored from a backup, as `op id -> sha256 (hex) of its canonical payload` as
   * the backup recorded it. Their content hash cannot be recomputed (the original hash string is
   * gone, on purpose), so for these ops, and only if they are redactable credential ops, the check
   * is: correct `seq`, `prevHash` links to the op before, the stored `hash` is a well-formed
   * digest the NEXT op links to, AND the payload still hashes to the digest the backup recorded.
   * That digest lives in the hash-chained `ledger.restored` op, so editing a restored credential
   * op afterwards (a cashier made owner) is detected. What nothing can detect is an edit made
   * BEFORE the backup, which is why the backup refuses to redact an op whose own hash fails.
   */
  linkOnlyOps?: ReadonlyMap<string, string>;
  /**
   * Patient ops scrubbed by an erasure, as `op id -> sha256 (hex) of the placeholder payload`,
   * taken from the chained `patient.erased` ops. Checked like `linkOnlyOps`, for
   * `SCRUBBABLE_OP_TYPES` only.
   */
  scrubbedOps?: ReadonlyMap<string, string>;
}

export interface HashChainError {
  opId: string;
  deviceId: string;
  reason: 'seq_mismatch' | 'prev_hash_mismatch' | 'hash_mismatch';
  expected: string;
  actual: string;
}

/**
 * SHA-256 of the UTF-8 text, as lowercase hex. Synchronous `@noble/hashes` (already a dependency):
 * about 8x faster than an async WebCrypto digest per op, and the same bytes in the browser, Node
 * and Tauri (R1-P6: hashing was ~90% of `verifyLedgerIntegrity`).
 */
export function sha256HexSync(input: string): string {
  return bytesToHex(sha256(utf8ToBytes(input)));
}

/** `sha256HexSync`, kept async for the callers that await it (API compatibility). */
export function sha256Hex(input: string): Promise<string> {
  return Promise.resolve(sha256HexSync(input));
}

/**
 * Computes sha256(prevHash + canonicalJson(op without hash)) per PLAN §3.4.
 */
export function computeOpHash(op: OpHashInput): Promise<string> {
  return Promise.resolve(computeOpHashSync(op));
}

/** `computeOpHash` without the promise, for loops over many ops (verification, replay). */
export function computeOpHashSync(op: OpHashInput): string {
  const body = {
    id: op.id,
    tenantId: op.tenantId,
    branchId: op.branchId,
    deviceId: op.deviceId,
    seq: op.seq,
    hlc: op.hlc,
    actorUserId: op.actorUserId,
    ...(op.approverUserId != null ? { approverUserId: op.approverUserId } : {}),
    type: op.type,
    payload: op.payload,
    schemaVersion: op.schemaVersion,
    prevHash: op.prevHash,
  };
  return sha256HexSync(op.prevHash + canonicalJson(body));
}

/**
 * Verifies per-device hash-chain linkage, seq continuity, and SHA-256 digests across an array of ops.
 * Ops are grouped by deviceId and sorted by (seq ASC, id ASC) before verification.
 * Optional `initialHeads` allows verifying incremental sync batches starting from each device's
 * last known (seq, hash) head instead of GENESIS_HASH.
 */
export async function verifyHashChain(
  ops: readonly ChainedOp[],
  initialHeads?: ReadonlyMap<string, DeviceChainHead>,
  options: VerifyChainOptions = {},
): Promise<{
  valid: boolean;
  checkedCount: number;
  linkOnlyCount: number;
  errors: HashChainError[];
}> {
  const byDevice = new Map<string, ChainedOp[]>();
  for (const op of ops) {
    let list = byDevice.get(op.deviceId);
    if (!list) {
      list = [];
      byDevice.set(op.deviceId, list);
    }
    list.push(op);
  }

  const errors: HashChainError[] = [];
  let checkedCount = 0;
  let linkOnlyCount = 0;

  for (const [deviceId, deviceOps] of byDevice) {
    deviceOps.sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const head = initialHeads?.get(deviceId);
    let expectedSeq = (head?.seq ?? 0) + 1;
    let expectedPrev = head?.hash ?? GENESIS_HASH;

    for (const op of deviceOps) {
      checkedCount += 1;
      if (op.seq !== expectedSeq) {
        errors.push({
          opId: op.id,
          deviceId,
          reason: 'seq_mismatch',
          expected: String(expectedSeq),
          actual: String(op.seq),
        });
      }
      if (op.prevHash !== expectedPrev) {
        errors.push({
          opId: op.id,
          deviceId,
          reason: 'prev_hash_mismatch',
          expected: expectedPrev,
          actual: op.prevHash,
        });
      }
      const redactedDigest = REDACTABLE_OP_TYPES.has(op.type)
        ? options.linkOnlyOps?.get(op.id)
        : SCRUBBABLE_OP_TYPES.has(op.type)
          ? options.scrubbedOps?.get(op.id)
          : undefined;
      if (redactedDigest !== undefined) {
        linkOnlyCount += 1;
        const payloadDigest = sha256HexSync(canonicalJson(op.payload));
        if (payloadDigest !== redactedDigest) {
          errors.push({
            opId: op.id,
            deviceId,
            reason: 'hash_mismatch',
            expected: `payload digest ${redactedDigest}`,
            actual: payloadDigest,
          });
        }
        if (!/^[0-9a-f]{64}$/.test(op.hash)) {
          errors.push({
            opId: op.id,
            deviceId,
            reason: 'hash_mismatch',
            expected: '64 hex digits',
            actual: op.hash,
          });
        }
        expectedSeq = op.seq + 1;
        expectedPrev = op.hash;
        continue;
      }
      const computed = computeOpHashSync(op);
      if (op.hash !== computed) {
        errors.push({
          opId: op.id,
          deviceId,
          reason: 'hash_mismatch',
          expected: computed,
          actual: op.hash,
        });
      }
      expectedSeq = op.seq + 1;
      expectedPrev = op.hash;
    }
  }

  return {
    valid: errors.length === 0,
    checkedCount,
    linkOnlyCount,
    errors,
  };
}

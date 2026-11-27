import { canonicalJson } from './canonical.js';

export const GENESIS_HASH = '0'.repeat(64);

export interface OpHashInput {
  id: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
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

export interface HashChainError {
  opId: string;
  deviceId: string;
  reason: 'prev_hash_mismatch' | 'hash_mismatch';
  expected: string;
  actual: string;
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += (arr[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Computes sha256(prevHash + canonicalJson(op without hash)) per PLAN §3.4.
 */
export async function computeOpHash(op: OpHashInput): Promise<string> {
  const body = {
    id: op.id,
    tenantId: op.tenantId,
    branchId: op.branchId,
    deviceId: op.deviceId,
    hlc: op.hlc,
    actorUserId: op.actorUserId,
    ...(op.approverUserId != null ? { approverUserId: op.approverUserId } : {}),
    type: op.type,
    payload: op.payload,
    schemaVersion: op.schemaVersion,
    prevHash: op.prevHash,
  };
  return sha256Hex(op.prevHash + canonicalJson(body));
}

/**
 * Verifies per-device hash-chain linkage and SHA-256 digests across an array of ops.
 * Ops are grouped by deviceId and sorted by (hlc ASC, id ASC) before verification.
 */
export async function verifyHashChain(
  ops: readonly ChainedOp[],
): Promise<{ valid: boolean; checkedCount: number; errors: HashChainError[] }> {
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

  for (const [deviceId, deviceOps] of byDevice) {
    deviceOps.sort((a, b) => {
      if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let expectedPrev = GENESIS_HASH;
    for (const op of deviceOps) {
      checkedCount += 1;
      if (op.prevHash !== expectedPrev) {
        errors.push({
          opId: op.id,
          deviceId,
          reason: 'prev_hash_mismatch',
          expected: expectedPrev,
          actual: op.prevHash,
        });
      }
      const computed = await computeOpHash(op);
      if (op.hash !== computed) {
        errors.push({
          opId: op.id,
          deviceId,
          reason: 'hash_mismatch',
          expected: computed,
          actual: op.hash,
        });
      }
      expectedPrev = op.hash;
    }
  }

  return {
    valid: errors.length === 0,
    checkedCount,
    errors,
  };
}

import { unfinishedRestoreIds, type CommandBus, type Op } from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { type Kysely } from 'kysely';
import { fromUtf8, utf8 } from './bytes.js';
import { BackupFormatError, RestoreUnfinishedError } from './errors.js';
import { redactOpForBackup } from './redaction.js';
import { unknownOpTypes, updateAppMessage } from './snapshot.js';
import { keepRestoredOpHere } from './restore.js';

type Runner = Kysely<LedgerDatabase>;

/**
 * An op segment: the ledger ops one device wrote since the last upload, credential hashes
 * replaced by the locked placeholder (ADR-011 §3), sealed like a snapshot. Segments are the
 * "every few minutes" part of Drive backup; the daily snapshot is the base they apply on top of.
 */
export const SEGMENT_FORMAT = 'dawa-ops-segment';

export interface SegmentPayload {
  format: typeof SEGMENT_FORMAT;
  formatVersion: 1;
  deviceId: string;
  fromSeq: number;
  toSeq: number;
  createdAt: string;
  /** `op id -> sha256 of the placeholder payload` for the credential ops in this segment. */
  redactedOps: Record<string, string>;
  ops: Op[];
}

const MAX_OPS_PER_SEGMENT = 5_000;

/** The ops of `deviceId` after `afterSeq`, or null when there is nothing new. */
export async function buildSegment(
  db: Runner,
  deviceId: string,
  afterSeq: number,
  nowMs: number,
): Promise<{ payload: SegmentPayload; plaintext: Uint8Array } | null> {
  if ((await unfinishedRestoreIds(db)).length > 0) throw new RestoreUnfinishedError();
  const rows = await db
    .selectFrom('ops')
    .selectAll()
    .where('device_id', '=', deviceId)
    .where('seq', '>', afterSeq)
    .orderBy('seq', 'asc')
    .limit(MAX_OPS_PER_SEGMENT)
    .execute();
  if (rows.length === 0) return null;
  const redactedOps: Record<string, string> = {};
  const ops: Op[] = [];
  for (const r of rows) {
    const red = await redactOpForBackup({
      id: r.id,
      tenantId: r.tenant_id,
      branchId: r.branch_id,
      deviceId: r.device_id,
      seq: r.seq,
      hlc: r.hlc,
      actorUserId: r.actor_user_id,
      approverUserId: r.approver_user_id,
      type: r.type,
      payload: JSON.parse(r.payload) as unknown,
      schemaVersion: r.schema_version,
      prevHash: r.prev_hash,
      hash: r.hash,
    });
    if (red.digest !== null) redactedOps[r.id] = red.digest;
    ops.push({
      id: r.id,
      tenantId: r.tenant_id,
      branchId: r.branch_id,
      deviceId: r.device_id,
      seq: r.seq,
      hlc: r.hlc,
      actorUserId: r.actor_user_id,
      ...(r.approver_user_id ? { approverUserId: r.approver_user_id } : {}),
      type: r.type,
      payload: red.payload,
      schemaVersion: r.schema_version,
      prevHash: r.prev_hash,
      hash: r.hash,
    } as unknown as Op);
  }
  const payload: SegmentPayload = {
    format: SEGMENT_FORMAT,
    formatVersion: 1,
    deviceId,
    fromSeq: rows[0]?.seq ?? afterSeq + 1,
    toSeq: rows[rows.length - 1]?.seq ?? afterSeq,
    createdAt: new Date(nowMs).toISOString(),
    redactedOps,
    ops,
  };
  return { payload, plaintext: utf8(JSON.stringify(payload)) };
}

export function parseSegment(plaintext: Uint8Array): SegmentPayload {
  let p: SegmentPayload;
  try {
    p = JSON.parse(fromUtf8(plaintext)) as SegmentPayload;
  } catch {
    throw new BackupFormatError('This op segment is unreadable');
  }
  if (p.format !== SEGMENT_FORMAT || p.formatVersion !== 1 || !Array.isArray(p.ops)) {
    throw new BackupFormatError('This file is not a Dawa op segment');
  }
  const unknown = unknownOpTypes(p.ops.map((o) => String(o.type)));
  if (unknown.length > 0) throw new BackupFormatError(updateAppMessage(unknown));
  return p;
}

export interface SegmentApplyReport {
  applied: number;
  opsInserted: number;
  /** A segment that did not fit the chain (missing earlier ops): later ones were not applied. */
  stoppedAt: string | null;
  redactedOps: Record<string, string>;
}

/**
 * Replays segments (any order) onto a restored database through the command bus's own
 * remote-op path: each device's chain is verified from its stored head, projections are
 * updated, nothing is trusted blindly. Stops at the first segment that does not continue the
 * chain, because everything after it would be unverifiable.
 */
export async function applySegments(
  bus: CommandBus,
  segments: readonly { name: string; payload: SegmentPayload }[],
  nowMs: number,
  /**
   * The restore these segments belong to. Each segment's redacted credential ops are recorded
   * (with `restoreId`) in the SAME transaction that ingests the segment, so a restore cut short
   * after some segments still knows what it redacted and can finish its chained record.
   */
  restoreId?: string,
): Promise<SegmentApplyReport> {
  const ordered = [...segments].sort(
    (a, b) =>
      a.payload.deviceId.localeCompare(b.payload.deviceId) || a.payload.fromSeq - b.payload.fromSeq,
  );
  const report: SegmentApplyReport = {
    applied: 0,
    opsInserted: 0,
    stoppedAt: null,
    redactedOps: {},
  };
  for (const seg of ordered) {
    try {
      const { inserted } = await bus.ingestRemoteOps(seg.payload.ops, nowMs, {
        linkOnlyOps: new Map(Object.entries(seg.payload.redactedOps ?? {})),
        afterApply: async (trx) => {
          if (!restoreId) return;
          for (const [opId, digest] of Object.entries(seg.payload.redactedOps ?? {})) {
            await trx
              .insertInto('redacted_ops')
              .values({ op_id: opId, restore_id: restoreId, payload_digest: digest })
              .onConflict((oc) => oc.column('op_id').doNothing())
              .execute();
            await keepRestoredOpHere(trx, opId, restoreId, digest);
          }
        },
      });
      report.applied += 1;
      report.opsInserted += inserted;
      Object.assign(report.redactedOps, seg.payload.redactedOps ?? {});
    } catch {
      report.stoppedAt = seg.name;
      break;
    }
  }
  return report;
}

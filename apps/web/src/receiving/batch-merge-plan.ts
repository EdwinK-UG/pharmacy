import {
  batchNoKey,
  decideBatchMerge,
  type BatchMergeCandidate,
  type BatchMergeDecision,
} from '@dawa/core';

/**
 * Which lines of a goods received note add to a batch the product already has (ADR-022, part C).
 * Pure: the screen shows the result (a line that adds to an existing batch, or an amber question)
 * and the post step turns it into batch ids. Nothing is merged silently across a different expiry.
 */

export interface PlanInput {
  /** Stable per line (the draft row id). */
  rowKey: string;
  productId: string | null;
  /** The batch number as typed or read (not yet normalised). */
  batchNo: string;
  /** What the line will be stored with (YYYY-MM-DD). */
  expiryDate: string;
  /** Received base units; a line that receives nothing makes no batch. */
  qtyBase: number;
  /** An automatic batch id will be made for this line: never merged. */
  willBeAuto: boolean;
}

export type StaffChoice = 'existing' | 'separate';

export type PlanLine =
  | { rowKey: string; action: 'new' }
  /** Adds to a batch that is already in stock. */
  | { rowKey: string; action: 'existing'; existing: BatchMergeCandidate; expiryChanged: boolean }
  /** The same batch appears twice on this note: the second adds to the first. */
  | {
      rowKey: string;
      action: 'same_note';
      withRow: string;
      /** The batch's expiry: the earlier line's, which this line is received under. */
      expiryDate: string;
      /** This line's own expiry differed: the earlier line's is kept, and the screen says so. */
      expiryChanged: boolean;
    }
  /** Staff must choose before this can be posted. */
  | {
      rowKey: string;
      action: 'ask';
      reason: 'expiry' | 'status';
      existing: BatchMergeCandidate;
    }
  | { rowKey: string; action: 'skip' };

/** A choice applies only to the line, batch number, expiry and product it was made for. */
export function choiceKey(
  i: Pick<PlanInput, 'rowKey' | 'productId' | 'batchNo' | 'expiryDate'>,
): string {
  return `${i.rowKey}|${i.productId ?? ''}|${batchNoKey(i.batchNo)}|${i.expiryDate}`;
}

export function planGrnBatches(
  lines: readonly PlanInput[],
  existing: readonly BatchMergeCandidate[],
  choices: Readonly<Record<string, StaffChoice | undefined>>,
): PlanLine[] {
  // Batches this note itself creates are candidates for its later lines.
  const known: BatchMergeCandidate[] = [...existing];
  const rowOfVirtual = new Map<string, string>();
  const out: PlanLine[] = [];
  for (const l of lines) {
    if (!l.productId || l.qtyBase <= 0) {
      out.push({ rowKey: l.rowKey, action: 'skip' });
      continue;
    }
    const decision: BatchMergeDecision = decideBatchMerge(known, {
      productId: l.productId,
      batchNo: l.batchNo,
      expiryDate: l.expiryDate,
      batchAuto: l.willBeAuto,
    });
    const makeNew = (): PlanLine => {
      const virtualId = `note:${l.rowKey}`;
      if (!l.willBeAuto && batchNoKey(l.batchNo) !== '') {
        known.push({
          id: virtualId,
          productId: l.productId as string,
          batchNo: l.batchNo,
          expiryDate: l.expiryDate,
          status: 'available',
          batchAuto: false,
        });
        rowOfVirtual.set(virtualId, l.rowKey);
      }
      return { rowKey: l.rowKey, action: 'new' };
    };
    if (decision.kind === 'new') {
      out.push(makeNew());
    } else if (decision.kind === 'merge') {
      const withRow = rowOfVirtual.get(decision.batchId);
      if (withRow) {
        out.push({
          rowKey: l.rowKey,
          action: 'same_note',
          withRow,
          expiryDate: l.expiryDate,
          expiryChanged: false,
        });
      } else {
        const hit = known.find((b) => b.id === decision.batchId) as BatchMergeCandidate;
        out.push({ rowKey: l.rowKey, action: 'existing', existing: hit, expiryChanged: false });
      }
    } else {
      const choice = choices[choiceKey({ ...l })];
      if (choice === 'separate') out.push(makeNew());
      else if (choice === 'existing' && decision.kind === 'expiry_conflict') {
        const withRow = rowOfVirtual.get(decision.existing.id);
        if (withRow) {
          out.push({
            rowKey: l.rowKey,
            action: 'same_note',
            withRow,
            expiryDate: decision.existing.expiryDate,
            expiryChanged: true,
          });
        } else {
          out.push({
            rowKey: l.rowKey,
            action: 'existing',
            existing: decision.existing,
            expiryChanged: true,
          });
        }
      } else {
        out.push({
          rowKey: l.rowKey,
          action: 'ask',
          reason: decision.kind === 'expiry_conflict' ? 'expiry' : 'status',
          existing: decision.existing,
        });
      }
    }
  }
  return out;
}

/** The rows that still need a choice before the note can be posted. */
export function pendingQuestions(plan: readonly PlanLine[]): PlanLine[] {
  return plan.filter((p) => p.action === 'ask');
}

import type { ChainedSyncOp, OpRelay } from './index.js';

/**
 * An in-memory relay with the same rules as the cloud one (ADR-025): it appends a device's ops
 * only if they continue the chain it holds for that device, and serves everything in acceptance
 * order. For tests, and as the reference the real relays are checked against.
 */
export class MemoryRelay implements OpRelay {
  readonly kind = 'cloud' as const;
  readonly id = `memory:${Math.random().toString(36).slice(2)}`;
  readonly log: ChainedSyncOp[] = [];
  private readonly heads = new Map<
    string,
    { seq: number; hash: string; ids: Map<number, string> }
  >();
  /** While true, every call fails as a dropped connection would. */
  offline = false;

  push(deviceId: string, ops: readonly ChainedSyncOp[]): Promise<{ acceptedSeq: number }> {
    if (this.offline) return Promise.reject(new Error('offline'));
    let head = this.heads.get(deviceId);
    if (!head) {
      head = { seq: 0, hash: '0'.repeat(64), ids: new Map() };
      this.heads.set(deviceId, head);
    }
    for (const op of ops) {
      if (op.deviceId !== deviceId) break;
      if (op.seq <= head.seq) {
        // Already held: fine if it is the same op (a retry), otherwise stop here.
        if (head.ids.get(op.seq) !== op.id) break;
        continue;
      }
      if (op.seq !== head.seq + 1 || op.prevHash !== head.hash) break;
      this.log.push(op);
      head.seq = op.seq;
      head.hash = op.hash;
      head.ids.set(op.seq, op.id);
    }
    return Promise.resolve({ acceptedSeq: head.seq });
  }

  /**
   * The relay as one device sees it: the cloud relay knows the caller from its device proof, so a
   * pull leaves that device's own ops out unless asked.
   */
  view(deviceId: string): OpRelay {
    return {
      kind: this.kind,
      id: this.id,
      push: (d, ops) => this.push(d, ops),
      pull: (cursor, limit, options) => this.pullAs(deviceId, cursor, limit, options),
    };
  }

  /** Everything, own ops included (a caller that is no device: tests, tools). */
  pull(
    cursor: string | null,
    limit: number,
  ): Promise<{ ops: ChainedSyncOp[]; cursor: string; more: boolean }> {
    return this.pullAs(null, cursor, limit);
  }

  private pullAs(
    own: string | null,
    cursor: string | null,
    limit: number,
    options: { includeOwnAfterSeq?: number } = {},
  ): Promise<{ ops: ChainedSyncOp[]; cursor: string; more: boolean }> {
    if (this.offline) return Promise.reject(new Error('offline'));
    const from = cursor === null ? 0 : Number(cursor);
    const slice = this.log.slice(from, from + limit);
    const next = from + slice.length;
    const ops = slice.filter(
      (o) =>
        o.deviceId !== own ||
        (options.includeOwnAfterSeq !== undefined && o.seq > options.includeOwnAfterSeq),
    );
    return Promise.resolve({ ops, cursor: String(next), more: next < this.log.length });
  }
}

import type { ChainedSyncOp, OpRelay, RelayPullResult, RelayPushResult } from './index.js';

/**
 * An in-memory relay with the same rules as the cloud one (ADR-025): it appends a device's ops
 * only if they continue the chain it holds for that device, and serves everything in acceptance
 * order. For tests, and as the reference the real relays are checked against.
 */
export class MemoryRelay implements OpRelay {
  readonly kind = 'cloud' as const;
  readonly relayId = `memory:${Math.random().toString(36).slice(2)}`;
  readonly log: ChainedSyncOp[] = [];
  private readonly heads = new Map<
    string,
    { seq: number; hash: string; ids: Map<number, string> }
  >();
  /** While true, every call fails as a dropped connection would. */
  offline = false;
  /** Cursors are `<epoch>:<n>`, as the cloud relay's (ADR-026). */
  private epoch = Math.random().toString(16).slice(2, 10);

  /**
   * Tests: the relay is rebuilt (compacted, or restored from its own backup) with what `keep`
   * returns: a new epoch, so every device's cursor is refused and its pull starts again.
   */
  rebuild(keep: (op: ChainedSyncOp) => boolean = () => true): void {
    const kept = this.log.filter(keep);
    this.log.length = 0;
    this.heads.clear();
    for (const op of kept) {
      const head = this.heads.get(op.deviceId) ?? { seq: 0, hash: '0'.repeat(64), ids: new Map() };
      this.heads.set(op.deviceId, head);
      if (op.seq !== head.seq + 1) continue; // a chain cut short stays cut
      this.log.push(op);
      head.seq = op.seq;
      head.hash = op.hash;
      head.ids.set(op.seq, op.id);
    }
    this.epoch = Math.random().toString(16).slice(2, 10);
  }

  push(deviceId: string, ops: readonly ChainedSyncOp[]): Promise<RelayPushResult> {
    if (this.offline) return Promise.reject(new Error('offline'));
    let head = this.heads.get(deviceId);
    if (!head) {
      head = { seq: 0, hash: '0'.repeat(64), ids: new Map() };
      this.heads.set(deviceId, head);
    }
    for (const op of ops) {
      if (op.deviceId !== deviceId) break;
      if (op.seq <= head.seq) {
        // Already held: fine if it is the same op (a retry), otherwise two histories.
        if (head.ids.get(op.seq) !== op.id) {
          return Promise.resolve({ acceptedSeq: head.seq, conflict: 'fork' });
        }
        continue;
      }
      if (op.seq > head.seq + 1) return Promise.resolve({ acceptedSeq: head.seq, conflict: 'gap' });
      if (op.prevHash !== head.hash) {
        return Promise.resolve({ acceptedSeq: head.seq, conflict: 'fork' });
      }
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
      relayId: this.relayId,
      push: (d, ops) => this.push(d, ops),
      pull: (cursor, limit, options) => this.pullAs(deviceId, cursor, limit, options),
    };
  }

  /** Everything, own ops included (a caller that is no device: tests, tools). */
  pull(cursor: string | null, limit: number): Promise<RelayPullResult> {
    return this.pullAs(null, cursor, limit);
  }

  private pullAs(
    own: string | null,
    cursor: string | null,
    limit: number,
    options: { includeOwnAfterSeq?: number } = {},
  ): Promise<RelayPullResult> {
    if (this.offline) return Promise.reject(new Error('offline'));
    let from = 0;
    let reset = false;
    if (cursor !== null) {
      const [epoch, n] = cursor.split(':');
      if (epoch === this.epoch && Number(n) <= this.log.length) from = Number(n);
      else reset = true; // another log: start again (the cloud adapter's `reset`)
    }
    const slice = this.log.slice(from, from + limit);
    const next = from + slice.length;
    const ops = slice.filter(
      (o) =>
        o.deviceId !== own ||
        (options.includeOwnAfterSeq !== undefined && o.seq > options.includeOwnAfterSeq),
    );
    return Promise.resolve({
      ops,
      cursor: `${this.epoch}:${String(next)}`,
      more: next < this.log.length,
      ...(reset ? { reset: true as const } : {}),
    });
  }
}

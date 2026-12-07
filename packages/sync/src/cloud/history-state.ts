/** Removed-history checkpoints are local to one relay, licence and verification scope. */
import type { SyncStateStore } from './transport.js';

export const HISTORY_OP_LIMIT = 5_000_000;
const HASH_RANGE_SIZE = 256;

export interface HistoryPosition {
  through: number;
  hash: string;
  epoch?: string;
  retry?: { at: number; attempts: number; missing: 'batch' | 'erase' | 'fork' };
}

export const GENESIS_HASH = '0'.repeat(64);

/** Start at one minute, double on each unsuccessful retry, and cap at one hour. */
export function historyRetry(attempts: number): number {
  return Math.min(60 * 60_000, 60_000 * 2 ** (attempts - 1));
}

export class HistoryState {
  constructor(
    private readonly store: SyncStateStore,
    private readonly key: string,
  ) {}

  async position(): Promise<HistoryPosition> {
    const saved = await this.store.get(this.key);
    return saved ? (JSON.parse(saved) as HistoryPosition) : { through: 0, hash: GENESIS_HASH };
  }

  async save(position: HistoryPosition): Promise<void> {
    await this.store.set(this.key, JSON.stringify(position));
  }

  private async range(start: number): Promise<string[]> {
    const saved = await this.store.get(`${this.key}:range:${String(start)}`);
    return saved ? saved.split(',') : [];
  }

  /** A crash can leave extra hashes after the checkpoint. The next write replaces that suffix. */
  async append(position: HistoryPosition, hashes: readonly string[], epoch: string): Promise<void> {
    for (let i = 0; i < hashes.length; ) {
      const seq = position.through + i;
      const offset = seq % HASH_RANGE_SIZE;
      const start = seq - offset;
      const prefix = offset === 0 ? [] : (await this.range(start)).slice(0, offset);
      if (prefix.length !== offset)
        throw new Error('A removed history checkpoint is missing hashes');
      const part = hashes.slice(i, i + HASH_RANGE_SIZE - offset);
      await this.store.set(`${this.key}:range:${String(start)}`, [...prefix, ...part].join(','));
      i += part.length;
    }
    const last = hashes.at(-1);
    if (last !== undefined) {
      await this.save({ through: position.through + hashes.length, hash: last, epoch });
    }
  }

  async matches(ops: readonly { seq: number; hash: string }[]): Promise<boolean> {
    let start = -1;
    let hashes: string[] = [];
    for (const op of ops) {
      const offset = (op.seq - 1) % HASH_RANGE_SIZE;
      const range = op.seq - 1 - offset;
      if (range !== start) {
        hashes = await this.range(range);
        start = range;
      }
      if (hashes[offset] !== op.hash) return false;
    }
    return true;
  }
}

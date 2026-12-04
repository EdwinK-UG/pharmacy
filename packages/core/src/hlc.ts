export interface ParsedHlc {
  wallMs: number;
  counter: number;
  deviceId: string;
}

const HLC_REGEX = /^(\d{13})-([0-9a-f]{4})-(.+)$/;

/** The largest wall time an HLC can carry (13 digits, the year 2286). */
export const MAX_HLC_WALL_MS = 9_999_999_999_999;

export function formatHlc(wallMs: number, counter: number, deviceId: string): string {
  // 13 digits, always: the ledger is ordered by comparing HLC strings, so a 14-digit time (a
  // device clock set ~280 years ahead) would sort BEFORE every real op (review #84).
  if (!Number.isSafeInteger(wallMs) || wallMs < 0 || wallMs > MAX_HLC_WALL_MS) {
    throw new RangeError(`Invalid HLC wallMs: ${String(wallMs)}`);
  }
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffff) {
    throw new RangeError(`HLC counter out of range [0, 65535]: ${String(counter)}`);
  }
  if (!deviceId || deviceId.includes(' ')) {
    throw new Error(`Invalid HLC deviceId: ${deviceId}`);
  }
  return `${String(wallMs).padStart(13, '0')}-${counter.toString(16).padStart(4, '0')}-${deviceId}`;
}

export function parseHlc(hlc: string): ParsedHlc {
  const m = HLC_REGEX.exec(hlc);
  if (!m?.[1] || !m[2] || !m[3]) {
    throw new Error(`Malformed HLC string: ${hlc}`);
  }
  return {
    wallMs: Number(m[1]),
    counter: Number.parseInt(m[2], 16),
    deviceId: m[3],
  };
}

/**
 * Total deterministic lexicographical comparison of two HLC timestamps.
 */
export function compareHlc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Hybrid Logical Clock producing strictly monotonic, lexicographically sortable timestamps
 * of the form "<wallms>-<counter>-<deviceId>" (PLAN §3.4).
 */
export class HlcClock {
  private lastWallMs = 0;
  private counter = 0;

  /** Highest wall time this clock has issued or seen: a floor for "now" that a wrong PC clock cannot undercut. */
  get highestWallMs(): number {
    return this.lastWallMs;
  }

  constructor(private readonly deviceId: string) {
    if (!deviceId) throw new Error('HlcClock requires a non-empty deviceId');
  }

  /**
   * Seeds the clock from a previously persisted HLC so restarts with a backwards
   * system clock never produce lower HLC timestamps.
   */
  seed(hlc: string): void {
    const parsed = parseHlc(hlc);
    if (
      parsed.wallMs > this.lastWallMs ||
      (parsed.wallMs === this.lastWallMs && parsed.counter > this.counter)
    ) {
      this.lastWallMs = parsed.wallMs;
      this.counter = parsed.counter;
    }
  }

  private incrementCounter(): void {
    if (this.counter >= 0xffff) {
      this.lastWallMs += 1;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
  }

  tick(nowMs: number = Date.now()): string {
    if (nowMs > this.lastWallMs) {
      this.lastWallMs = nowMs;
      this.counter = 0;
    } else {
      this.incrementCounter();
    }
    return formatHlc(this.lastWallMs, this.counter, this.deviceId);
  }

  receive(remoteHlc: string, nowMs: number = Date.now()): string {
    const remote = parseHlc(remoteHlc);
    const maxWall = Math.max(nowMs, this.lastWallMs, remote.wallMs);

    if (maxWall === this.lastWallMs && maxWall === remote.wallMs) {
      this.counter = Math.max(this.counter, remote.counter);
      this.incrementCounter();
    } else if (maxWall === this.lastWallMs) {
      this.incrementCounter();
    } else if (maxWall === remote.wallMs) {
      this.lastWallMs = remote.wallMs;
      this.counter = remote.counter;
      this.incrementCounter();
    } else {
      this.lastWallMs = maxWall;
      this.counter = 0;
    }

    return formatHlc(this.lastWallMs, this.counter, this.deviceId);
  }
}

import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical.js';
import { computeOpHash, GENESIS_HASH, verifyHashChain, type ChainedOp } from './hash-chain.js';
import { compareHlc, HlcClock, parseHlc } from './hlc.js';
import { generateUlid, isValidUlid, ulidTimestamp } from './ulid.js';

describe('@dawa/core ULID, HLC, canonical JSON, and SHA-256 hash chain', () => {
  it('generates monotonic valid ULIDs within the same millisecond', () => {
    const ts = 1_764_268_800_000;
    const ids = Array.from({ length: 50 }, () => generateUlid(ts));
    for (let i = 0; i < ids.length; i++) {
      const cur = ids[i] ?? '';
      expect(isValidUlid(cur)).toBe(true);
      expect(ulidTimestamp(cur)).toBe(ts);
      if (i > 0) {
        const prev = ids[i - 1] ?? '';
        expect(cur > prev).toBe(true);
      }
    }
  });

  it('maintains HLC monotonicity across clock skew and remote receives', () => {
    const devA = new HlcClock('dev-a');
    const h1 = devA.tick(1_700_000_000_000);
    // Wall clock jumps backwards — HLC must still strictly advance
    const h2 = devA.tick(1_699_999_999_000);
    expect(compareHlc(h1, h2)).toBe(-1);
    expect(parseHlc(h2).counter).toBe(1);

    // Receive a remote clock 60s ahead
    const devB = new HlcClock('dev-b');
    const remote = devB.tick(1_700_000_060_000);
    const merged = devA.receive(remote, 1_700_000_001_000);
    expect(compareHlc(remote, merged)).toBe(-1);
    expect(parseHlc(merged).wallMs).toBe(1_700_000_060_000);
    expect(parseHlc(merged).counter).toBe(1);
  });

  it('rolls over logical wallMs on HLC counter overflow instead of throwing', () => {
    const clock = new HlcClock('dev-overflow');
    // Seed directly at counter 0xffff
    clock.seed('1700000000000-ffff-dev-overflow');
    // Wall clock is behind stored wallMs; tick must advance wallMs by 1 and reset counter to 0
    const next = clock.tick(1_699_999_000_000);
    const parsed = parseHlc(next);
    expect(parsed.wallMs).toBe(1_700_000_000_001);
    expect(parsed.counter).toBe(0);
    expect(compareHlc('1700000000000-ffff-dev-overflow', next)).toBe(-1);

    // Also test receive() when remote is at 0xffff
    const receiver = new HlcClock('dev-recv');
    const received = receiver.receive('1700000005000-ffff-dev-remote', 1_699_999_000_000);
    const parsedRecv = parseHlc(received);
    expect(parsedRecv.wallMs).toBe(1_700_000_005_001);
    expect(parsedRecv.counter).toBe(0);
    expect(compareHlc('1700000005000-ffff-dev-remote', received)).toBe(-1);
  });

  it('produces key-order-independent canonical JSON and detects hash-chain tampering', async () => {
    expect(canonicalJson({ b: 2, a: [1, { y: true, x: null }] })).toBe(
      canonicalJson({ a: [1, { x: null, y: true }], b: 2 }),
    );

    const clock = new HlcClock('dev-1');
    const ops: ChainedOp[] = [];
    let prevHash = GENESIS_HASH;

    for (let i = 0; i < 3; i++) {
      const base = {
        id: generateUlid(1_700_000_000_000 + i),
        tenantId: 'ten-1',
        branchId: 'br-1',
        deviceId: 'dev-1',
        seq: i + 1,
        hlc: clock.tick(1_700_000_000_000 + i),
        actorUserId: 'usr-1',
        type: 'product.upserted',
        payload: { seq: i },
        schemaVersion: 1,
        prevHash,
      };
      const hash = await computeOpHash(base);
      ops.push({ ...base, hash });
      prevHash = hash;
    }

    expect((await verifyHashChain(ops)).valid).toBe(true);

    // Tamper with middle op payload
    const tampered = ops.map((o, idx) => (idx === 1 ? { ...o, payload: { seq: 999 } } : o));
    const report = await verifyHashChain(tampered);
    expect(report.valid).toBe(false);
    expect(report.errors[0]?.reason).toBe('hash_mismatch');
  });
});

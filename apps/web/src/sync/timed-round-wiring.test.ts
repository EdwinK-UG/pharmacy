/**
 * R2-P7 (review #159): `SyncService.start` asks the relay on its timer only as often as
 * `timedRoundDue` allows: every tick while someone uses the device, every `POLL_QUIET_MS` once
 * nobody has for `POLL_QUIET_AFTER_MS`. Fake timers; a made-up device and an in-memory relay.
 */
import { CommandBus } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { MemoryRelay, POLL_QUIET_AFTER_MS, POLL_QUIET_MS } from '@dawa/sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncService } from './service.js';

const DEVICE = 'dev-web-tm000001';
const TICK_MS = 20_000;

beforeEach(() => {
  const noop = () => undefined;
  vi.stubGlobal('window', { addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('navigator', { onLine: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function started(quietMs: number) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, DEVICE, 'unenforced');
  const relay = new MemoryRelay().view(DEVICE);
  let pulls = 0;
  const pull: typeof relay.pull = (...args) => {
    pulls += 1;
    return relay.pull(...args);
  };
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  let clock = 1_800_000_000_000;
  const sync = new SyncService({
    db,
    bus,
    deviceId: DEVICE,
    relay: { ...relay, pull },
    now: () => clock,
    quietMs: () => quietMs,
    isIdle: () => false,
  });
  sync.start();
  // The first round, at start.
  await vi.advanceTimersByTimeAsync(0);
  const advance = async (ms: number) => {
    for (let t = 0; t < ms; t += TICK_MS) {
      clock += TICK_MS;
      await vi.advanceTimersByTimeAsync(TICK_MS);
    }
  };
  return {
    pulls: () => pulls,
    advance,
    stop: async () => {
      sync.stop();
      vi.useRealTimers();
      await db.destroy();
    },
  };
}

describe('the background round timer (R2-P7)', () => {
  it('asks the relay on every tick while someone uses the device', async () => {
    const s = await started(0);
    try {
      const first = s.pulls();
      expect(first).toBeGreaterThanOrEqual(1);
      await s.advance(3 * TICK_MS);
      expect(s.pulls()).toBe(first + 3);
    } finally {
      await s.stop();
    }
  });

  it('asks only every POLL_QUIET_MS once nobody has used it for POLL_QUIET_AFTER_MS', async () => {
    const s = await started(POLL_QUIET_AFTER_MS + 1);
    try {
      const first = s.pulls();
      expect(first).toBeGreaterThanOrEqual(1);
      await s.advance(POLL_QUIET_MS - TICK_MS);
      expect(s.pulls()).toBe(first);
      await s.advance(TICK_MS);
      expect(s.pulls()).toBe(first + 1);
    } finally {
      await s.stop();
    }
  });
});

import { POLL_QUIET_AFTER_MS, POLL_QUIET_MS } from '@dawa/sync';
import { describe, expect, it } from 'vitest';
import { quietForMs, setCartOpen } from './activity.js';
import { timedRoundDue } from './service.js';

describe('background rounds on an unattended device (R2-P7)', () => {
  const t0 = 1_000_000_000;

  it('runs every tick while someone uses the device', () => {
    expect(timedRoundDue(t0 + 20_000, 0, t0)).toBe(true);
    expect(timedRoundDue(t0 + 20_000, POLL_QUIET_AFTER_MS - 1, t0)).toBe(true);
  });

  it('runs every 5 minutes once nobody has used it for 10', () => {
    const quiet = POLL_QUIET_AFTER_MS + 1;
    expect(timedRoundDue(t0 + 20_000, quiet, t0)).toBe(false);
    expect(timedRoundDue(t0 + POLL_QUIET_MS - 1, quiet, t0)).toBe(false);
    expect(timedRoundDue(t0 + POLL_QUIET_MS, quiet, t0)).toBe(true);
    // The first round always runs.
    expect(timedRoundDue(t0, quiet, null)).toBe(true);
  });

  it('a cart in progress means the device is in use', () => {
    setCartOpen(true);
    expect(quietForMs(Date.now() + 60 * 60_000)).toBe(0);
    setCartOpen(false);
    expect(quietForMs(Date.now() + 60 * 60_000)).toBeGreaterThanOrEqual(60 * 60_000);
  });
});

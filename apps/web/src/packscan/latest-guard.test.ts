import { describe, expect, it } from 'vitest';
import { createLatestGuard } from './latest-guard.js';

describe('createLatestGuard', () => {
  it('only the newest read may deliver', () => {
    const g = createLatestGuard();
    const a = g.next();
    const b = g.next();
    expect(g.isCurrent(a)).toBe(false);
    expect(g.isCurrent(b)).toBe(true);
  });

  it('invalidate (form closed, clear) cancels a read still running', () => {
    const g = createLatestGuard();
    const a = g.next();
    g.invalidate();
    expect(g.isCurrent(a)).toBe(false);
    expect(g.isCurrent(g.next())).toBe(true);
  });
});

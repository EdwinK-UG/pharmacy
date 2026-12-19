import { evaluateLicence } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { keepLicenceStatus } from './same-status.js';

describe('the licence status kept after a refresh (review R3-P9)', () => {
  const now = Date.UTC(2026, 11, 10);
  const none = () => evaluateLicence({ verification: null, nowMs: now });

  it('is the previous object when nothing in the status changed', () => {
    const prev = none();
    const next = none();
    expect(next).not.toBe(prev);
    expect(keepLicenceStatus(prev, next)).toBe(prev);
  });

  it('is the new object when any field changed, nested ones included', () => {
    const prev = none();
    expect(keepLicenceStatus(prev, { ...prev, daysRemaining: 3 })).not.toBe(prev);
    expect(keepLicenceStatus(prev, { ...prev, features: ['wholesale'] })).not.toBe(prev);
    const withIdentity = {
      ...prev,
      identity: {
        legalName: 'Demo Pharmacy Ltd',
        tradingName: 'Demo Pharmacy',
        premisesLicenceNo: 'DEMO-0001',
        address: 'Plot 1, Demo Road',
        tin: null,
      },
    };
    const renamed = {
      ...withIdentity,
      identity: { ...withIdentity.identity, tradingName: 'Demo Pharmacy 2' },
    };
    expect(keepLicenceStatus(withIdentity, renamed)).toBe(renamed);
    expect(keepLicenceStatus(withIdentity, { ...withIdentity })).toBe(withIdentity);
  });

  it('the first status, and a status going away, are taken as they come', () => {
    const next = none();
    expect(keepLicenceStatus(null, next)).toBe(next);
    expect(keepLicenceStatus(next, null)).toBe(null);
  });
});

import { describe, expect, it } from 'vitest';
import {
  addDays,
  evaluateLicence,
  kampalaDate,
  SUBSCRIPTION_GRACE_DAYS,
  verifyLicence,
  type LicenceVerification,
} from './index.js';
import { ephemeralIssuer } from './testing.js';

const issuer = ephemeralIssuer();
const at = (iso: string, hourUtc = 9) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d, hourUtc);
};
const verified = (l: unknown): LicenceVerification => verifyLicence(l, [issuer.publicKeyHex]);

describe('licence lapse rules (REVIEW_GUIDE §2)', () => {
  describe('perpetual licence', () => {
    const l = issuer.issue('perpetual', { maintenanceUntil: '2027-12-01' });

    it('is fully active while maintenance runs, including its last day', () => {
      for (const day of ['2026-06-01', '2027-12-01']) {
        const s = evaluateLicence({ verification: verified(l), nowMs: at(day) });
        expect(s).toMatchObject({
          state: 'active',
          canSell: true,
          canWrite: true,
          canUpdate: true,
        });
      }
    });

    it('NEVER blocks sales when maintenance has expired: it only stops updates', () => {
      for (const day of ['2027-12-02', '2028-06-01', '2040-01-01', '2099-12-31']) {
        const s = evaluateLicence({ verification: verified(l), nowMs: at(day) });
        expect(s.state).toBe('maintenance_lapsed');
        expect(s.canSell).toBe(true);
        expect(s.canWrite).toBe(true);
        expect(s.canUpdate).toBe(false);
        expect(s.canExport).toBe(true);
        expect(s.tampered).toBe(false);
        expect(s.identity?.legalName).toBe('SAMPLE PHARMACY LIMITED');
      }
    });

    it('with no maintenance date, updates stay allowed', () => {
      const none = issuer.issue('perpetual');
      const s = evaluateLicence({ verification: verified(none), nowMs: at('2050-01-01') });
      expect(s).toMatchObject({ state: 'active', canUpdate: true, daysRemaining: null });
    });
  });

  describe('subscription licence', () => {
    const l = issuer.issue('subscription', { validUntil: '2026-06-30' });
    const status = (day: string) => evaluateLicence({ verification: verified(l), nowMs: at(day) });

    it('is active through validUntil', () => {
      expect(status('2026-06-30')).toMatchObject({
        state: 'active',
        canSell: true,
        canUpdate: true,
      });
    });

    it('keeps selling for exactly 30 days after it lapses (grace), without updates', () => {
      expect(SUBSCRIPTION_GRACE_DAYS).toBe(30);
      expect(addDays('2026-06-30', 30)).toBe('2026-07-30');
      for (const day of ['2026-07-01', '2026-07-15', '2026-07-30']) {
        expect(status(day)).toMatchObject({
          state: 'grace',
          canSell: true,
          canWrite: true,
          canUpdate: false,
          canExport: true,
        });
      }
      expect(status('2026-07-30').daysRemaining).toBe(0);
    });

    it('goes read-only on day 31: no sales, no writes, export still allowed', () => {
      for (const day of ['2026-07-31', '2027-01-01', '2035-01-01']) {
        expect(status(day)).toMatchObject({
          state: 'read_only',
          canSell: false,
          canWrite: false,
          canUpdate: false,
          canExport: true,
          tampered: false,
        });
      }
    });

    it('counts days in Africa/Kampala, not UTC', () => {
      // 21:30 UTC on 30 June is already 1 July in Kampala (UTC+3): grace, not active.
      const ms = Date.UTC(2026, 5, 30, 21, 30);
      expect(kampalaDate(ms)).toBe('2026-07-01');
      expect(evaluateLicence({ verification: verified(l), nowMs: ms }).state).toBe('grace');
      // 20:59 UTC is still 30 June in Kampala.
      expect(
        evaluateLicence({ verification: verified(l), nowMs: Date.UTC(2026, 5, 30, 20, 59) }).state,
      ).toBe('active');
    });
  });

  describe('tampered, damaged or missing licences', () => {
    it('blocks sales when the file was edited, but data export still works', () => {
      const edited = JSON.parse(JSON.stringify(issuer.issue('perpetual')));
      edited.tenant.legalName = 'RESOLD TO SOMEONE ELSE LIMITED';
      const s = evaluateLicence({ verification: verified(edited), nowMs: at('2026-02-01') });
      expect(s).toMatchObject({
        state: 'invalid',
        tampered: true,
        canSell: false,
        canExport: true,
        identity: null,
      });
    });

    it('never exposes identity from a licence that failed verification', () => {
      const edited = JSON.parse(
        JSON.stringify(issuer.issue('subscription', { validUntil: '2030-01-01' })),
      );
      edited.seats = 99;
      const s = evaluateLicence({ verification: verified(edited), nowMs: at('2026-02-01') });
      expect(s.identity).toBeNull();
      expect(s.licenceId).toBeNull();
      expect(s.canSell).toBe(false);
    });

    it('blocks sales for a licence signed by an untrusted key', () => {
      const stranger = ephemeralIssuer().issue('perpetual');
      const s = evaluateLicence({ verification: verified(stranger), nowMs: at('2026-02-01') });
      expect(s).toMatchObject({
        state: 'invalid',
        tampered: true,
        canSell: false,
        canExport: true,
      });
    });

    it('blocks sales when no licence is installed (but not as tampering)', () => {
      const s = evaluateLicence({ verification: null, nowMs: at('2026-02-01') });
      expect(s).toMatchObject({
        state: 'unlicensed',
        tampered: false,
        canSell: false,
        canExport: true,
      });
    });
  });

  describe('device activation', () => {
    const device = { deviceId: 'dev-1', pubKey: 'c'.repeat(64) };

    it('blocks sales on a device the licence does not list, until it is activated', () => {
      const l = issuer.issue('perpetual');
      const s = evaluateLicence({
        verification: verified(l),
        nowMs: at('2026-02-01'),
        deviceId: device.deviceId,
      });
      expect(s).toMatchObject({ state: 'unactivated', canSell: false, canExport: true });
      expect(s.identity?.legalName).toBe('SAMPLE PHARMACY LIMITED');
    });
  });
});

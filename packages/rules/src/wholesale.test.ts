import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUYER_LICENCE_SETTINGS,
  evaluateBuyerLicenceChecks,
  evaluateSignedOrder,
  hasValidBuyerLicence,
  mapRegClassToBuyerClass,
  type BuyerLicenceSettings,
} from './wholesale.js';

const LINES = [
  { productId: 'p-a', regClass: 'ClassA' },
  { productId: 'p-b', regClass: 'ClassB' },
  { productId: 'p-otc', regClass: 'OTC' },
];

describe('UG-wholesale-cap206-v1 rule pack', () => {
  it('produces no findings at all with the default (off) settings', () => {
    const result = evaluateBuyerLicenceChecks({
      settings: DEFAULT_BUYER_LICENCE_SETTINGS,
      lines: LINES,
      buyer: null,
      asOfDateIso: '2026-11-28',
    });
    expect(result).toEqual({ blocks: [], warnings: [] });
    expect(evaluateSignedOrder({ mode: 'off', lines: LINES })).toMatchObject({
      applies: false,
      required: false,
      followUp: false,
    });
  });

  it('require blocks, warn warns, off is silent - per class', () => {
    const settings: BuyerLicenceSettings = {
      ...DEFAULT_BUYER_LICENCE_SETTINGS,
      classA: 'require',
      classB: 'warn',
      otc: 'off',
    };
    const result = evaluateBuyerLicenceChecks({
      settings,
      lines: LINES,
      buyer: { licenceNo: null, licenceExpiry: null },
      asOfDateIso: '2026-11-28',
    });
    expect(result.blocks.map((b) => b.buyerClass)).toEqual(['classA']);
    expect(result.warnings.map((b) => b.buyerClass)).toEqual(['classB']);
    expect(result.blocks[0]?.cite).toContain('s.22');
  });

  it('a valid unexpired licence satisfies every check; an expired one does not', () => {
    const settings: BuyerLicenceSettings = { ...DEFAULT_BUYER_LICENCE_SETTINGS, classA: 'require' };
    const ok = { licenceNo: 'NDA/PRE/1', licenceExpiry: '2027-01-01' };
    const noExpiry = { licenceNo: 'NDA/PRE/1', licenceExpiry: null };
    const expired = { licenceNo: 'NDA/PRE/1', licenceExpiry: '2026-11-27' };
    expect(hasValidBuyerLicence(ok, '2026-11-28')).toBe(true);
    expect(hasValidBuyerLicence(noExpiry, '2026-11-28')).toBe(true);
    expect(hasValidBuyerLicence(expired, '2026-11-28')).toBe(false);
    expect(hasValidBuyerLicence({ licenceNo: '  ', licenceExpiry: null }, '2026-11-28')).toBe(
      false,
    );
    for (const buyer of [ok, noExpiry]) {
      expect(
        evaluateBuyerLicenceChecks({ settings, lines: LINES, buyer, asOfDateIso: '2026-11-28' })
          .blocks,
      ).toHaveLength(0);
    }
    expect(
      evaluateBuyerLicenceChecks({
        settings,
        lines: LINES,
        buyer: expired,
        asOfDateIso: '2026-11-28',
      }).blocks,
    ).toHaveLength(1);
  });

  it('signed orders apply to A / B / C-II items only', () => {
    expect(evaluateSignedOrder({ mode: 'require', lines: LINES })).toMatchObject({
      applies: true,
      required: true,
      followUp: false,
      productIds: ['p-a', 'p-b'],
    });
    expect(evaluateSignedOrder({ mode: 'follow_up', lines: LINES })).toMatchObject({
      required: false,
      followUp: true,
    });
    expect(
      evaluateSignedOrder({ mode: 'require', lines: [{ productId: 'x', regClass: 'OTC' }] }),
    ).toMatchObject({ applies: false, required: false });
  });

  it('maps catalogue classes to buyer classes (unclassified is never checked)', () => {
    expect(mapRegClassToBuyerClass('ClassA')).toBe('classA');
    expect(mapRegClassToBuyerClass('Controlled')).toBe('classC2');
    expect(mapRegClassToBuyerClass('ClassC')).toBe('pom');
    expect(mapRegClassToBuyerClass('Unclassified')).toBeNull();
  });
});

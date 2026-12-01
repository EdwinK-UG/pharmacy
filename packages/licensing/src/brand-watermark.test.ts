import { describe, expect, it } from 'vitest';
import {
  brandPackHash,
  deriveBrandTokens,
  makeWatermark,
  parseBrandPack,
  pdfInfoWatermark,
  watermarkMatches,
} from './index.js';

const PACK = {
  id: 'sample',
  appName: 'Sample POS',
  shortName: 'Sample',
  description: 'd',
  colors: { primary: '#0f766e', accent: '#f59e0b', background: '#f8fafc' },
  logo: null,
  homeScreen: 'retail_pos',
};

describe('brand packs', () => {
  it('derives CSS tokens from the primary colour', () => {
    const t = deriveBrandTokens(PACK.colors);
    expect(t['--brand-primary-700']).toBe('#0f766e');
    expect(t['--brand-primary-50']).toMatch(/^#[0-9a-f]{6}$/);
    expect(t['--brand-on-primary']).toBe('#ffffff');
    expect(deriveBrandTokens({ ...PACK.colors, primary: '#fde68a' })['--brand-on-primary']).toBe(
      '#0f172a',
    );
    expect(() => deriveBrandTokens({ ...PACK.colors, primary: 'teal' })).toThrow();
  });

  it('refuses a pack that carries identity fields or an unsafe logo', () => {
    expect(() => parseBrandPack({ ...PACK, tenant: { legalName: 'X' } })).toThrow(/identity/);
    expect(() => parseBrandPack({ ...PACK, logo: 'https://evil.example/x.png' })).toThrow(/logo/);
    expect(parseBrandPack({ ...PACK, logo: 'data:image/svg+xml;base64,AAAA' }).logo).toMatch(
      /^data:/,
    );
  });

  it('hashes only the locked fields, so restyling does not change the hash', () => {
    const a = brandPackHash(PACK);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(brandPackHash({ ...PACK, appName: 'Renamed' })).not.toBe(a);
    expect(
      brandPackHash({ ...PACK, colors: { ...PACK.colors, primary: '#000000' } } as typeof PACK),
    ).toBe(a);
  });
});

describe('licence-ID watermark', () => {
  it('is deterministic, tied to the licence, and traceable by the vendor', () => {
    const wm = makeWatermark('lic_abc1234567', 'backup', 'bak-1', 1_700_000_000_000);
    expect(wm.tag).toMatch(/^wm_[0-9a-f]{16}$/);
    expect(makeWatermark('lic_abc1234567', 'backup', 'bak-1', 5).tag).toBe(wm.tag);
    expect(makeWatermark('lic_other00000', 'backup', 'bak-1', 5).tag).not.toBe(wm.tag);
    expect(watermarkMatches(wm, 'bak-1')).toBe(true);
    expect(watermarkMatches(wm, 'bak-2')).toBe(false);
    expect(pdfInfoWatermark(wm)).toMatchObject({
      DawaLicenceId: 'lic_abc1234567',
      DawaWatermark: wm.tag,
    });
  });
});

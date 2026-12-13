/** ADR-032: the unit the till sells by default (a strip unless the owner chooses). Made-up data. */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_SETTINGS,
  isSettingKey,
  parseSettingValue,
  settingsFromRows,
} from './settings.js';
import { defaultSaleUnit } from './units.js';

const tablet = { level: 'tablet', baseQty: 1, splittable: true };
const strip10 = { level: 'strip', baseQty: 10, splittable: true };
const strip12 = { level: 'strip', baseQty: 12, splittable: true };
const box100 = { level: 'box', baseQty: 100, splittable: true };
const box120 = { level: 'box', baseQty: 120, splittable: true };
const carton = { level: 'carton', baseQty: 1000, splittable: true };

describe('pos.defaultSaleUnit setting (ADR-032)', () => {
  it('defaults to the strip', () => {
    expect(DEFAULT_APP_SETTINGS.pos.defaultSaleUnit).toBe('strip');
    expect(settingsFromRows([]).pos.defaultSaleUnit).toBe('strip');
  });

  it('accepts strip, pack or single, as a known key', () => {
    expect(isSettingKey('pos.defaultSaleUnit')).toBe(true);
    for (const v of ['strip', 'pack', 'single']) {
      expect(parseSettingValue('pos.defaultSaleUnit', v)).toBe(v);
    }
    expect(() => parseSettingValue('pos.defaultSaleUnit', 'blister')).toThrow();
  });

  it('is read back from a stored row; a bad row is ignored', () => {
    const row = (v: string) => [{ key: 'pos.defaultSaleUnit', value_json: v }];
    expect(settingsFromRows(row('"pack"')).pos.defaultSaleUnit).toBe('pack');
    expect(settingsFromRows(row('"box"')).pos.defaultSaleUnit).toBe('strip');
  });
});

describe('the unit the till adds by default', () => {
  it('strip: the product’s own strip, whatever its size, in any order', () => {
    expect(defaultSaleUnit([box100, strip10, tablet], 'strip')).toBe(strip10);
    expect(defaultSaleUnit([tablet, strip12, box120], 'strip')).toBe(strip12);
    // A carton above the box: still the strip.
    expect(defaultSaleUnit([carton, box100, strip10, tablet], 'strip')).toBe(strip10);
  });

  it('strip: with no strip level, the whole pack as before', () => {
    expect(defaultSaleUnit([tablet, box100], 'strip')).toBe(box100);
    expect(defaultSaleUnit([tablet, strip10], 'strip')).toBe(strip10);
    const bottle = { level: 'bottle', baseQty: 1, splittable: false };
    expect(defaultSaleUnit([bottle], 'strip')).toBe(bottle);
  });

  it('pack: the whole pack; single: one unit', () => {
    expect(defaultSaleUnit([tablet, strip10, box100], 'pack')).toBe(box100);
    expect(defaultSaleUnit([box100, strip10, tablet], 'single')).toBe(tablet);
  });

  it('never picks a unit that cannot be sold on its own', () => {
    // Bottles in a carton that is not broken: neither a "strip" nor a single bottle.
    const bottle = { level: 'bottle', baseQty: 1, splittable: false };
    const six = { level: 'six', baseQty: 6, splittable: false };
    const tray = { level: 'tray', baseQty: 24, splittable: false };
    expect(defaultSaleUnit([bottle, six, tray], 'strip')).toBe(tray);
    expect(defaultSaleUnit([bottle, six, tray], 'single')).toBe(tray);
  });

  it('nothing for a product with no units', () => {
    expect(defaultSaleUnit([], 'strip')).toBeUndefined();
  });
});

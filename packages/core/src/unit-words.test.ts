import { describe, expect, it } from 'vitest';
import { parseDosageShorthand } from './dosage-shorthand.js';
import { pluralUnitWord } from './unit-words.js';

describe('unit words for one or many (review of #189)', () => {
  it('spells regular, -y, -ch/-sh/-x/-z/-ss words as English does', () => {
    expect(pluralUnitWord('tablet', 2)).toBe('tablets');
    expect(pluralUnitWord('suppository', 2)).toBe('suppositories');
    expect(pluralUnitWord('pessary', 3)).toBe('pessaries');
    expect(pluralUnitWord('patch', 2)).toBe('patches');
    expect(pluralUnitWord('box', 3)).toBe('boxes');
    expect(pluralUnitWord('sash', 2)).toBe('sashes');
    expect(pluralUnitWord('glass', 2)).toBe('glasses');
    // a vowel before -y is a plain -s
    expect(pluralUnitWord('tray', 2)).toBe('trays');
  });

  it('one is singular; measures and words already plural stay as they are', () => {
    expect(pluralUnitWord('suppository', 1)).toBe('suppository');
    expect(pluralUnitWord('box', 1)).toBe('box');
    for (const m of ['ml', 'l', 'g', 'mg', 'kg', 'mcg', 'IU', 'cc']) {
      expect(pluralUnitWord(m, 5)).toBe(m);
    }
    expect(pluralUnitWord('Sachets', 4)).toBe('Sachets');
    expect(pluralUnitWord('', 2)).toBe('');
  });

  it('keeps the word’s own letter case', () => {
    expect(pluralUnitWord('Patch', 2)).toBe('Patches');
    expect(pluralUnitWord('Suppository', 2)).toBe('Suppositories');
  });

  it('labels use the same spelling', () => {
    expect(parseDosageShorthand('2x1x3', 'patch')?.instructions).toMatch(/Take 2 patches/);
    expect(parseDosageShorthand('2x1x3', 'suppository')?.instructions).toMatch(/2 suppositories/);
    expect(parseDosageShorthand('1x2x3', 'suppository')?.instructions).toMatch(/1 suppository/);
    expect(parseDosageShorthand('5x3x5', 'ml')?.instructions).toMatch(/Take 5 ml/);
  });
});

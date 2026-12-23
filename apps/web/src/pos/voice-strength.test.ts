import { expect, it } from 'vitest';
import { extractStrength, matchesStrength } from './voice-strength.js';

it.each([
  ['Metformin five hundred milligrams', '500 mg'],
  ['Metformin nine hundred and sixty milligrams', '960 mg'],
  ['Metformin 1,000mg', '1000 mg'],
  ['Omeprazole twenty mg', '20 mg'],
  ['Omeprazole 20mg', '20 mg'],
  ['Timolol zero point five percent', '0.5%'],
  ['Example five percent weight by weight', '5% w/w'],
  ['Example 5%W/V', '5% w/v'],
  ['Example 20 µg', '20 mcg'],
  ['Example 20 micrograms', '20 mcg'],
  ['Example 100 mils', '100 ml'],
  ['Example 20gm', '20 g'],
  ['Example 250mg/5ml 100ml', '250 mg/5 ml + 100 ml'],
  ['Example 250 milligrams per five millilitres', '250 mg/5 ml'],
  ['Example 25mg/ml', '25 mg/1 ml'],
  ['Example 100 international units per ml', '100 iu/1 ml'],
  ['Example 5/50mg', '5 mg + 50 mg'],
  ['Example 5mg plus 50mg', '5 mg + 50 mg'],
])('recognises %s', (text, strength) => {
  expect(extractStrength(text)).toEqual({ name: text.split(' ')[0], strength, uncertain: false });
});
it('preserves the distinction between concentration, volume, combination and single-ingredient labels', () => {
  const p = (brandName: string) => ({
    brandName,
    genericName: '',
    strengthValue: '',
    strengthUnit: '',
  });
  expect(matchesStrength(p('Syrup 250mg/5ml 100ml'), '250 mg')).toBe(false);
  expect(matchesStrength(p('Syrup 250mg/5ml 100ml'), '250 mg/5 ml')).toBe(true);
  expect(matchesStrength(p('Syrup 250mg/5ml 100ml'), '100 ml')).toBe(true);
  expect(matchesStrength(p('Syrup 250mg/5ml 100ml'), '5 ml')).toBe(false);
  expect(matchesStrength(p('Syrup 250mg/5ml 100ml'), '250 mg/5 ml + 60 ml')).toBe(false);
  expect(matchesStrength(p('Tabs 5/50mg'), '5 mg')).toBe(false);
  expect(matchesStrength(p('Tabs 5/50mg'), '5 mg + 50 mg')).toBe(true);
  expect(matchesStrength(p('Cream 5% 20g'), '5% w/w')).toBe(false);
  expect(matchesStrength(p('Cream 5% w/v 20g'), '5% w/w')).toBe(false);
  expect(matchesStrength(p('Cream 5% w/w 20g'), '5% w/w')).toBe(true);
  expect(matchesStrength(p('Drug 10mcg'), '10 mg')).toBe(false);
  expect(
    matchesStrength({ ...p('Drug 20mg'), strengthValue: '30', strengthUnit: 'mg' }, '20 mg'),
  ).toBe(false);
});
it('does not invent a unit when speech is incomplete', () => {
  expect(extractStrength('Metformin 500').uncertain).toBe(true);
  expect(extractStrength('Metformin mg').uncertain).toBe(true);
});

it('compares single metric strengths without mixing pack size, concentration or combination', () => {
  const item = (brandName: string) => ({
    brandName,
    genericName: '',
    strengthValue: '',
    strengthUnit: '',
  });
  expect(matchesStrength(item('Example 0.5g tablets 100s'), '500 mg')).toBe(true);
  expect(matchesStrength(item('Example 0.025mg'), '25 mcg')).toBe(true);
  expect(matchesStrength(item('Example 1mg/5ml'), '1000 mcg')).toBe(false);
  expect(matchesStrength(item('Example 1% 5g'), '5000 mg')).toBe(false);
  expect(matchesStrength(item('Example 1g + 125mg'), '1000 mg')).toBe(false);
});

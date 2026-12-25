import { describe, expect, it } from 'vitest';
import { asSpoken, extractStrength, matchesStrength } from './voice-strength.js';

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

describe('a figure without a unit on a label of tablets', () => {
  const label = (brandName: string, dosageForm = 'Tablet') => ({
    brandName,
    dosageForm,
    genericName: '',
    strengthValue: '',
    strengthUnit: '',
  });
  it.each([
    ['Azifam 500', '500 mg'],
    ['Telvas 40 10x10', '40 mg'],
    ['Lamitor - 100 30s', '100 mg'],
    ['Aflodo 16 (PS) 30s', '16 mg'],
    ['Asomex 2.5 50s', '2.5 mg'],
  ])('is the strength of "%s"', (name, strength) => {
    expect(matchesStrength(label(name), strength)).toBe(true);
    expect(matchesStrength(label(name), '10 mg')).toBe(false);
    expect(matchesStrength(label(name, 'Syrup'), strength)).toBe(false);
  });
  it.each([
    ['Clarithromycin Tab 10', '10 mg'],
    ['Manix Herbal Caps 20', '20 mg'],
    ['Ginsomin Cap x 30', '30 mg'],
    ['Wellman 50+ 30s', '50 mg'],
    ['Panadol 100s', '100 mg'],
    ['Panadol 10x10', '10 mg'],
    ['Telmisartan H 80 30s', '80 mg'],
    ['Diacol Plus 12.5/1000', '12.5 mg'],
    ['Vitamin B12', '12 mg'],
    ['Losartan 50mg 28 tabs', '28 mg'],
    ['Flucloxacillin 250mgx 100', '100 mg'],
  ])('is something else in "%s"', (name, strength) => {
    expect(matchesStrength(label(name), strength)).toBe(false);
  });
});

it.each([
  ['Metformin 500 mg, 2 tablets.', 'metformin five hundred milligrams, two tablets.'],
  ['Carvedilol 6.25mg', 'carvedilol six point two five milligrams'],
  ['Augmentin 228 mg/5 ml', 'augmentin two hundred twenty eight milligrams per five millilitres'],
  ['Coartem 80/480', 'coartem eighty per four hundred eighty'],
  ['Digoxin 125 mcg, 10', 'digoxin one hundred twenty five micrograms, ten'],
  ['1,000 mg', 'one thousand milligrams'],
  ['cream 2%', 'cream two percent'],
  ['Item 1234567', 'item one two three four five six seven'],
])('writes %s as it is said', (text, said) => {
  expect(asSpoken(text)).toBe(said);
});

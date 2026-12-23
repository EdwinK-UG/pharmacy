import { expect, it } from 'vitest';
import dictionary from '../reference/nda-dictionary.json';
import { medicineNames } from './voice-names.js';
import { familyLabel, spelling } from './voice-recovery-match.js';

const salt =
  / (?:axetil|sodium|potassium|hydrochloride|hcl|maleate|besylate|besilate|trihydrate|monohydrate|dihydrate|succinate|tartrate|fumarate|mesylate|phosphate|sulphate|sulfate|hydrobromide|hbr|acetate|citrate|nitrate|bp|usp|ip)$/;
/** The spoken names in the NDA register: every brand, and each medicine in it without its salt. */
function spokenNames() {
  const word = (at: unknown) => (typeof at === 'number' ? (dictionary.strings[at] ?? '') : '');
  const names = new Map<string, Set<number>>();
  // The register spells some names in several ways. "Ondansentron" is not another medicine. And a
  // brand that sounds like the medicine in it, as "Centrozine" for cetirizine, is no rival to it.
  const known = [...medicineNames];
  const alike = (a: string, b: string) => a[0] === b[0] && spelling(a, b) >= 0.8;
  const close = (a: string, b: string) => a[0] === b[0] && spelling(a, b) >= 0.7;
  const misspelt = (name: string, generics: string[]) =>
    !medicineNames.has(name) &&
    known.some((k) => close(name, k) && generics.some((g) => g === k || alike(g, k)));
  const label = (text: string) => {
    let name = familyLabel(text);
    while (salt.test(name)) name = name.replace(salt, '');
    return name;
  };
  // Every figure in the strength and on the label, and the total of two medicines in one tablet.
  const figures = (text: string) => (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  for (const [, brand, generic, , , , strength] of dictionary.entries) {
    const parts = word(strength)
      .split('+')
      .flatMap((s) => figures(s)[0] ?? []);
    const total = parts.reduce((a, b) => a + b, 0);
    const amounts = [...figures(word(strength)), ...figures(word(brand)), total].filter(Boolean);
    const generics = word(generic)
      .split(/[+/,&]| and /i)
      .map(label);
    for (const name of [label(word(brand)), ...generics]) {
      const length = name.replace(/ /g, '').length;
      if (length < 5 || length > 24 || name.split(' ').length > 2) continue;
      if (!names.has(name) && misspelt(name, generics)) continue;
      const known = names.get(name) ?? new Set();
      amounts.forEach((n) => known.add(Number(n.toFixed(3))));
      names.set(name, known);
    }
  }
  return Object.fromEntries(
    [...names]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, known]) => [name, [...known].sort((a, b) => a - b).join(' ')]),
  );
}
// After an update of the register, `pnpm --filter @dawa/web exec vitest run voice-register -u` writes it.
it('has the names of the current NDA register', async () => {
  await expect(JSON.stringify(spokenNames(), null, 2) + '\n').toMatchFileSnapshot(
    './voice-register.json',
  );
});
it('leaves out other spellings of a well known name, and nothing else', () => {
  const names = new Set(Object.keys(spokenNames()));
  for (const name of ['ondansentron', 'acyclovir', 'amoxicllin', 'centrozine'])
    expect(names.has(name)).toBe(false);
  for (const name of ['sulfadoxine', 'clonapin', 'rofast']) expect(names.has(name)).toBe(true);
});
it('has the strengths each name is registered in', () => {
  const names = spokenNames();
  expect(names['rofast']?.split(' ')).toEqual(expect.arrayContaining(['10', '20']));
  expect(names['betasone']?.split(' ')).not.toContain('8');
});
it('covers most of the well known names', () => {
  const names = new Set(Object.keys(spokenNames()));
  const missing = [...medicineNames].filter((name) => !names.has(name));
  expect(missing.length).toBeLessThan(medicineNames.size / 4);
});

import { describe, expect, it } from 'vitest';
import type { PosProductRecord } from './RetailPos.js';
import {
  heardText,
  readOrders,
  readTwice,
  recheck,
  repeats,
  segment,
  withoutLookalikes,
  withUnlisted,
} from './voice-reread.js';
import { loadRegisteredNames, registeredNames } from './voice-names.js';
import { matchList } from './voice-recovery-match.js';
import type { Reader, Search } from './voice-reread.js';

const product = (
  brandName: string,
  strength = '',
  dosageForm = 'Tablet',
  unit = 'each',
): PosProductRecord => ({
  brandName: [brandName, strength].filter(Boolean).join(' '),
  id: [brandName, strength].filter(Boolean).join(' '),
  genericId: null,
  genericName: '',
  synonyms: [],
  strengthValue: strength.split(' ')[0] ?? '',
  strengthUnit: strength.split(' ').slice(1).join(' '),
  dosageForm,
  regClass: 'OTC',
  units: [{ name: unit, level: unit, baseQty: 1, splittable: true, sellPriceUgx: 50 }],
  barcodes: [],
  batches: [],
  totalSellableBase: 20,
});
const shop = (...items: PosProductRecord[]) => new Map(items.map((p) => [p.id, p]));

// A stand-in for the recording. It knows what was said, and scores a text lower the
// further it is from that. The first reading of it is given separately.
function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + Number(a[i - 1] !== b[j - 1]),
      );
    row = next;
  }
  return row[b.length] ?? 0;
}
const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
function sound(said: string, each = 2.5): Search {
  return ({ before, programs, pinned }) => {
    // The wording asked for starts after the words already read.
    const skip = plain(before).split(' ').filter(Boolean).length;
    const rest = plain(said).split(' ').slice(skip).join(' ');
    const paths = programs.flatMap((slots, p) => {
      let all: { text: string; bias: number; k: number[] }[] = [{ text: '', bias: 0, k: [] }];
      for (const slot of slots.slice(0, -1))
        all = all.flatMap((a) =>
          slot.t.map((t, i) => ({
            text: a.text + t,
            bias: a.bias + (slot.b?.[i] ?? 0),
            k: [...a.k, i],
          })),
        );
      return all.map(({ text, bias, k }) => {
        const words = plain(text);
        const a = -each * distance(words, rest.slice(0, Math.max(words.length, 1)));
        return { a, t: a + bias, p, k: [...k, 0] };
      });
    });
    const kept = paths.filter((x) => x.p >= programs.length - pinned);
    const others = paths.filter((x) => x.p < programs.length - pinned);
    return Promise.resolve([...kept, ...others.sort((x, y) => y.t - x.t).slice(0, 24)]);
  };
}
const second = 16000;
const take = (heard: string, search: Search): Reader => ({
  read: () => Promise.resolve(heard),
  end: () => Promise.reject(Error('A short recording is read once')),
  search,
});
const read = async (products: Map<string, PosProductRecord>, heard: string, said: string) =>
  (await readOrders(products, new Int16Array(second * 5), take(heard, sound(said)))).lines;

describe('splitting a reading into orders', () => {
  const parts = (text: string) => segment(text).map((o) => text.slice(o.from, o.to));
  it('separates mixed word orders without relying on punctuation', () => {
    expect(
      parts('Two tablets of Metformin 500 mg 5 mg Amlodipine 3 strips Cefixime 400 mg one capsule'),
    ).toEqual([
      'Two tablets of Metformin 500 mg',
      '5 mg Amlodipine 3 strips',
      'Cefixime 400 mg one capsule',
    ]);
  });
  it('keeps every repeat of the same medicine', () => {
    expect(
      parts('Panadol 500 mg, two tablets. Panadol 500 mg, two tablets.').map((p) => p.length),
    ).toEqual([27, 27]);
  });
  it('keeps decimals and concentrations whole', () => {
    expect(
      parts('Digoxin 0.25 mg, nine tablets, 120 mg per 5 mL Paracetamol, six bottles'),
    ).toEqual(['Digoxin 0.25 mg, nine tablets', '120 mg per 5 mL Paracetamol, six bottles']);
  });
  it('reads a count that ran into its unit as a missing count, not as a medicine', () => {
    const found = segment('Bisacodyl 5 mg festrips, nine tablets of Warfarin 3 mg');
    expect(found).toHaveLength(2);
    expect(found[0]?.items.map((x) => [x.kind, x.qty, x.unit])).toEqual([
      ['N', undefined, undefined],
      ['M', undefined, undefined],
      ['Q', 0, 'strip'],
    ]);
  });
  it('reads a count written together with its unit', () => {
    const found = segment('Bisacodyl 5 mg, TwoStrips, 9 tablets of Warfarin 3 mg');
    expect(found).toHaveLength(2);
    expect(found[0]?.items.at(-1)).toMatchObject({ kind: 'Q', qty: 2, unit: 'strip' });
    expect(found[1]?.items[0]).toMatchObject({ kind: 'Q', qty: 9, unit: 'tablet' });
  });
  const kinds = (text: string) =>
    segment(text).map((o) =>
      o.items.map((x) => (x.kind === 'Q' ? [x.qty, x.unit] : text.slice(x.from, x.to))),
    );
  it('counts in dozens', () => {
    expect(kinds('A dozen tablets of Warfarin 3 mg')).toEqual([
      [[12, 'tablet'], 'Warfarin', '3 mg'],
    ]);
    expect(kinds('Half a dozen capsules of Doxycycline')).toEqual([
      [[6, 'capsule'], 'Doxycycline'],
    ]);
    expect(kinds('Warfarin 3 mg, two dozen tablets')).toEqual([
      ['Warfarin', '3 mg', [24, 'tablet']],
    ]);
  });
  it('never turns a part of a pack into a count', () => {
    expect(kinds('Half a strip of Warfarin 3 mg')).toEqual([[[0, 'strip'], 'Warfarin', '3 mg']]);
    expect(kinds('Warfarin 3 mg, one and a half strips')).toEqual([
      ['Warfarin', '3 mg', [0, 'strip']],
    ]);
  });
  it('reads a count that stands before the name, with the unit after it', () => {
    expect(kinds('One Zentamol inhaler, two tablets of Warfarin 3 mg')).toEqual([
      [[1, 'inhaler'], 'Zentamol'],
      [[2, 'tablet'], 'Warfarin', '3 mg'],
    ]);
    // The words after a unit are not swallowed by the count before it.
    expect(kinds('Warfarin 3 mg two tablets Bisacodyl 5 mg one strip')).toEqual([
      ['Warfarin', '3 mg', [2, 'tablet']],
      ['Bisacodyl', '5 mg', [1, 'strip']],
    ]);
  });
  it('keeps the count when the unit was misheard, and leaves the unit open', () => {
    expect(kinds('One vio of Zentamol. Two circuits of Warfarin 3 mg.')).toEqual([
      [[1, ''], 'Zentamol'],
      [[2, ''], 'Warfarin', '3 mg'],
    ]);
    // Neither the end of a decimal, a part of a number nor a kind of something is a count.
    for (const text of [
      '1.5 strips of Warfarin 3 mg',
      'Two hundred of Warfarin 3 mg',
      'Twenty five of Warfarin 3 mg',
      'Two dozen of Warfarin 3 mg',
      'Two kinds of Warfarin 3 mg',
    ])
      expect(segment(text)[0]?.items.some((x) => x.kind === 'Q' && x.qty)).toBe(false);
    // The word before "of" can also be the medicine.
    expect(kinds('Two Zentamol of 500 mg.').flat(2).join(' ')).toContain('Zentamol');
    expect(kinds('Two Zentamol of five hundred mg.').flat(2).join(' ')).toContain('Zentamol');
  });
  it('reads the form after a strength as part of the same order', () => {
    expect(segment('Warfarin 3 mg tablets, five strips')).toHaveLength(1);
  });
  it('keeps an order whose strength was not understood', () => {
    expect(
      parts('Where our milligrams Warfarin, nine tablets. 5th mg Doxycycline, 7 capsules'),
    ).toEqual(['Where our milligrams Warfarin, nine tablets', '5th mg Doxycycline, 7 capsules']);
  });
});

describe('the words shown as heard', () => {
  it('never lets figures in a misheard name run into the strength', () => {
    expect(heardText('around the last 20', '3 mg')).toBe('around the last 20 · 3 mg');
    expect(heardText('£7', '40 mg')).toBe('£7 · 40 mg');
    expect(heardText('Metformin', '500 mg')).toBe('Metformin 500 mg');
    expect(heardText('Coartem', '')).toBe('Coartem');
  });
});

describe('rechecking orders against stock', () => {
  it('finds the stocked medicine behind a misheard name', async () => {
    const [line] = await read(
      shop(
        product('Sildenafil', '50 mg'),
        product('Serenata', '50 mg'),
        product('Losartan', '50 mg'),
      ),
      'sedan awful 50 mg, nine tablets.',
      'Sildenafil 50 mg, nine tablets.',
    );
    expect(line).toMatchObject({ qty: 9, unit: 'tablet', strength: '50 mg', ambiguous: true });
    expect(line?.choices[0]?.id).toBe('Sildenafil 50 mg');
    expect(line?.unsure).toBeUndefined();
  });
  it('never offers another strength as if it had been asked for', async () => {
    const [line] = await read(
      shop(product('Captopril', '25 mg'), product('Losartan', '50 mg')),
      'Captopril 50 mg, nine tablets.',
      'Captopril 50 mg, nine tablets.',
    );
    expect(line).toMatchObject({ name: 'Captopril', strength: '50 mg', qty: 9, unsure: true });
  });
  it('finds a medicine whose name was left out of the first reading', async () => {
    const stock = shop(product('Warfarin', '3 mg'), product('Glimepiride', '3 mg'));
    const said = 'Warfarin 3 mg, nine tablets.';
    for (const [written, spoken] of [
      ['3 mg, 9 tablets.', said],
      ['3 mg, 9 tablets.', '3 mg Warfarin, 9 tablets.'],
    ] as const) {
      const lines = await read(stock, written, spoken);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ qty: 9, unit: 'tablet', strength: '3 mg' });
      expect(lines[0]?.choices[0]?.id ?? '').toBe('Warfarin 3 mg');
    }
  });
  it('finds a medicine whose name was written as signs or figures', async () => {
    const stock = shop(product('Propranolol', '40 mg'), product('Furosemide', '40 mg'));
    const [first] = await read(stock, '+3/4 40 mg, 7 tablets.', 'Propranolol 40 mg, 7 tablets.');
    expect(first?.choices[0]?.id).toBe('Propranolol 40 mg');
    const [second] = await read(stock, '40 mg, £7, 9 tablets.', '40 mg Furosemide, 9 tablets.');
    expect(second?.choices[0]?.id).toBe('Furosemide 40 mg');
  });
  it('shows the strength it heard when no medicine fits a missing name', async () => {
    const [line] = await read(
      shop(product('Warfarin', '3 mg')),
      '3 mg, 9 tablets.',
      '3 mg, 9 tablets.',
    );
    expect(line).toMatchObject({ unsure: true, qty: 9, unit: 'tablet', strength: '3 mg' });
  });
  it('does not offer a look-alike in place of a medicine sold only in another strength', async () => {
    const [line] = await read(
      shop(product('Omeprazole', '10 mg'), product('Esomeprazole', '20 mg')),
      'Omeprazole 20 mg, nine tablets.',
      'Omeprazole 20 mg, nine tablets.',
    );
    expect(line).toMatchObject({ name: 'Omeprazole', strength: '20 mg', qty: 9, unsure: true });
  });
  it('keeps a heard strength that is in stock, even if another one would score higher', async () => {
    const [line] = await read(
      shop(product('Naproxen', '250 mg'), product('Naproxen', '500 mg')),
      'nap rocks in 250 mg, nine tablets.',
      'Naproxen 500 mg, nine tablets.',
    );
    expect(line?.strength).toBe('250 mg');
    expect(line?.heard).toBeUndefined();
  });
  it('lists another medicine that fits almost as well right after the suggestion', async () => {
    const [line] = await read(
      shop(
        product('Cloxacillin', '500 mg', 'Capsule', 'capsule'),
        product('Flucloxacillin', '500 mg', 'Capsule', 'capsule'),
        product('Omeprazole', '500 mg', 'Capsule', 'capsule'),
      ),
      'Seven capsules of blue ox a sell in 500 mg.',
      'Seven capsules of bloxacillin 500 mg.',
    );
    expect(line?.ambiguous).toBe(true);
    expect(line?.choices.map((p) => p.brandName).sort()).toEqual([
      'Cloxacillin 500 mg',
      'Flucloxacillin 500 mg',
    ]);
  });
  it('does not replace a missing medicine with a look-alike', async () => {
    const [line] = await read(
      shop(product('Hydroxyzine', '25 mg'), product('Hydralazine', '50 mg')),
      'Hydralazine 25 mg, nine tablets.',
      'Hydralazine 25 mg, nine tablets.',
    );
    expect(line).toMatchObject({ strength: '25 mg', qty: 9, unsure: true });
  });
  it('corrects fourteen and forty only when stock agrees, and says so', async () => {
    const stock = shop(product('Furosemide', '40 mg'), product('Furosemide', '20 mg'));
    const [line] = await read(
      stock,
      '14 mg Furosemide, nine tablets.',
      '40 mg Furosemide, nine tablets.',
    );
    expect(line).toMatchObject({ strength: '40 mg', heard: '14 mg', qty: 9, ambiguous: true });
    expect(line?.choices[0]?.id).toBe('Furosemide 40 mg');
  });
  it('recovers a count that was not understood', async () => {
    const [line] = await read(
      shop(product('Bisacodyl', '5 mg'), product('Coversyl', '5 mg')),
      'Bisacodyl 5 mg, festrips.',
      'Bisacodyl 5 mg, six strips.',
    );
    expect(line).toMatchObject({ qty: 6, unit: 'strip', strength: '5 mg' });
    expect(line?.choices[0]?.id).toBe('Bisacodyl 5 mg');
  });
  it('says that a count was worked out and not heard', async () => {
    const stock = shop(product('Bisacodyl', '5 mg'));
    const [guess] = await read(stock, 'Bisacodyl 5 mg, festrips.', 'Bisacodyl 5 mg, six strips.');
    expect(guess).toMatchObject({ qty: 6, guessed: true });
    const [clear] = await read(
      stock,
      'Bisa coddle 5 mg, six strips.',
      'Bisacodyl 5 mg, six strips.',
    );
    expect(clear?.qty).toBe(6);
    expect(clear?.guessed).toBeUndefined();
  });
  it('works out a count that was written as part of the name', async () => {
    const [line] = await read(
      shop(product('Bisacodyl', '5 mg'), product('Coversyl', '5 mg')),
      '5 mg bisacode-8 tablets.',
      '5 mg Bisacodyl, eight tablets.',
    );
    expect(line).toMatchObject({ qty: 8, unit: 'tablet', guessed: true });
    expect(line?.choices[0]?.id).toBe('Bisacodyl 5 mg');
    const [vitamin] = segment('Two bottles of Omega-3 capsules');
    expect(vitamin?.items.filter((x) => x.kind === 'Q')).toHaveLength(1);
  });
  it('leaves the count empty when none was said', async () => {
    const stock = shop(product('Bisacodyl', '5 mg'), product('Coversyl', '5 mg'));
    for (const heard of ['Bisa coddle 5 mg.', 'Bisacodyl 5 mg.', '5 mg Bisacodyl.']) {
      const [line] = await read(stock, heard, heard.replace('Bisa coddle', 'Bisacodyl'));
      expect(line).toMatchObject({ qty: 0, unit: '', strength: '5 mg' });
      expect(line?.choices[0]?.id).toBe('Bisacodyl 5 mg');
    }
    const [half] = await read(
      stock,
      'Half a strip of Bisacodyl 5 mg.',
      'Half a strip of Bisacodyl 5 mg.',
    );
    expect(half).toMatchObject({ qty: 0, unit: 'strip' });
  });
  it('does not take the name before a unit for a count', async () => {
    const stock = shop(product('Bisacodyl', '5 mg'), product('Zinc Oxide', '5 mg'));
    for (const heard of [
      'Bisacodyl tablets 5 mg.',
      '5 mg Bisacodyl tablets.',
      'Bisa coddle 5 mg.',
    ]) {
      const [line, more] = await read(stock, heard, heard.replace('Bisa coddle', 'Bisacodyl'));
      expect(line).toMatchObject({ qty: 0, strength: '5 mg' });
      expect(line?.guessed).toBeUndefined();
      expect(line?.choices[0]?.id).toBe('Bisacodyl 5 mg');
      expect(more).toBeUndefined();
    }
    expect(segment('Zinc oxide tablets 5 mg, two strips of Bisacodyl 5 mg')).toHaveLength(2);
    const [two] = await read(stock, 'Zinc oxide tablets 5 mg.', 'Zinc oxide tablets 5 mg.');
    expect(two).toMatchObject({ name: 'Zinc oxide', qty: 0, unit: 'tablet' });
    const [alone] = await read(
      shop(product('Zentamol Inhaler', '', 'Inhaler', 'inhaler')),
      'Zentamol inhaler.',
      'Zentamol inhaler.',
    );
    expect(alone).toMatchObject({ name: 'Zentamol', qty: 0, unit: 'inhaler' });
    expect(alone?.choices[0]?.id).toBe('Zentamol Inhaler');
  });
  it('puts the type that was named first, also when it was misheard', async () => {
    const stock = shop(product('Zentaphage', '500 mg'), product('Zentaphage XR', '500 mg'));
    const first = async (heard: string, said: string) =>
      (await read(stock, heard, said))[0]?.choices[0]?.id;
    const xr = 'Ten tablets of Zentaphage XR 500 mg.';
    expect(await first(xr, xr)).toBe('Zentaphage XR 500 mg');
    expect(await first('Ten tablets of zentaphagex are 500 mg.', xr)).toBe('Zentaphage XR 500 mg');
    const plain = 'Ten tablets of Zentaphage 500 mg.';
    expect(await first(plain, plain)).toBe('Zentaphage 500 mg');
  });
  it('does not offer a different medicine that is only written alike', async () => {
    const stock = shop(product('Prednisolone', '5 mg'), product('Hydralazine', '25 mg'));
    for (const said of ['Two tablets of prednisone 5 mg.', 'Two tablets of hydroxyzine 25 mg.']) {
      const [line] = await read(stock, said, said);
      expect(line).toMatchObject({ qty: 2, unsure: true, absent: true });
    }
    const said = 'Two tablets of prednisolone 5 mg.';
    const [line] = await read(stock, said.replace('prednisolone', 'prednisone alone'), said);
    expect(line?.absent).toBeUndefined();
    expect(line?.choices[0]?.id).toBe('Prednisolone 5 mg');
  });
  it('does not take a shorter name in stock for the medicine that was said', async () => {
    const stock = shop(product('Hydroxy', '500 mg'), product('Hydralazine', '25 mg'));
    const said = 'Two tablets of hydroxyzine 25 mg.';
    const [line] = await read(stock, 'Two tablets of hydroxazine 25 mg.', said);
    expect(line).toMatchObject({ qty: 2, unsure: true, absent: true });
    const [text] = withoutLookalikes(stock, matchList(stock, said));
    expect(text).toMatchObject({ absent: true, known: 'Hydroxyzine' });
  });
  it('does not offer it either when only the text can be compared', () => {
    const stock = shop(product('Prednisolone', '5 mg'), product('Warfarin', '5 mg'));
    const lines = matchList(stock, 'Two tablets of prednisone 5 mg, one tablet of warfarin 5 mg');
    const [other, same] = withoutLookalikes(stock, lines);
    expect(other).toMatchObject({ qty: 2, unsure: true, absent: true });
    expect(same).toBe(lines[1]);
  });
  it('searches only the spoken word order when just the count is unclear', async () => {
    const asked: number[] = [];
    const search = sound('Bisacodyl 5 mg, six strips.');
    await readOrders(
      shop(product('Bisacodyl', '5 mg')),
      new Int16Array(second * 5),
      take('Bisacodyl 5 mg, sick strips.', (request) => {
        asked.push(request.programs.length - request.pinned);
        return search(request);
      }),
    );
    expect(asked[0]).toBe(1);
  });
  it('writes candidates the way speech is written, without doubled spaces', async () => {
    const texts: string[] = [];
    const search = sound('Bisacodyl 5 mg, six strips.');
    await readOrders(
      shop(product('Bisacodyl', '5 mg')),
      new Int16Array(second * 5),
      take('Bicycle deal 5 mg, sick strips.', (request) => {
        for (const slots of request.programs) for (const slot of slots) texts.push(...slot.t);
        return search(request);
      }),
    );
    expect(texts).toContain(' Bisacodyl 5 mg');
    expect(texts.filter((t) => t.includes('  '))).toEqual([]);
  });
  it('treats two spellings of one spoken name as the same answer', async () => {
    const [line] = await read(
      shop(product('Cephalexin', '250 mg'), product('Cefalexin', '250 mg')),
      '250 mg sefalegsin, nine tablets.',
      '250 mg Cefalexin, nine tablets.',
    );
    expect(line?.unsure).toBeUndefined();
    expect(line?.choices[0]?.id).toBe('Cefalexin 250 mg');
  });
  it('keeps an incomplete syrup strength and shows what was heard', async () => {
    const [line] = await read(
      shop(
        product('Erythromycin', '125 mg/5 ml', 'Syrup'),
        product('Erythromycin', '250 mg/5 ml', 'Syrup'),
      ),
      '125 mg erythro mason, six bottles.',
      '125 mg erythromycin, six bottles.',
    );
    expect(line).toMatchObject({ strength: '125 mg/5 ml', heard: '125 mg', qty: 6 });
  });
  it('does not select a unit for stock that is only sold as Each', async () => {
    const [line] = await read(
      shop(product('Sildenafil', '50 mg')),
      'sildenafeel 50 mg, two strips.',
      'Sildenafil 50 mg, two strips.',
    );
    expect(line).toMatchObject({ qty: 2, unit: 'strip', ambiguous: true });
    expect(line?.choices[0]?.units.map((u) => u.name)).toEqual(['each']);
  });
  it('puts the medicine that was named before another brand of it, whatever its unit', async () => {
    const own = product('Losartan', '50 mg'),
      brand = { ...product('Zosarta', '50 mg', 'Tablet', 'tablet'), genericName: 'Losartan' };
    const pcm = new Int16Array(16000 * 3).map((_, i) => (i % 2 ? 3000 : -3000));
    const { lines } = await readOrders(shop(brand, own), pcm, {
      read: () => Promise.resolve('Two tablets of Losartan 50 mg.'),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('Not needed')),
    });
    expect(lines[0]?.choices.map((p) => p.id)).toEqual(['Losartan 50 mg', 'Zosarta 50 mg']);
    expect(lines[0]?.ambiguous).toBe(true);
  });
  it('does not recheck a name that is close to one medicine and far from the rest', async () => {
    let searched = 0;
    const result = await readOrders(
      shop(product('Sildenafil', '50 mg'), product('Losartan', '50 mg')),
      new Int16Array(second * 5),
      take('sildena fill 50 mg, nine tablets.', () => {
        searched++;
        return Promise.reject(Error('not expected'));
      }),
    );
    expect(searched).toBe(0);
    expect(result.failed).toBe(false);
    expect(result.lines[0]?.choices[0]?.id).toBe('Sildenafil 50 mg');
  });
  it('does not settle a doubtful name by its spelling when the sound cannot be checked', async () => {
    const stock = shop(
      product('Hydralazine', '25 mg'),
      product('Prednisolone', '5 mg'),
      product('Metformin', '500 mg'),
    );
    const written =
      'Ten tablets of hydroxazine 25 mg. One tablet of Pridnesone 5 mg. Two tablets of Metformin 500 mg.';
    const { lines, failed } = await readOrders(
      stock,
      new Int16Array(second * 9),
      take(written, () => Promise.reject(Error('Another recording was read'))),
    );
    expect(failed).toBe(true);
    expect(lines.map((l) => [l.qty, !!l.unsure])).toEqual([
      [10, true],
      [1, true],
      [2, false],
    ]);
    expect(lines[0]?.choices.map((p) => p.brandName)).toContain('Hydralazine 25 mg');
    expect(lines[2]?.choices[0]?.brandName).toBe('Metformin 500 mg');
  });
  it('keeps every order and the first reading when a recheck fails', async () => {
    const stock = shop(product('Sildenafil', '50 mg'), product('Losartan', '50 mg'));
    const result = await readOrders(
      stock,
      new Int16Array(second * 5),
      take('sedan awful 50 mg, nine tablets. lows are tan 50 mg, two tablets.', () =>
        Promise.reject(Error('busy')),
      ),
    );
    expect(result.failed).toBe(true);
    expect(result.lines.map((l) => [l.qty, l.unit, l.strength])).toEqual([
      [9, 'tablet', '50 mg'],
      [2, 'tablet', '50 mg'],
    ]);
    expect(result.lines.every((l) => l.ambiguous)).toBe(true);
  });
  it('does not lose or repeat an order where a long recording is split', async () => {
    // Four orders of ten seconds. The third runs across the end of the first part. With such short
    // pauses the tone counts as a steady noise, not as speech that was left out of the text.
    const said = ['Losartan', 'Metformin', 'Amlodipine', 'Losartan'].map(
      (name) => `Two tablets of ${name} 50 mg.`,
    );
    const pcm = new Int16Array(second * 40);
    for (let i = 0; i < pcm.length; i++)
      if (i % (second * 10) < second * 9.3) pcm[i] = i % 2 ? 3000 : -3000;
    const stock = shop(
      ...['Losartan', 'Metformin', 'Amlodipine'].map((name) => product(name, '50 mg')),
    );
    let from = 0;
    const starts: number[] = [];
    const { lines } = await readOrders(stock, pcm, {
      read: (part) => {
        from = part.byteOffset / 2;
        starts.push(from / second);
        const first = Math.round(from / second / 10),
          last = Math.ceil((from + part.length) / second / 10);
        return Promise.resolve(said.slice(first, last).join(' '));
      },
      end: (words) =>
        Promise.resolve((words.match(/50 mg\./g)?.length ?? 0) * 10 * second - 0.5 * second),
      search: () => Promise.reject(Error('Exact names need no recheck')),
    });
    expect(starts).toHaveLength(2);
    expect(lines.map((l) => l.choices[0]?.id)).toEqual([
      'Losartan 50 mg',
      'Metformin 50 mg',
      'Amlodipine 50 mg',
      'Losartan 50 mg',
    ]);
  });
  it('reads the first part of a long recording before the rest has been spoken', async () => {
    // The same four orders of ten seconds.
    const said = ['Losartan', 'Metformin', 'Amlodipine', 'Losartan'].map(
      (name) => `Two tablets of ${name} 50 mg.`,
    );
    const whole = new Int16Array(second * 40);
    for (let i = 0; i < whole.length; i++)
      if (i % (second * 10) < second * 9.3) whole[i] = i % 2 ? 3000 : -3000;
    const steps: string[] = [];
    let spoken = 31;
    const reader = {
      read: (part: Int16Array<ArrayBuffer>) => {
        const from = part.byteOffset / 2;
        steps.push(`read from ${String(from / second)}`);
        const first = Math.round(from / second / 10),
          last = Math.ceil((from + part.length) / second / 10);
        return Promise.resolve(said.slice(first, last).join(' '));
      },
      end: (words: string) =>
        Promise.resolve((words.match(/50 mg\./g)?.length ?? 0) * 10 * second - 0.5 * second),
      search: () => Promise.reject(Error('Exact names need no recheck')),
    };
    const stock = shop(
      ...['Losartan', 'Metformin', 'Amlodipine'].map((name) => product(name, '50 mg')),
    );
    const live = await readOrders(
      stock,
      (samples) => {
        // The first request is met by a recording that is still going on.
        if (samples > spoken * second) {
          steps.push('stop');
          spoken = 40;
        }
        return Promise.resolve({
          pcm: whole.subarray(0, spoken * second),
          ended: spoken === 40,
        });
      },
      reader,
    );
    expect(steps).toEqual(['read from 0', 'stop', expect.stringMatching(/^read from (?!0$)/)]);
    expect(live).toEqual(await readOrders(stock, whole, reader));
    expect(live.lines).toHaveLength(4);
  });
  it('goes back to an earlier order when there is no pause before the last one', async () => {
    // Orders of eight seconds. The second and third are spoken without a pause between them.
    const said = ['Losartan', 'Metformin', 'Amlodipine', 'Losartan'].map(
      (name) => `Two tablets of ${name} 50 mg.`,
    );
    const pcm = new Int16Array(second * 32);
    for (let i = 0; i < pcm.length; i++)
      if (i % (second * 8) < second * 7.4 || Math.floor(i / second / 8) === 1)
        pcm[i] = i % 2 ? 3000 : -3000;
    const starts: number[] = [];
    const { lines } = await readOrders(
      shop(...['Losartan', 'Metformin', 'Amlodipine'].map((name) => product(name, '50 mg'))),
      pcm,
      {
        read: (part) => {
          const from = part.byteOffset / 2 / second;
          starts.push(Math.round(from));
          return Promise.resolve(
            said
              .slice(Math.round(from / 8), Math.ceil((from + part.length / second) / 8))
              .join(' '),
          );
        },
        end: (words) => Promise.resolve((words.match(/50 mg\./g)?.length ?? 0) * 8 * second),
        search: () => Promise.reject(Error('Exact names need no recheck')),
      },
    );
    expect(starts).toEqual([0, 8]);
    expect(lines.map((l) => l.choices[0]?.id)).toEqual([
      'Losartan 50 mg',
      'Metformin 50 mg',
      'Amlodipine 50 mg',
      'Losartan 50 mg',
    ]);
  });
  describe('where the parts of a long recording meet', () => {
    // Orders of three seconds with a short pause after each. `late` shifts the place that the
    // decoder gives for the end of the words, as when it mistakes one "nine tablets" for another.
    const split = async (names: string[], late: (words: number) => number) => {
      const said = names.map((name) => `${name} 50 mg, nine tablets.`);
      const pcm = new Int16Array(second * 3 * names.length);
      for (let i = 0; i < pcm.length; i++)
        if (i % (second * 3) < second * 2.6) pcm[i] = i % 2 ? 3000 : -3000;
      const starts: number[] = [];
      const { lines } = await readOrders(
        shop(...[...new Set(names)].map((name) => product(name, '50 mg'))),
        pcm,
        {
          read: (part) => {
            const from = part.byteOffset / 2 / second;
            starts.push(Math.round(from / 3));
            return Promise.resolve(
              said
                .slice(Math.round(from / 3), Math.ceil((from + part.length / second) / 3))
                .join(' '),
            );
          },
          end: (words) => {
            const n = words.match(/tablets/g)?.length ?? 0;
            return Promise.resolve((n * 3 - 0.2 + late(n)) * second);
          },
          search: () => Promise.reject(Error('Exact names need no recheck')),
        },
      );
      return { starts, heard: lines.map((l) => l.choices[0]?.id.replace(' 50 mg', '')) };
    };
    const names = ['Losartan', 'Metformin', 'Amlodipine', 'Warfarin', 'Furosemide', 'Captopril'];
    const list = [...names, ...names];

    it('does not read orders twice when the decoder gives an impossible place', async () => {
      // The first part ends after eight orders. The place asked for first is after seven.
      const { starts, heard } = await split(list, (n) => (n === 7 ? -12 : 0));
      expect(starts).toEqual([0, 6]);
      expect(heard).toEqual(list);
    });
    it('leaves out an order it already has when the next part starts one order early', async () => {
      const { starts, heard } = await split(list, () => -2.5);
      expect(starts).toEqual([0, 6]);
      expect(heard).toEqual(list);
    });
    it('goes on from there after pauses in which the list was read as if it were all', async () => {
      const said = list.map((name) => `${name} 50 mg, nine tablets.`);
      const all = new Int16Array(second * 3 * list.length);
      for (let i = 0; i < all.length; i++)
        if (i % (second * 3) < second * 2.6) all[i] = i % 2 ? 3000 : -3000;
      // After three orders, after the first part, after eleven orders and at the end.
      const steps = [
        { seconds: 9, paused: true },
        { seconds: 30.5 },
        { seconds: 33, paused: true },
        { seconds: 36, ended: true },
      ];
      const starts: number[] = [];
      const { lines, failed } = await readOrders(
        shop(...names.map((name) => product(name, '50 mg'))),
        () => {
          const { seconds, ended = false, paused = false } = steps.shift() ?? { seconds: 36 };
          return Promise.resolve({ pcm: all.slice(0, seconds * second), ended, paused });
        },
        {
          read: (part) => {
            const from = part.byteOffset / 2 / second;
            starts.push(Math.round(from / 3));
            const to = Math.ceil((from + part.length / second) / 3);
            return Promise.resolve(said.slice(Math.round(from / 3), to).join(' '));
          },
          end: (words) =>
            Promise.resolve(((words.match(/tablets/g) ?? []).length * 3 - 0.2) * second),
          search: () => Promise.reject(Error('Exact names need no recheck')),
        },
      );
      expect(steps).toEqual([]);
      expect(starts).toEqual([0, 0, 7, 7]);
      expect(lines.map((l) => l.choices[0]?.id.replace(' 50 mg', ''))).toEqual(list);
      expect(failed).toBe(false);
    });
    it('keeps a medicine that was really asked for twice', async () => {
      for (const at of [6, 7, 8, 9]) {
        const twice = list.with(at, list[at - 1] ?? '');
        expect((await split(twice, () => 0)).heard).toEqual(twice);
      }
    });
  });
});

describe('a list that is read in the pauses while it is spoken', () => {
  const stock = shop(
    product('Losartan', '50 mg'),
    product('Metformin', '500 mg'),
    product('Amlodipine', '5 mg'),
    product('Warfarin', '3 mg'),
  );
  const said = [
    'Two tablets of Losartan 50 mg.',
    'Three tablets of Metformin 500 mg.',
    'Nine tablets of Amlodipine 5 mg.',
  ];
  const heard = [
    'Two tablets of Law started 50 mg.',
    'Three tablets of Mad farming 500 mg.',
    'Nine tablets of Hamlet opening 5 mg.',
  ];
  // Every order takes three seconds and is followed by half a second of silence.
  const spoken = (orders: number, silence = 0) => {
    const pcm = new Int16Array(second * (3.5 * orders + silence));
    for (let i = 0; i < second * 3.5 * orders; i++)
      if (i % (second * 3.5) < second * 3) pcm[i] = i % 2 ? 3000 : -3000;
    return pcm;
  };
  const listen = async (steps: { pcm: Int16Array<ArrayBuffer>; ended?: boolean }[]) => {
    const looks: number[] = [];
    let reads = 0,
      searches = 0,
      step = 0;
    const search = sound(said.join(' '));
    const result = await readOrders(
      stock,
      () => {
        looks.push(searches);
        const { pcm, ended = false } = steps[step++] ?? { pcm: spoken(0) };
        return Promise.resolve({ pcm, ended, paused: !ended });
      },
      {
        read: (part) => {
          reads++;
          return Promise.resolve(heard.slice(0, Math.round(part.length / second / 3.5)).join(' '));
        },
        end: () => Promise.reject(Error('Not needed')),
        search: (request) => {
          searches++;
          return search(request);
        },
      },
    );
    return { ...result, reads, searches, looks };
  };
  const names = (lines: Awaited<ReturnType<typeof listen>>['lines']) =>
    lines.map((l) => [l.qty, l.choices[0]?.brandName]);

  it('is ready when nothing more is said', async () => {
    const once = await listen([{ pcm: spoken(3), ended: true }]);
    expect(once.searches).toBeGreaterThan(2);
    const { lines, reads, searches } = await listen([
      { pcm: spoken(3) },
      { pcm: spoken(3, 0.8), ended: true },
    ]);
    expect(reads).toBe(1);
    expect(searches).toBe(once.searches);
    expect(names(lines)).toEqual(names(once.lines));
  });
  it('rechecks only what was not there in the pause', async () => {
    const once = await listen([{ pcm: spoken(3), ended: true }]);
    const { lines, texts, reads, searches, looks } = await listen([
      { pcm: spoken(2) },
      { pcm: spoken(3), ended: true },
    ]);
    expect(reads).toBe(2);
    expect(searches - (looks[1] ?? 0)).toBeLessThan(once.searches);
    expect(names(lines)).toEqual(names(once.lines));
    expect(texts).toEqual(once.texts);
  });
});

describe('an order that is written more than once', () => {
  const once = 'One strip of Losartan 50 mg. ';
  const reader = (...texts: string[]) => {
    const asked: boolean[] = [];
    return {
      asked,
      read: (again: boolean) => {
        asked.push(again);
        return Promise.resolve(texts[Math.min(asked.length, texts.length) - 1] ?? '');
      },
    };
  };
  it('listens again and drops copies that were never said', async () => {
    const r = reader(once.repeat(2), once);
    expect(await readTwice(r.read, 3)).toEqual({ text: once, doubtful: false });
    expect(r.asked).toEqual([false, true]);
  });
  it('listens once when nothing repeats', async () => {
    const r = reader(once + 'Two tablets of Warfarin 5 mg.');
    expect((await readTwice(r.read, 5)).text).toContain('Warfarin');
    expect(r.asked).toEqual([false]);
  });
  it('keeps an order that was really said twice', async () => {
    const r = reader(once.repeat(2));
    expect(repeats((await readTwice(r.read, 6)).text)).toBe(1);
  });
  it('goes back to the first reading when the second one loses another order', async () => {
    const first = once.repeat(2) + 'Two tablets of Warfarin 5 mg.';
    const r = reader(first, once, first);
    expect((await readTwice(r.read, 8)).text).toBe(first);
    expect(r.asked).toEqual([false, true, false]);
  });
  it('keeps each order once and asks for a check when nobody could speak that fast', async () => {
    const r = reader((once + 'Two tablets of Warfarin 5 mg. ').repeat(20));
    const { text, doubtful } = await readTwice(r.read, 4);
    expect(doubtful).toBe(true);
    expect(segment(text)).toHaveLength(2);
  });
  it('shows one row and asks the user to verify it', async () => {
    const pcm = new Int16Array(16000 * 4).map((_, i) => (i % 2 ? 3000 : -3000));
    const { lines, failed } = await readOrders(shop(product('Losartan', '50 mg')), pcm, {
      read: () => Promise.resolve(once.repeat(25)),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('Not needed')),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ qty: 1, unit: 'strip', strength: '50 mg' });
    expect(failed).toBe(true);
  });
});

describe('an order that is said twice and written once', () => {
  const order = 'Two strips of Losartan 50 mg.';
  // Speech, a pause, and speech again.
  const pcm = new Int16Array(second * 9).map((_, i) =>
    i > second * 4 && i < second * 5 ? 0 : i % 2 ? 3000 : -3000,
  );
  const listen = async (first: string, last: string, whole = order, samples = pcm) => {
    const asked: number[] = [];
    const { lines } = await readOrders(shop(product('Losartan', '50 mg')), samples, {
      read: (part) => {
        asked.push(part.length);
        if (part.length === samples.length) return Promise.resolve(whole);
        return Promise.resolve(part.byteOffset ? last : first);
      },
      end: () => Promise.reject(Error('Not needed')),
      search: sound(whole),
    });
    return { asked: asked.length, counts: lines.map((l) => l.qty) };
  };
  it('keeps both when each side of the pause gives the same order', async () => {
    expect(await listen(order, 'Two strips of Losarten 50 mg.')).toEqual({
      asked: 3,
      counts: [2, 2],
    });
  });
  it('keeps both when each side is a complete order of its own', async () => {
    expect((await listen(order, 'Three strips of Losartan 50 mg.')).counts).toEqual([2, 3]);
  });
  it('stays with one when a side is not complete', async () => {
    expect((await listen(order, 'Three strips.')).counts).toEqual([2]);
    expect((await listen(order, 'Losartan 50 mg.')).counts).toEqual([2]);
    expect((await listen('Two strips of', 'Losartan 50 mg.')).counts).toEqual([2]);
  });
  it('does not listen again when the recording is as long as its words', async () => {
    const short = pcm.subarray(second * 2.5, second * 6.5);
    expect(await listen(order, order, order, short)).toEqual({ asked: 1, counts: [2] });
  });
});

describe('orders that were left out of the text', () => {
  const said = [
    'Two tablets of Losartan 50 mg.',
    'Ten capsules of Cefalexin 250 mg.',
    'Three tablets of Metformin 500 mg.',
    'One bottle of Salbutamol 100 mg.',
  ];
  const stock = shop(
    product('Losartan', '50 mg'),
    product('Cefalexin', '250 mg', 'Capsule'),
    product('Metformin', '500 mg'),
    product('Salbutamol', '100 mg', 'Bottle'),
  );
  // Each order takes three seconds and is followed by one of silence.
  const pcm = new Int16Array(second * 16).map((_, i) =>
    i % (second * 4) < second * 3 ? (i % 2 ? 3000 : -3000) : 0,
  );
  const listen = async (
    written: (orders: string[], from: number) => string,
    samples = pcm,
    // Told how long the recording is that the helper has at that moment.
    searched?: (held: number) => void,
  ) => {
    const reads: number[] = [];
    const result = await readOrders(stock, samples, {
      read: (part) => {
        const from = part.byteOffset / 2 / second;
        reads.push(part.length / second);
        const orders = said.slice(
          Math.round(from / 4),
          Math.round((from + part.length / second) / 4),
        );
        return Promise.resolve(written(orders, from));
      },
      end: () => Promise.reject(Error('Not needed')),
      search: () => {
        if (!searched) return Promise.reject(Error('Exact names need no recheck'));
        searched(reads.at(-1) ?? 0);
        return Promise.resolve([]);
      },
    });
    return {
      ...result,
      reads,
      names: result.lines.map((l) => l.choices[0]?.brandName.split(' ')[0]),
    };
  };
  const all = ['Losartan', 'Cefalexin', 'Metformin', 'Salbutamol'];
  it('come back when the recording is heard in parts', async () => {
    const { names, missed, lines } = await listen((orders) =>
      orders.length > 2 ? (orders[1] ?? '') : orders.join(' '),
    );
    expect(names).toEqual(all);
    expect(lines.map((l) => l.qty)).toEqual([2, 10, 3, 1]);
    expect(missed).toBe(false);
  });
  it('are only compared with the part of the recording they are in', async () => {
    // In the whole recording a search would skip the first order again and take the next one.
    const held: number[] = [];
    const { lines } = await listen(
      (orders) =>
        orders.length > 2
          ? (orders[1] ?? '')
          : orders
              .join(' ')
              .replace('Losartan', 'the fallen sin')
              .replace('Metformin', 'the green one'),
      pcm,
      (seconds) => held.push(seconds),
    );
    expect(lines.map((l) => l.qty)).toEqual([2, 10, 3, 1]);
    // Both parts have an unclear order.
    expect(new Set(held).size).toBe(2);
    expect(Math.max(...held)).toBeLessThan(9);
  });
  it('come back when the one that was written sounds different on its own', async () => {
    const { lines, missed } = await listen(
      (orders) =>
        orders.length > 2
          ? (orders[1] ?? '')
          : orders.join(' ').replace('Cefalexin', 'the fallen sin'),
      pcm,
      () => undefined,
    );
    expect(lines.map((l) => l.qty)).toEqual([2, 10, 3, 1]);
    expect(missed).toBe(false);
  });
  it('are looked for in smaller parts when a half is too short as well', async () => {
    const { names } = await listen((orders) => orders.at(-1) ?? '');
    expect(names).toEqual(all);
  });
  it('are not made up from a part that repeats itself', async () => {
    const { names, missed } = await listen((orders) =>
      orders.length > 2 ? (orders[1] ?? '') : Array(25).fill(orders[0]).join(' '),
    );
    expect(names).toEqual(['Cefalexin']);
    expect(missed).toBe(true);
  });
  it('are reported when no part has them', async () => {
    const { names, missed } = await listen((orders, from) => (from ? '' : (orders[0] ?? '')));
    expect(names).toEqual(['Losartan']);
    expect(missed).toBe(true);
  });
  it('are not suspected in a complete text or behind a steady noise', async () => {
    const complete = await listen((orders) => orders.join(' '));
    expect(complete).toMatchObject({ names: all, missed: false, reads: [16] });
    const noise = new Int16Array(second * 16).map((_, i) => (i % 2 ? 900 : -900));
    const steady = await listen((orders) => orders[0] ?? '', noise);
    expect(steady).toMatchObject({ names: ['Losartan'], missed: false, reads: [16] });
  });
});

describe('a name whose strength is not in the stock record', () => {
  const missed = (name: string, strength: string, unit = 'strip') => ({
    name,
    qty: 1,
    unit,
    strength,
    uncertain: false,
    inferred: false,
    choices: [],
    confidence: 0,
    gap: 0,
    ambiguous: true,
    unsure: true,
  });
  const ids = (stock: ReturnType<typeof shop>, ...said: [string, string, string?]) =>
    withUnlisted(stock, missed(...said)).choices.map((p) => p.id);
  it('offers the product to be checked, also when its last letter was not heard', () => {
    const stock = shop(product('Zentamol Advance Tabs 100s'), product('Warfarin', '5 mg'));
    expect(withUnlisted(stock, missed('Zentamo', '500 mg'))).toMatchObject({
      unsure: false,
      unlisted: true,
      ambiguous: true,
      choices: [{ id: 'Zentamol Advance Tabs 100s' }],
    });
  });
  it('never offers a product that lists another strength', () => {
    const stock = shop(product('Losartan', '100 mg'), product('Losartan 25 30s'));
    expect(ids(stock, 'Losartan', '50 mg')).toEqual([]);
    expect(withUnlisted(stock, missed('Losartan', '50 mg')).unsure).toBe(true);
    expect(ids(stock, 'Losartan', '25 mg')).toEqual(['Losartan 25 30s']);
  });
  it('says which strengths stock lists when only the strength is missing', () => {
    const stock = shop(product('Losartan', '100 mg'), product('Losartan', '25 mg'));
    expect(withUnlisted(stock, missed('Losartan', '50 mg'))).toMatchObject({
      unsure: true,
      choices: [],
      listed: { name: 'Losartan', strengths: ['25 mg', '100 mg'] },
    });
    expect(withUnlisted(stock, missed('Valsartan', '50 mg'))).not.toHaveProperty('listed');
  });
  it('finds a name that stock spells differently', () => {
    const stock = shop(product('Metronidazloe', '400 mg'), product('Metronidazloe', '200 mg'));
    expect(ids(stock, 'Metronidazole', '400 mg')).toEqual(['Metronidazloe 400 mg']);
  });
  it('never takes one well known medicine for another', () => {
    expect(ids(shop(product('Cloxacillin')), 'Dicloxacillin', '250 mg')).toEqual([]);
  });
  it('never offers another medicine or another form', () => {
    const stock = shop(product('Zentamol Syrup 100ml', '', 'Syrup'), product('Warfarin'));
    expect(ids(stock, 'Zentamol', '500 mg')).toEqual([]);
    expect(ids(stock, 'Zentamol', '120 mg', 'bottle')).toEqual(['Zentamol Syrup 100ml']);
    expect(ids(stock, 'Zantac', '150 mg')).toEqual([]);
  });
  it('leaves a line that already has a suggestion as it is', () => {
    const stock = shop(product('Losartan'));
    const line = { ...missed('Losartan', '50 mg'), choices: [product('Other')], unsure: false };
    expect(withUnlisted(stock, line)).toBe(line);
  });
  it('shows tablets that are only sold loose when a strip is asked for', async () => {
    const stock = shop(product('Losartan', '50 mg', 'Tablet', 'tablet'));
    const pcm = new Int16Array(16000 * 4).map((_, i) => (i % 2 ? 3000 : -3000));
    const { lines } = await readOrders(stock, pcm, {
      read: () => Promise.resolve('One strip of Losartan 50 mg.'),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('Not needed')),
    });
    expect(lines[0]).toMatchObject({ qty: 1, unit: 'strip', ambiguous: true });
    expect(lines[0]?.choices.map((p) => p.id)).toEqual(['Losartan 50 mg']);
  });
});

describe('a close name that both looks agree on', () => {
  const names = ['Zentamol', 'Corvadin', 'Pelorin', 'Mirtavol', 'Dexolan', 'Fenoril', 'Sulprex'];
  const stock = shop(...names.map((name) => product(name, '10 mg')));
  const text = 'Two tablets of Sentamole 10 mg.';
  // The higher the cost of a difference, the less the recording supports the stock name.
  const look = async (each: number) => {
    const [order] = segment(text);
    if (!order) throw Error('No order');
    return recheck(stock, text, order, undefined, sound(text, each));
  };
  it('is accepted a little below even odds, and not much below them', async () => {
    let accepted = 0,
      refused = 0;
    for (const each of [6.7, 6.9, 7.5, 8]) {
      const result = await look(each);
      expect(result.second?.options[0]?.family.key).toBe('zentamol');
      expect(result.odds).toBeLessThan(0);
      if (result.answer) accepted++;
      else refused++;
      expect(!!result.answer).toBe(result.odds >= -0.75);
    }
    expect([accepted, refused]).toEqual([2, 2]);
  });
});

describe('a medicine that stock only has in another strength', () => {
  const stock = shop(
    product('Pelvas', '5 mg'),
    product('Corlovas', '10 mg'),
    product('Zenrovas', '10 mg'),
    product('Tolvidin', '10 mg'),
  );
  it('is named, and a similar name in the right strength is not put forward', async () => {
    const said = 'Six tablets of Pelvas 10 mg.';
    for (const heard of [said, 'Six tablets of Plvas 10 mg.']) {
      const [first] = await read(stock, heard, said);
      const line = first && withUnlisted(stock, first);
      expect(line).toMatchObject({ qty: 6, unsure: true, strength: '10 mg' });
      expect(line?.listed).toEqual({ name: 'Pelvas', strengths: ['5 mg'] });
      expect(line?.choices[0]?.id).toBe('Pelvas 5 mg');
    }
  });
  it('goes before a similar name in the right strength', async () => {
    const names = ['Corlovas', 'Pulvinal', 'Palvidex'].map((name) => product(name, '10 mg'));
    const near = shop(product('Pelvas', '312.5 mg'), ...names);
    const [line] = await read(near, 'Six tablets of Pulvis 10 mg.', 'Six tablets of Pelvas 10 mg.');
    expect(line).toMatchObject({ unsure: true, listed: { name: 'Pelvas' } });
  });
  it('does not stand in the way of the one that was asked for', async () => {
    const said = 'Six tablets of Corlovas 10 mg.';
    const [line] = await read(stock, 'Six tablets of Corlvas 10 mg.', said);
    expect(line?.unsure).toBeFalsy();
    expect(line?.choices[0]?.id).toBe('Corlovas 10 mg');
  });
  it('is still found when only the volume was left out', async () => {
    const syrup = shop(product('Pelvas', '125 mg/5 ml', 'Bottle'), product('Corlovas', '125 mg'));
    const said = 'One bottle of Pelvas 125 mg.';
    const [line] = await read(syrup, said, said);
    expect(line?.choices[0]?.id).toBe('Pelvas 125 mg/5 ml');
  });
});

describe('two brands with nearly the same name', () => {
  const stock = shop(
    product('Vantolac', '10 mg'),
    product('Vantolar', '10 mg'),
    product('Vantolar', '20 mg'),
    ...['Corvadin', 'Pelorin', 'Mirtavol', 'Dexolan'].map((name) => product(name, '10 mg')),
  );
  const heard = 'Three tablets of Vantolar 10 mg.';
  const ask = async (said: string, each: number, text = heard) => {
    const listen = take(text, sound(said, each));
    return (await readOrders(stock, new Int16Array(second * 5), listen)).lines[0];
  };
  it('are both shown when the recording fits either', async () => {
    const line = await ask(heard, 1);
    expect(line).toMatchObject({ unsure: true, qty: 3, either: ['Vantolar', 'Vantolac'] });
    expect(line?.choices.slice(0, 2).map((p) => p.id)).toEqual([
      'Vantolar 10 mg',
      'Vantolac 10 mg',
    ]);
  });
  it('need no question when the recording or the strength tells them apart', async () => {
    const clear = await ask(heard, 6);
    expect(clear?.either).toBeUndefined();
    expect(clear?.unsure).toBeFalsy();
    expect(clear?.choices[0]?.id).toBe('Vantolar 10 mg');
    const strength = heard.replace('10', '20');
    const other = await ask(strength, 1, strength);
    expect(other?.either).toBeUndefined();
    expect(other?.choices[0]?.id).toBe('Vantolar 20 mg');
  });
  it('need no question when a figure in the name tells them apart', async () => {
    const vitamins = shop(
      ...['Vitamin B 12', 'Vitamin C Orange', 'Vitamin D Drops', 'Pelorin'].map((n) => product(n)),
    );
    const said = 'Ten tablets of Vitamin B12.';
    const listen = take(said, sound('Ten tablets of Vitamin B.', 1));
    const [line] = (await readOrders(vitamins, new Int16Array(second * 5), listen)).lines;
    expect(line?.either).toBeUndefined();
    expect(line?.unsure).toBeFalsy();
    expect(line?.choices[0]?.brandName).toBe('Vitamin B 12');
  });
  it('are told apart by the recording when the wrong one was written', async () => {
    const line = await ask('Three tablets of Vantolac 10 mg.', 6);
    expect(line?.either ?? [line?.choices[0]?.id]).toContain('Vantolac 10 mg');
  });
});

describe('two medicines with other names that fit about equally well', () => {
  const others = ['Pelorin', 'Corvadin', 'Mirtaxen'].map((n) => product(n, '10 mg'));
  const stock = shop(product('Domivar', '10 mg'), product('Tomivel', '10 mg'), ...others);
  const ask = async (products: typeof stock, heard: string, said: string, each: number) => {
    const reader = take(heard, sound(said, each));
    return (await readOrders(products, new Int16Array(second * 5), reader)).lines[0];
  };
  // Two letters from either name, both as it was written and as it sounds.
  const between = 'Three tablets of Somiver 10 mg.';
  it('are put as a question, and neither is chosen', async () => {
    const line = await ask(stock, between, between, 1);
    expect(line).toMatchObject({ qty: 3, unsure: true });
    expect([...(line?.either ?? [])].sort()).toEqual(['Domivar', 'Tomivel']);
    expect(
      line?.choices
        .slice(0, 2)
        .map((p) => p.id)
        .sort(),
    ).toEqual(['Domivar 10 mg', 'Tomivel 10 mg']);
  });
  it('need no question when one of them was written or heard clearly', async () => {
    const said = 'Three tablets of Domivar 10 mg.';
    for (const heard of [said, 'Three tablets of Domiver 10 mg.']) {
      const line = await ask(stock, heard, said, 2.5);
      expect(line?.either).toBeUndefined();
      expect(line?.unsure).toBeFalsy();
      expect(line?.choices[0]?.id).toBe('Domivar 10 mg');
    }
  });
  it('need no question when they are two spellings of one name', async () => {
    // Stock lists it both ways, and the second one without its generic name.
    const both = shop(product('Loratadine', '10 mg'), product('Loratidine', '10 mg'), ...others);
    for (const heard of ['Loratedine', 'Lorratodine']) {
      const said = `Three tablets of ${heard} 10 mg.`;
      const line = await ask(both, said, said, 1);
      expect(line?.either).toBeUndefined();
      expect(line?.unsure).toBeFalsy();
      expect(line?.choices[0]?.brandName).toMatch(/^Lorat[ai]dine/);
    }
  });
  it('need no question when they are brands of the same medicine', async () => {
    const brand = (name: string) => ({ ...product(name, '10 mg'), genericName: 'Pelotrexin' });
    const same = shop(brand('Domivar'), brand('Tomivel'), ...others);
    expect((await ask(same, between, between, 1))?.either).toBeUndefined();
  });
});

describe('an order that is hard to hear between others', () => {
  const names = ['Zentamol', 'Corvadin', 'Pelorin', 'Mirtavol', 'Dexolan', 'Fenoril', 'Sulprex'];
  const stock = shop(...names.map((name) => product(name, '10 mg')));
  const said = ['Two tablets of Corvadin 10 mg.', 'Two tablets of Zentamol 10 mg.'];
  const whole = 'Two tablets of Corvadin 10 mg. Two tablets of Sender moll 10 mg.';
  // Three seconds for each order. The second one is only clear when it is heard alone.
  const listen = async (alone: string, each: number, truth = said[1] ?? '') => {
    const pcm = new Int16Array(second * 6).map((_, i) => (i % 2 ? 3000 : -3000));
    const parts: number[][] = [];
    const { lines, failed } = await readOrders(stock, pcm, {
      read: (part) => {
        parts.push([part.byteOffset / 2 / second, part.length / second]);
        return Promise.resolve(parts.length === 1 ? whole : alone);
      },
      end: (words) => Promise.resolve(words.length > 40 ? second * 6 : second * 3),
      search: (request) =>
        parts.length === 1 ? sound(whole, each)(request) : sound(truth)(request),
    });
    return { lines, failed, parts };
  };
  const unclear = 1.6;
  it('is heard once more on its own', async () => {
    const { lines, parts, failed } = await listen('Two tablets of Zentamol 10 mg.', unclear);
    expect(failed).toBe(false);
    expect(parts).toEqual([
      [0, 6],
      [2.75, 3.25],
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.unsure).toBeFalsy();
    expect(lines[1]).toMatchObject({ qty: 2, unit: 'tablet', strength: '10 mg' });
    expect(lines[1]?.choices[0]?.id).toBe('Zentamol 10 mg');
  });
  it('stays open when that finds another medicine or several orders', async () => {
    const other = 'Two tablets of Fenoril 10 mg.';
    for (const alone of [other, whole, '']) {
      const { lines, parts } = await listen(alone, unclear, other);
      expect(parts).toHaveLength(2);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatchObject({ unsure: true, qty: 2 });
    }
  });
  it('is not heard again when nothing in stock is likely', async () => {
    const { lines, parts } = await listen('Two tablets of Zentamol 10 mg.', 3);
    expect(parts).toHaveLength(1);
    expect(lines[1]?.unsure).toBe(true);
  });
});

// Last in this file, because the names stay loaded.
describe('medicines in the national register', () => {
  it('knows every registered medicine, so that a similar name in stock is not offered', async () => {
    await loadRegisteredNames();
    expect(registeredNames().length).toBeGreaterThan(3000);
    // Rofast is in the national register and not in this stock.
    const stock = shop(product('Rovas', '10 mg'), product('Warfarin', '5 mg'));
    const said = 'Ten tablets of Rofast 10 mg.';
    for (const heard of [said, 'Ten tablets of Rofust 10 mg.']) {
      const [line] = await read(stock, heard, said);
      expect(line).toMatchObject({ qty: 10, unsure: true, absent: true, known: 'Rofast' });
    }
    const own = 'Ten tablets of Rovas 10 mg.';
    const [line] = await read(stock, 'Ten tablets of Rovus 10 mg.', own);
    expect(line?.absent).toBeUndefined();
    expect(line?.choices[0]?.id).toBe('Rovas 10 mg');
  });
  it('only takes a similar name into account in a strength it is made in', async () => {
    await loadRegisteredNames();
    // Rofast is registered with 10 and 20 mg.
    const between = (mg: number) => `Ten tablets of Rofas ${mg} mg.`;
    for (const mg of [5, 10]) {
      const stock = shop(product('Rovas', `${mg} mg`), product('Warfarin', `${mg} mg`));
      const [line] = await read(stock, between(mg), between(mg));
      expect(line?.unsure ?? false).toBe(mg === 10);
    }
    const stock = shop(product('Rovas', '5 mg'), product('Warfarin', '5 mg'));
    const [line] = await read(stock, 'Ten tablets of Rofast 5 mg.', 'Ten tablets of Rofast 5 mg.');
    expect(line).toMatchObject({ absent: true, known: 'Rofast' });
  });
  it('asks when a stocked name sounds the same as a registered one', async () => {
    await loadRegisteredNames();
    // Both are registered, only Coartem is in this stock, and without a strength they sound alike.
    const stock = shop(product('Coartem', '80/480 mg'), product('Warfarin', '5 mg'));
    const said = 'Ten tablets of Cortum.';
    const [line] = await read(stock, said, said);
    expect(line).toMatchObject({ qty: 10, unsure: true, either: ['Coartem', 'Cortum'] });
    expect(line?.absent).toBeUndefined();
    expect(line?.choices[0]?.brandName).toMatch(/^Coartem/);
    // Cortum is made with 500 mg and Coartem is not, so there is nothing to ask.
    const strong = 'Ten tablets of Cortum 500 mg.';
    const [other] = await read(stock, strong, strong);
    expect(other).toMatchObject({ unsure: true, absent: true, known: 'Cortum' });
    expect(other?.either).toBeUndefined();
  });
  it('does not ask about a name that only looks similar', async () => {
    await loadRegisteredNames();
    const stock = shop(product('Rovas', '10 mg'), product('Warfarin', '5 mg'));
    const said = 'Ten tablets of Rofast.';
    const [line] = await read(stock, said, said);
    expect(line).toMatchObject({ unsure: true, absent: true, known: 'Rofast' });
    expect(line?.either).toBeUndefined();
  });
  it('does not take the end of a longer name for a stocked medicine', async () => {
    await loadRegisteredNames();
    // Presartan is registered. Only a name that ends in these letters is in stock.
    const stock = shop(product('Zepresartan', '50 mg'), product('Losartan', '50 mg'));
    const said = 'Ten tablets of Presartan 50 mg.';
    const [line] = await read(stock, said, said);
    expect(line).toMatchObject({ qty: 10, unsure: true, absent: true });
  });
  it('still offers a stocked medicine under a longer or shorter registered name', async () => {
    await loadRegisteredNames();
    const stock = shop(product('Rofast Plus', '10 mg'), product('Warfarin', '5 mg'));
    for (const said of ['Ten tablets of Rofast 10 mg.', 'Ten tablets of Warfarin sodium 5 mg.']) {
      const [line] = await read(stock, said, said);
      expect(line?.absent).toBeUndefined();
      expect(line?.choices[0]?.id).toMatch(/Rofast Plus|Warfarin/);
      expect(line?.unsure).toBeFalsy();
    }
  });
});

describe('a figure without a unit after the name', () => {
  it('is a strength of the medicine by itself before one of a kit that contains it', async () => {
    const kit = {
      ...product('Zykit', '', 'Tablet', 'Tablet'),
      genericName: 'Zentazole + Mirtamycin + Lorvidazole',
      strengthValue: '150mg + 1g + 1g',
    };
    const all = shop(kit, product('Zentazole', '150 mg', 'Capsule'), product('Zentazole', '50 mg'));
    const said = 'Ten tablets of Zentazole 150.';
    const [line] = await read(all, said, said);
    expect(line).toMatchObject({ qty: 10, unit: 'tablet' });
    expect(line?.unsure).toBeUndefined();
    expect(line?.choices[0]?.id).toBe('Zentazole 150 mg');
  });
  it('is not the number of tablets in the pack', async () => {
    const all = shop(
      { ...product('Zentofenac tabs 100s'), strengthValue: '' },
      product('Zentofenac SR', '100 mg'),
    );
    const said = 'Ten tablets of Zentofenac 100.';
    const [line] = await read(all, said, said);
    expect(line?.choices[0]?.id).toBe('Zentofenac SR 100 mg');
  });
});

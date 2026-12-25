import type { PosProductRecord as Product } from './RetailPos.js';

// Match only named selling levels. A dosage form alone never authorizes a conversion.
const aliases: Record<string, string> = {
  tab: 'tablet',
  tabs: 'tablet',
  tablets: 'tablet',
  cap: 'capsule',
  caps: 'capsule',
  capsules: 'capsule',
  strips: 'strip',
  bottles: 'bottle',
  boxes: 'box',
  packs: 'pack',
  tubes: 'tube',
  vials: 'vial',
  ampoules: 'ampoule',
  ampule: 'ampoule',
  ampules: 'ampoule',
  sachets: 'sachet',
  inhalers: 'inhaler',
  suppositories: 'suppository',
  pessaries: 'pessary',
  injections: 'injection',
  packet: 'pack',
  packets: 'pack',
  blister: 'strip',
  blisters: 'strip',
  pieces: 'piece',
  units: 'unit',
};
/** Other words for a unit, as they are said. An empty name counts without saying in what. */
const said: Record<string, string> = {
  pill: '',
  piece: '',
  ampul: 'ampoule',
  ampel: 'ampoule',
  suppositorie: 'suppository',
  pessarie: 'pessary',
};
/** What a spoken unit word, in the singular or plural, is called here. */
export function unitName(word: string) {
  const key = word.toLowerCase();
  if (Object.hasOwn(aliases, key)) return aliases[key] ?? '';
  const one = key.replace(/(?<=box)es$|s$/, '');
  return said[one] ?? aliases[one] ?? one;
}
function singular(text: string) {
  const key = text.trim().toLowerCase().replace(/\.$/, '');
  return Object.hasOwn(aliases, key) ? aliases[key] : key;
}
export function unitFor(p: Product, unit: string) {
  if (!unit.trim()) return '';
  const wanted = singular(unit);
  const matches = p.units.filter((u) => {
    const name = u.name.trim().split(/[\s(]/)[0] ?? '';
    return singular(u.level) === wanted || singular(name) === wanted;
  });
  return matches.length === 1 ? (matches[0]?.level ?? '') : '';
}

const formWords: [RegExp, string][] = [
  [/(?<![a-z])(?:supp?|suppositor(?:y|ies))(?![a-z])/, 'suppository'],
  [/(?<![a-z])pess(?:ar(?:y|ies))?(?![a-z])/, 'pessary'],
  [/(?<![a-z])(?:inj|inject|injections?|ampoules?|amps?|vials?|i\.?v)(?![a-z])/, 'injection'],
  [/(?<![a-z])(?:drops?|e\/d)(?![a-z])/, 'drops'],
  [/(?<![a-z])(?:syrups?|syrp|syp|syr|susp|suspension|mixture|solution|soln)(?![a-z])/, 'syrup'],
  [/(?<![a-z])(?:creams?|gel|oint|ointment)(?![a-z])/, 'cream'],
  [/(?<![a-z])(?:lotion|shampoo|soap|spray|wash)(?![a-z])/, 'lotion'],
  [/(?<![a-z])(?:evo|acu)?haler|inhaler/, 'inhaler'],
  [/(?<![a-z])(?:sachets?|scht|powder)(?![a-z])/, 'sachet'],
  [/(?<![a-z])(?:tabs?|tablets?)(?![a-z])/, 'tablet'],
  [/(?<![a-z])(?:caps?|capsules?)(?![a-z])/, 'capsule'],
];
/** The form in the stock record, or else the one its name gives. Empty when neither says. */
export function formOf(p: Product) {
  const form = p.dosageForm.trim().toLowerCase().replace(/s$/, '');
  if (form) return form;
  const name = p.brandName.toLowerCase();
  return formWords.find(([words]) => words.test(name))?.[1] ?? '';
}
const swallowed = /^(?:tablet|capsule)$/;
const suits: Record<string, RegExp> = {
  tablet: /^tablet$/,
  capsule: /^capsule$/,
  strip: /^(?:tablet|capsule|suppository|pessary)$/,
  bottle: /^(?:syrup|suspension|oral solution|bottle|drop|drops|lotion)$/,
  tube: /^(?:cream|gel|ointment)$/,
  vial: /^(?:vial|injection)$/,
  ampoule: /^(?:ampoule|injection)$/,
  injection: /^(?:injection|vial|ampoule)$/,
  suppository: /^(?:suppository|pessary)$/,
  pessary: /^(?:pessary|suppository)$/,
  sachet: /^(?:sachet|powder|granule)$/,
  inhaler: /^inhaler$/,
};
/**
 * How well stock without that selling unit suits what was asked for: 1 when its form does, 0.5
 * when the record gives no form. Only to list it for review. It never supplies a unit or says how
 * many are in a pack.
 */
export function formFit(p: Product, unit: string): number {
  const only = p.units.length === 1 ? singular(p.units[0]?.name ?? '') : '';
  // Anything sold in one way only can be asked for by the box or the pack.
  if (unit === 'box' || unit === 'pack') return only ? 1 : 0;
  // Sold loose only. How many are in the strip is for the dispenser to enter.
  if (unit === 'strip' && (only === 'tablet' || only === 'capsule')) return 1;
  // Tablets and capsules also come in bottles, which this record does not show.
  if (unit === 'bottle' && /^(?:tablet|capsule)$/.test((only === 'each' ? formOf(p) : only) ?? ''))
    return 0.5;
  if (only !== 'each') return 0;
  const form = formOf(p);
  if (!form) return 0.5;
  if (suits[unit]?.test(form)) return 1;
  // People ask for tablets of omeprazole, which only comes in capsules. Never ahead of real ones.
  return swallowed.test(unit) && swallowed.test(form) ? 0.4 : 0;
}

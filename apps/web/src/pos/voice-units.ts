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
  pieces: 'piece',
  units: 'unit',
};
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

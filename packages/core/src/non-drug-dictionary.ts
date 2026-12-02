import type { ProductKind } from './product-kind.js';

/**
 * A small built-in list of common NON-medicine items a pharmacy sells (P1b): names, what kind of
 * product each is, and the unit names it is usually counted in. It is deliberately generic: no
 * brands, no sizes or box quantities (those are the shop's to fill in), and nothing clinical.
 * It feeds autocomplete next to the NDA register, and the UI marks its source.
 *
 * The standard sizes that name an item ("22G", "5 ml") are the ones the trade itself uses.
 */

export interface NonDrugItem {
  /** Stable id, `nd-<slug>`. */
  id: string;
  name: string;
  kind: Exclude<ProductKind, 'medicine'>;
  /** Unit names, smallest first: the first is the base unit ("piece"). */
  units: readonly string[];
  /** Extra words people type for it (matched as whole words). */
  also?: readonly string[];
}

const D = 'medical_device_consumable' as const;
const C = 'cosmetic_personal_care' as const;
const S = 'supplement' as const;
const O = 'other' as const;
const pieceBox = ['piece', 'box'] as const;

export const NON_DRUG_ITEMS: readonly NonDrugItem[] = [
  {
    id: 'nd-iv-cannula-18g',
    name: 'IV cannula 18G',
    kind: D,
    units: pieceBox,
    also: ['branula', 'iv catheter'],
  },
  { id: 'nd-iv-cannula-20g', name: 'IV cannula 20G', kind: D, units: pieceBox, also: ['branula'] },
  { id: 'nd-iv-cannula-22g', name: 'IV cannula 22G', kind: D, units: pieceBox, also: ['branula'] },
  { id: 'nd-iv-cannula-24g', name: 'IV cannula 24G', kind: D, units: pieceBox, also: ['branula'] },
  { id: 'nd-syringe-2ml', name: 'Syringe 2 ml', kind: D, units: pieceBox },
  { id: 'nd-syringe-5ml', name: 'Syringe 5 ml', kind: D, units: pieceBox },
  { id: 'nd-syringe-10ml', name: 'Syringe 10 ml', kind: D, units: pieceBox },
  { id: 'nd-syringe-20ml', name: 'Syringe 20 ml', kind: D, units: pieceBox },
  { id: 'nd-insulin-syringe', name: 'Insulin syringe', kind: D, units: pieceBox },
  { id: 'nd-needle', name: 'Hypodermic needle', kind: D, units: pieceBox, also: ['needles'] },
  {
    id: 'nd-iv-giving-set',
    name: 'IV giving set',
    kind: D,
    units: pieceBox,
    also: ['infusion set', 'drip set'],
  },
  { id: 'nd-blood-giving-set', name: 'Blood giving set', kind: D, units: pieceBox },
  {
    id: 'nd-exam-gloves',
    name: 'Examination gloves',
    kind: D,
    units: ['pair', 'box'],
    also: ['gloves', 'glove'],
  },
  {
    id: 'nd-surgical-gloves',
    name: 'Surgical gloves',
    kind: D,
    units: ['pair', 'box'],
    also: ['gloves', 'glove'],
  },
  { id: 'nd-gauze-swab', name: 'Gauze swab', kind: D, units: ['piece', 'pack'], also: ['gauze'] },
  { id: 'nd-gauze-roll', name: 'Gauze roll', kind: D, units: ['roll', 'box'], also: ['gauze'] },
  { id: 'nd-cotton-wool', name: 'Cotton wool', kind: D, units: ['roll', 'pack'], also: ['cotton'] },
  {
    id: 'nd-adhesive-plaster',
    name: 'Adhesive plaster',
    kind: D,
    units: ['roll', 'box'],
    also: ['plaster', 'tape', 'micropore'],
  },
  {
    id: 'nd-plasters-strip',
    name: 'Plasters (wound strips)',
    kind: D,
    units: ['piece', 'box'],
    also: ['band-aid', 'plasters'],
  },
  {
    id: 'nd-crepe-bandage',
    name: 'Crepe bandage',
    kind: D,
    units: ['roll', 'box'],
    also: ['bandage'],
  },
  {
    id: 'nd-elastic-bandage',
    name: 'Elastic bandage',
    kind: D,
    units: ['roll', 'box'],
    also: ['bandage'],
  },
  {
    id: 'nd-foley-catheter',
    name: 'Foley catheter',
    kind: D,
    units: pieceBox,
    also: ['catheter', 'urinary catheter'],
  },
  { id: 'nd-urine-bag', name: 'Urine bag', kind: D, units: pieceBox, also: ['urinary bag'] },
  {
    id: 'nd-ng-tube',
    name: 'Nasogastric tube',
    kind: D,
    units: pieceBox,
    also: ['ng tube', 'feeding tube'],
  },
  {
    id: 'nd-face-mask',
    name: 'Face mask',
    kind: D,
    units: pieceBox,
    also: ['mask', 'surgical mask'],
  },
  {
    id: 'nd-malaria-rdt',
    name: 'Malaria rapid test (RDT)',
    kind: D,
    units: ['test', 'box'],
    also: ['rdt', 'mrdt', 'test kit'],
  },
  {
    id: 'nd-pregnancy-test',
    name: 'Pregnancy test',
    kind: D,
    units: ['test', 'box'],
    also: ['hcg', 'test kit', 'test strip'],
  },
  {
    id: 'nd-hiv-test',
    name: 'HIV self-test kit',
    kind: D,
    units: ['test', 'box'],
    also: ['test kit'],
  },
  {
    id: 'nd-glucose-strips',
    name: 'Blood glucose test strips',
    kind: D,
    units: ['strip', 'box'],
    also: ['glucometer strips', 'test strips'],
  },
  {
    id: 'nd-glucometer',
    name: 'Glucometer (blood glucose meter)',
    kind: D,
    units: ['piece'],
    also: ['glucose meter'],
  },
  {
    id: 'nd-bp-monitor',
    name: 'Blood pressure monitor',
    kind: D,
    units: ['piece'],
    also: ['bp machine', 'sphygmomanometer'],
  },
  { id: 'nd-thermometer', name: 'Thermometer', kind: D, units: ['piece'] },
  { id: 'nd-pulse-oximeter', name: 'Pulse oximeter', kind: D, units: ['piece'] },
  { id: 'nd-condoms', name: 'Condoms', kind: C, units: ['piece', 'pack', 'box'], also: ['condom'] },
  {
    id: 'nd-sanitary-pads',
    name: 'Sanitary pads',
    kind: C,
    units: ['pack', 'carton'],
    also: ['sanitary pad', 'pads', 'towels'],
  },
  {
    id: 'nd-baby-diapers',
    name: 'Baby diapers',
    kind: C,
    units: ['pack', 'carton'],
    also: ['diapers', 'nappies'],
  },
  { id: 'nd-sunscreen', name: 'Sunscreen', kind: C, units: ['tube', 'carton'], also: ['sunblock'] },
  {
    id: 'nd-body-lotion',
    name: 'Body lotion',
    kind: C,
    units: ['bottle', 'carton'],
    also: ['lotion'],
  },
  {
    id: 'nd-petroleum-jelly',
    name: 'Petroleum jelly',
    kind: C,
    units: ['jar', 'carton'],
    also: ['vaseline'],
  },
  {
    id: 'nd-medicated-soap',
    name: 'Medicated soap',
    kind: C,
    units: ['bar', 'carton'],
    also: ['soap'],
  },
  { id: 'nd-toothpaste', name: 'Toothpaste', kind: C, units: ['tube', 'carton'] },
  {
    id: 'nd-hand-sanitizer',
    name: 'Hand sanitizer',
    kind: C,
    units: ['bottle', 'carton'],
    also: ['sanitiser', 'sanitizer'],
  },
  {
    id: 'nd-cotton-buds',
    name: 'Cotton buds',
    kind: C,
    units: ['pack', 'carton'],
    also: ['ear buds'],
  },
  { id: 'nd-baby-wipes', name: 'Baby wipes', kind: C, units: ['pack', 'carton'], also: ['wipes'] },
  {
    id: 'nd-multivitamin',
    name: 'Multivitamin supplement',
    kind: S,
    units: ['tablet', 'bottle'],
    also: ['multivitamins'],
  },
  { id: 'nd-vitamin-c', name: 'Vitamin C supplement', kind: S, units: ['tablet', 'bottle'] },
  {
    id: 'nd-omega-3',
    name: 'Omega-3 supplement',
    kind: S,
    units: ['capsule', 'bottle'],
    also: ['fish oil'],
  },
  {
    id: 'nd-protein-powder',
    name: 'Nutrition / protein powder',
    kind: S,
    units: ['tin'],
    also: ['milk powder'],
  },
  { id: 'nd-herbal-tea', name: 'Herbal tea', kind: S, units: ['sachet', 'box'] },
  { id: 'nd-hot-water-bottle', name: 'Hot water bottle', kind: O, units: ['piece'] },
  { id: 'nd-sharps-box', name: 'Sharps box', kind: O, units: ['piece'], also: ['safety box'] },
  { id: 'nd-measuring-cup', name: 'Medicine measuring cup', kind: O, units: ['piece', 'pack'] },
];

/** Lower-case words of a text; plain letters and digits only. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}

function singular(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** The words that say an invoice line is a consumable or personal-care item, not a medicine (singular). */
const HEAD_WORDS: ReadonlySet<string> = new Set([
  'cannula',
  'branula',
  'syringe',
  'needle',
  'glove',
  'gauze',
  'cotton',
  'plaster',
  'bandage',
  'catheter',
  'condom',
  'sunscreen',
  'sunblock',
  'thermometer',
  'rdt',
  'mrdt',
  'oximeter',
  'diaper',
  'nappy',
  'wipe',
  'toothpaste',
  'sanitizer',
  'sanitiser',
  'glucometer',
  'sphygmomanometer',
  'vaseline',
  'pad',
  'mask',
]);

/** True when the text names something that is not a medicine (a cannula, gloves, a pad ...). */
export function looksLikeConsumable(description: string): boolean {
  const ws = words(description).map(singular);
  if (ws.some((w) => HEAD_WORDS.has(w))) return true;
  const joined = ws.join(' ');
  return /\b(giving set|infusion set|drip set|test kit|test strip|rapid test)\b/.test(joined);
}

export interface NonDrugHit {
  item: NonDrugItem;
  /** 0 to 1. */
  score: number;
}

function itemWords(it: NonDrugItem): string[] {
  return [...words(it.name), ...(it.also ?? []).flatMap(words)].map(singular);
}

/**
 * Items that match what was typed, best first. Every typed word must start an item word (so
 * "syr 5" finds "Syringe 5 ml", and "syrup" finds nothing). Numbers must match exactly.
 */
export function searchNonDrug(
  query: string,
  limit = 8,
  options: { partial?: boolean } = {},
): NonDrugHit[] {
  const q = words(query).map(singular);
  if (q.length === 0 || q.join('').length < 2) return [];
  const hits: NonDrugHit[] = [];
  for (const item of NON_DRUG_ITEMS) {
    const iw = itemWords(item);
    let total = 0;
    let matchedWords = 0;
    let ok = true;
    for (const t of q) {
      let best = 0;
      for (const w of iw) {
        if (/^\d/.test(t)) {
          // "22" and "22g" are the same size.
          if (w.replace(/[a-z]+$/, '') === t.replace(/[a-z]+$/, '') && /^\d/.test(w))
            best = Math.max(best, 1);
        } else if (w === t) best = Math.max(best, 1);
        else if (t.length >= 2 && w.startsWith(t)) best = Math.max(best, 0.7);
      }
      if (best === 0) {
        // Typing needs every word to match; reading an invoice line may have extra words ("medium").
        if (!options.partial) {
          ok = false;
          break;
        }
        continue;
      }
      total += best;
      matchedWords += 1;
    }
    if (!ok || matchedWords === 0) continue;
    if (options.partial && total / q.length < 0.4) continue;
    hits.push({ item, score: Math.round((total / q.length) * 100) / 100 });
  }
  return hits
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, limit);
}

import { isPomRegClass } from '@dawa/rules';
import { genericMatchKey } from '../nda-dictionary.js';
import type { GuidedFormGroup, GuidedGenericPick, GuidedRule } from './rules.js';

/**
 * Turns a rule's generics into products the pharmacy can sell now (PLAN §3.2).
 *
 * A suggestion is a product that has the generic, has sellable stock today and, for a medicine, an
 * NDA registration number (from the National Drug Register the app already carries). Generics are
 * compared in the register's normal form (`genericMatchKey`: salts and release codes dropped,
 * combination parts sorted) so "Ferrous Sulphate" and "Ferrous sulfate 200mg" meet.
 */

export interface GuideProduct {
  id: string;
  brandName: string;
  genericName: string;
  strengthValue: string;
  strengthUnit: string;
  dosageForm: string;
  /** `medicine` unless marked a device, cosmetic, supplement or other. */
  kind?: string;
  regClass: string;
  /** Sellable base units today (not expired, not quarantined). */
  totalSellableBase: number;
}

export type SuggestionKind = 'recommend' | 'add_on';

export interface GuideSuggestion {
  ruleId: string;
  kind: SuggestionKind;
  generic: string;
  note: string | null;
  productId: string;
  label: string;
  regClass: string;
  /** Class A, Class B or Controlled: adding it needs a pharmacist. */
  rxOnly: boolean;
  sellableBase: number;
}

/** Components of a generic key ("a+b") as word sets. */
function componentWordSets(key: string): string[][] {
  return key
    .split('+')
    .filter(Boolean)
    .map((c) => c.split(' ').filter(Boolean));
}

/**
 * Does a product's generic match a rule's pick? Same number of components, and each pick component's
 * words are all in one of the product's components ("ascorbic acid" meets "ascorbic acid vitamin c").
 */
export function genericMatches(pickKey: string, productKey: string): boolean {
  if (!pickKey || !productKey) return false;
  if (pickKey === productKey) return true;
  const pick = componentWordSets(pickKey);
  const prod = componentWordSets(productKey);
  if (pick.length !== prod.length) return false;
  const used = new Set<number>();
  for (const words of pick) {
    const at = prod.findIndex((p, i) => !used.has(i) && words.every((w) => p.includes(w)));
    if (at < 0) return false;
    used.add(at);
  }
  return true;
}

const FORM_WORDS: ReadonlyArray<readonly [GuidedFormGroup, RegExp]> = [
  ['eye', /\b(eye|ophthalmic|ophth)/],
  ['ear', /\b(ear|otic|aural)/],
  ['nasal', /\b(nasal|nose)/],
  ['inhaled', /\b(inhal|nebul|rotacap|puffer|aerosol)/],
  ['injection', /\b(inject|infusion|ampoule|ampule|vial|i\.?v\b|i\.?m\b|parenteral)/],
  ['rectal_vaginal', /\b(suppos|rectal|enema|pessar|vaginal)/],
  ['topical', /\b(cream|ointment|gel|lotion|topical|paint|dusting|shampoo|patch|spray)/],
];

/** How a product is taken, from its dosage form text. Anything not named above is oral. */
export function guideFormGroup(dosageForm: string): GuidedFormGroup {
  const f = dosageForm.toLowerCase();
  for (const [group, re] of FORM_WORDS) if (re.test(f)) return group;
  return 'oral';
}

function isMedicine(p: GuideProduct): boolean {
  return (p.kind ?? 'medicine') === 'medicine';
}

export function guideProductLabel(p: GuideProduct): string {
  const strength = p.strengthValue ? ` ${p.strengthValue}${p.strengthUnit}` : '';
  const form = p.dosageForm ? ` ${p.dosageForm}` : '';
  return `${p.brandName}${strength}${form}`.trim();
}

/**
 * Products grouped by generic key, built once per catalogue snapshot so a rule is matched without a
 * pass over the whole shelf.
 */
export interface GuideProductIndex {
  byKey: Map<string, GuideProduct[]>;
}

export function indexGuideProducts(products: Iterable<GuideProduct>): GuideProductIndex {
  const byKey = new Map<string, GuideProduct[]>();
  for (const p of products) {
    if (!p.genericName) continue;
    const key = genericMatchKey(p.genericName);
    if (!key) continue;
    const list = byKey.get(key);
    if (list) list.push(p);
    else byKey.set(key, [p]);
  }
  return { byKey };
}

export interface SuggestOptions {
  /** Product ids that carry an NDA registration number. */
  ndaRegistered: ReadonlySet<string>;
  /** Most products per generic pick. */
  perPick?: number;
}

function pickProducts(
  pick: GuidedGenericPick,
  index: GuideProductIndex,
  opts: SuggestOptions,
): GuideProduct[] {
  const pickKey = genericMatchKey(pick.generic);
  const forms: readonly GuidedFormGroup[] = pick.forms ?? ['oral'];
  const out: GuideProduct[] = [];
  for (const [key, list] of index.byKey) {
    if (!genericMatches(pickKey, key)) continue;
    for (const p of list) {
      if (p.totalSellableBase <= 0) continue;
      if (!forms.includes(guideFormGroup(p.dosageForm))) continue;
      if (isMedicine(p) && !opts.ndaRegistered.has(p.id)) continue;
      out.push(p);
    }
  }
  // Most stock first, then by name: never by margin at the counter (PLAN §9).
  out.sort(
    (a, b) => b.totalSellableBase - a.totalSellableBase || a.brandName.localeCompare(b.brandName),
  );
  return out.slice(0, opts.perPick ?? 3);
}

export function suggestionsForRule(
  rule: GuidedRule,
  index: GuideProductIndex,
  opts: SuggestOptions,
): GuideSuggestion[] {
  const out: GuideSuggestion[] = [];
  const seen = new Set<string>();
  const add = (kind: SuggestionKind, picks: readonly GuidedGenericPick[]) => {
    for (const pick of picks) {
      for (const p of pickProducts(pick, index, opts)) {
        const k = `${kind}:${p.id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({
          ruleId: rule.id,
          kind,
          generic: pick.generic,
          note: pick.note,
          productId: p.id,
          label: guideProductLabel(p),
          regClass: p.regClass,
          rxOnly: isPomRegClass(p.regClass, 'classes_a_b'),
          sellableBase: p.totalSellableBase,
        });
      }
    }
  };
  add('recommend', rule.recommend);
  add('add_on', rule.addOns);
  return out;
}

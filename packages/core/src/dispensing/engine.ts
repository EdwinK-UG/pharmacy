import { guideFormGroup } from '../guided-sale/match.js';
import { genericMatchKey } from '../nda-dictionary.js';
import type { ProductUnitLevel } from '../units.js';
import { isApproved } from './content.js';
import { PackSchema } from './schema.js';
import type { Citation, Condition, Monograph, Population, Regimen, RulePack } from './schema.js';

declare const approvedBrand: unique symbol;
export type ApprovedRegimen = Readonly<Regimen> & { readonly [approvedBrand]: true };

export interface Patient {
  ageMonths?: number;
  ageGroup?: 'adult' | 'child' | 'elderly';
  sex?: 'female' | 'male';
  weightKg?: number;
  pregnant?: boolean;
  trimester?: 1 | 2 | 3;
  breastfeeding?: boolean;
  clinicalFacts?: readonly string[];
}
export type PatientFact = keyof Patient;
export type DispensingUnit = Pick<ProductUnitLevel, 'level' | 'name' | 'baseQty' | 'splittable'>;

export interface LoadedPack {
  readonly reason?: string;
  readonly metadata?: Pick<RulePack, 'packId' | 'packVersion' | 'source' | 'label'>;
  readonly conditions: readonly Condition[];
  readonly monographs: readonly Omit<Monograph, 'regimens'>[];
  readonly regimens: readonly ApprovedRegimen[];
}

const regimenOwners = new WeakMap<ApprovedRegimen, Omit<Monograph, 'regimens'>>();
const loadedPacks = new WeakSet<LoadedPack>();

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function empty(reason: string): LoadedPack {
  return freeze({ reason, conditions: [], monographs: [], regimens: [] });
}

export function loadPack(json: unknown): LoadedPack {
  try {
    const parsed = PackSchema.safeParse(typeof json === 'string' ? JSON.parse(json) : json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return empty(
        `Invalid pack at ${issue?.path.join('.') || 'root'}: ${issue?.message ?? 'bad data'}`,
      );
    }
    const conditionIds = new Set(parsed.data.conditions.filter(isApproved).map(({ id }) => id));
    const conditions = parsed.data.conditions
      .filter((condition) => conditionIds.has(condition.id))
      .map((condition) => ({ ...condition, links: [] as Condition['links'] }));
    const conditionsById = new Map(conditions.map((condition) => [condition.id, condition]));
    const monographs: Omit<Monograph, 'regimens'>[] = [];
    const regimens: ApprovedRegimen[] = [];
    for (const { regimens: rows, ...monograph } of parsed.data.monographs.filter(isApproved)) {
      monographs.push(monograph);
      for (const row of rows) {
        const condition = conditionsById.get(row.indication);
        if (!condition || !isApproved(row)) continue;
        const approved = row as ApprovedRegimen;
        regimenOwners.set(approved, monograph);
        condition.links.push({ monographId: monograph.id, regimenId: row.id });
        regimens.push(approved);
      }
    }
    const { packId, packVersion, source, label } = parsed.data;
    const loaded = freeze({
      metadata: { packId, packVersion, source, label },
      conditions,
      monographs,
      regimens,
    });
    loadedPacks.add(loaded);
    return loaded;
  } catch {
    return empty('The rule pack could not be read');
  }
}

type Band = NonNullable<Population['weightKg']>['value'];

function inBand(value: number, { min, max, minExclusive, maxExclusive }: Band): boolean {
  return (
    (min === undefined || (minExclusive ? value > min : value >= min)) &&
    (max === undefined || (maxExclusive ? value < max : value <= max))
  );
}

export function usableWeight(weight: number | undefined): weight is number {
  return weight !== undefined && Number.isFinite(weight) && weight > 0;
}

export function populationMatch(
  population: Population,
  patient: Patient,
): { matches: boolean; needs: PatientFact[] } {
  const needs: PatientFact[] = [];
  const fail = { matches: false, needs: [] };
  if (population.ageMonths) {
    const age = patient.ageMonths;
    if (age === undefined || !Number.isFinite(age) || age < 0) needs.push('ageMonths');
    else if (!inBand(age, population.ageMonths.value)) return fail;
  }
  if (population.weightKg) {
    if (!usableWeight(patient.weightKg)) needs.push('weightKg');
    else if (!inBand(patient.weightKg, population.weightKg.value)) return fail;
  }
  if (population.ageGroup) {
    if (!patient.ageGroup) needs.push('ageGroup');
    else if (population.ageGroup.value !== patient.ageGroup) return fail;
  }
  if (population.sex) {
    if (!patient.sex) needs.push('sex');
    else if (population.sex.value !== patient.sex) return fail;
  }
  if (population.pregnancy) {
    const requirement = population.pregnancy.value;
    if (typeof patient.pregnant !== 'boolean') needs.push('pregnant');
    else if (patient.pregnant !== (requirement !== 'not_pregnant')) return fail;
    else if (requirement.startsWith('trimester')) {
      if (!patient.trimester) needs.push('trimester');
      else if (requirement !== `trimester${String(patient.trimester)}`) return fail;
    }
  }
  if (population.breastfeeding) {
    if (typeof patient.breastfeeding !== 'boolean') needs.push('breastfeeding');
    else if (patient.breastfeeding !== population.breastfeeding.value) return fail;
  }
  return { matches: true, needs };
}

export function regimenNeedsWeight(regimen: Regimen): boolean {
  return [regimen.dose, regimen.perDoseMax, regimen.perDayMax].some(
    (amount) => 'value' in amount && amount.value.unit.endsWith('/kg'),
  );
}

export function regimensFor(
  pack: LoadedPack,
  { conditionId, generic, patient }: { conditionId?: string; generic: string; patient: Patient },
): { regimens: ApprovedRegimen[]; needs: PatientFact[] } {
  const regimens: ApprovedRegimen[] = [];
  const needs = new Set<PatientFact>();
  if (loadedPacks.has(pack)) {
    const key = genericMatchKey(generic);
    for (const regimen of pack.regimens) {
      const owner = regimenOwners.get(regimen);
      if (!owner || genericMatchKey(owner.generic) !== key) continue;
      if (conditionId && conditionId !== regimen.indication) continue;
      const match = populationMatch(regimen.population, patient);
      if (!match.matches) continue;
      if (regimenNeedsWeight(regimen) && !usableWeight(patient.weightKg)) {
        match.needs.push('weightKg');
      }
      if (match.needs.length) match.needs.forEach((fact) => needs.add(fact));
      else regimens.push(regimen);
    }
  }
  return { regimens, needs: [...needs] };
}

export function approvedProductForm(
  regimen: ApprovedRegimen,
  generic: string,
  dosageForm: string,
): boolean {
  const owner = regimenOwners.get(regimen);
  return Boolean(
    owner &&
    genericMatchKey(owner.generic) === genericMatchKey(generic) &&
    dosageForm.trim() &&
    owner.forms.some(({ value }) => value === guideFormGroup(dosageForm)),
  );
}

export interface CartItem {
  generic: string;
  conditionId?: string;
}

export type CartHit =
  | {
      kind: 'guideline';
      item: number;
      level: 'stop' | 'warn' | 'info';
      text: string;
      cite: Citation;
    }
  | { kind: 'duplicate_ingredient'; items: number[]; level: 'warn'; text: string; cite: null };

export function checkCart(
  pack: LoadedPack,
  { items, patient }: { items: readonly CartItem[]; patient: Patient },
): { hits: CartHit[]; needs: PatientFact[] } {
  const hits: CartHit[] = [];
  const needs = new Set<PatientFact>();
  if (!loadedPacks.has(pack)) return { hits, needs: [] };

  const monographs = new Map(pack.monographs.map((m) => [genericMatchKey(m.generic), m]));
  const byIngredient = new Map<string, { name: string; items: number[] }>();
  for (const [item, { generic, conditionId }] of items.entries()) {
    const monograph = monographs.get(genericMatchKey(generic));
    for (const { value, cite } of [
      ...(monograph?.contraindications ?? []),
      ...(monograph?.cautions ?? []),
    ]) {
      const { when, level, text } = value;
      if (when.kind === 'condition' && when.conditionId !== conditionId) continue;
      if (when.kind === 'fact') {
        if (!patient.clinicalFacts) needs.add('clinicalFacts');
        if (!patient.clinicalFacts?.includes(when.factId)) continue;
      }
      if (when.kind === 'population') {
        const match = populationMatch(when.population, patient);
        if (!match.matches) continue;
        if (match.needs.length) {
          match.needs.forEach((fact) => needs.add(fact));
          continue;
        }
      }
      hits.push({ kind: 'guideline', item, level, text, cite });
    }
    for (const name of generic.split('+')) {
      const key = genericMatchKey(name);
      if (!key) continue;
      const entry = byIngredient.get(key) ?? { name: name.trim(), items: [] };
      if (entry.items.at(-1) !== item) entry.items.push(item);
      byIngredient.set(key, entry);
    }
  }
  for (const { name, items: lines } of byIngredient.values()) {
    if (lines.length < 2) continue;
    hits.push({
      kind: 'duplicate_ingredient',
      items: lines,
      level: 'warn',
      text: `${name} appears on more than one cart line.`,
      cite: null,
    });
  }
  return { hits, needs: [...needs] };
}

import { parseDosageShorthand } from '../dosage-shorthand.js';
import { guideFormGroup } from '../guided-sale/match.js';
import { genericMatchKey } from '../nda-dictionary.js';
import { pluralUnitWord } from '../unit-words.js';
import { baseQty, decomposeBaseUnits, defaultSaleUnit } from '../units.js';
import {
  approvedProductForm,
  populationMatch,
  regimenNeedsWeight,
  usableWeight,
} from './engine.js';
import type { ApprovedRegimen, DispensingUnit, Patient } from './engine.js';
import { StrengthSchema } from './schema.js';
import type { ClinicalForm, Regimen, Strength } from './schema.js';

export interface DispensingProduct {
  generic: string;
  dosageForm: string;
  form: ClinicalForm;
  strength?: Strength;
  units: readonly DispensingUnit[];
  bottleMl?: number;
  defaultUnit?: 'strip' | 'pack' | 'single';
  /** When the pharmacy only sells this product in its default unit. */
  wholeDefaultUnitsOnly?: boolean;
}

type Fraction = { numerator: bigint; denominator: bigint };

function decimal(value: number): Fraction {
  const [digits = '', exponent = '0'] = String(value).split('e');
  const [whole = '', fractional = ''] = digits.split('.');
  const power = Number(exponent) - fractional.length;
  const coefficient = BigInt(whole + fractional);
  return power >= 0
    ? { numerator: coefficient * 10n ** BigInt(power), denominator: 1n }
    : { numerator: coefficient, denominator: 10n ** BigInt(-power) };
}

function multiply(a: Fraction, b: Fraction): Fraction {
  return { numerator: a.numerator * b.numerator, denominator: a.denominator * b.denominator };
}

function divide(a: Fraction, b: Fraction): Fraction {
  return { numerator: a.numerator * b.denominator, denominator: a.denominator * b.numerator };
}

function exceeds(a: Fraction, b: Fraction): boolean {
  return a.numerator * b.denominator > b.numerator * a.denominator;
}

function whole(value: Fraction): boolean {
  return value.numerator % value.denominator === 0n;
}

function ceil(value: Fraction): number {
  return Number((value.numerator + value.denominator - 1n) / value.denominator);
}

function display(value: Fraction): number {
  return Number(value.numerator) / Number(value.denominator);
}

type Dose = Extract<Regimen['dose'], { value: unknown }>['value'];
type Amount = { amount: Fraction; unit: 'mg' | 'ml' | 'tablet' | 'capsule' | 'sachet' | 'drop' };

function resolveDose({ amount, unit }: Dose, weight: number | undefined): Amount | undefined {
  if (unit === 'mg/kg' || unit === 'ml/kg') {
    if (!usableWeight(weight)) return undefined;
    return {
      amount: multiply(decimal(amount), decimal(weight)),
      unit: unit === 'mg/kg' ? 'mg' : 'ml',
    };
  }
  return { amount: decimal(amount), unit };
}

function productUnits(
  dose: Amount,
  unit: Amount['unit'],
  strength: Strength | undefined,
  generic: string,
): Fraction | undefined {
  if (dose.unit === unit) return dose.amount;
  if (dose.unit !== 'mg' || !strength || strength.amounts.length !== 1) return undefined;
  const [component] = strength.amounts;
  if (!component || genericMatchKey(generic) !== genericMatchKey(component.ingredient))
    return undefined;
  if ((unit === 'ml') !== (strength.perMl !== undefined)) return undefined;
  const massPerUnit = divide(decimal(component.mg), decimal(strength.perMl ?? 1));
  return divide(dose.amount, massPerUnit);
}

function matchesStrength(actual: Strength | undefined, expected: Strength): boolean {
  return Boolean(
    actual &&
    actual.perMl === expected.perMl &&
    actual.amounts.length === expected.amounts.length &&
    expected.amounts.every((part) =>
      actual.amounts.some(
        (candidate) =>
          candidate.mg === part.mg &&
          genericMatchKey(candidate.ingredient) === genericMatchKey(part.ingredient),
      ),
    ),
  );
}

type Unavailable = { kind: 'unknown'; missing: string[] };
type Refused = { kind: 'refused'; reason: string };
type Failure = Unavailable | Refused;

function unknown(...missing: string[]): Unavailable {
  return { kind: 'unknown', missing };
}

function refused(reason: string): Refused {
  return { kind: 'refused', reason };
}

interface Administration {
  kind: 'ok';
  dose: Fraction;
  unit: Amount['unit'];
  dosesPerDay: number;
  days: number;
  interval?: number;
  singleDose: boolean;
  checks: string;
  conversion: string;
}

export interface DispensingInput {
  regimen: ApprovedRegimen;
  product: DispensingProduct;
  patient: Patient;
  /** Caller confirms the regimen's cited indication subtype or treatment stage. */
  confirmedContext?: boolean;
}

const formNames: Record<ClinicalForm, RegExp> = {
  tablet: /\btablets?\b/i,
  capsule: /\bcapsules?\b/i,
  liquid: /\b(?:solution|suspension|syrup|liquid|elixir)\b/i,
  sachet: /\bsachets?\b/i,
  drops: /\bdrops?\b/i,
};

function administration({
  regimen,
  product,
  patient,
  confirmedContext,
}: DispensingInput): Administration | Failure {
  if (!approvedProductForm(regimen, product.generic, product.dosageForm)) {
    return refused('Use an approved regimen for this generic and route.');
  }
  if (guideFormGroup(product.dosageForm) !== 'oral') return unknown('supported oral route');
  if (!formNames[product.form].test(product.dosageForm)) return unknown('verified product form');
  const population = populationMatch(regimen.population, patient);
  if (!population.matches) return refused('Patient facts fall outside the reviewed population.');
  if (regimenNeedsWeight(regimen) && !usableWeight(patient.weightKg))
    population.needs.push('weightKg');
  if (population.needs.length) return unknown(...new Set(population.needs));
  if (regimen.context && !confirmedContext) return unknown('confirmed treatment context');
  if (regimen.schedule) return unknown('regular reviewed schedule');
  const duration = regimen.durationDays;
  const singleDose = 'singleDose' in duration;
  const days = singleDose
    ? 1
    : 'value' in duration && typeof duration.value === 'number'
      ? duration.value
      : null;
  const interval = 'value' in regimen.intervalHours ? regimen.intervalHours.value : undefined;
  const frequency = 'value' in regimen.timesPerDay ? regimen.timesPerDay.value : undefined;
  const inferredFrequency =
    interval && Number.isSafeInteger(24 / interval) ? 24 / interval : undefined;
  if (frequency && interval && frequency !== inferredFrequency) {
    return refused('The reviewed interval and daily frequency disagree.');
  }
  if (singleDose && ((frequency && frequency !== 1) || interval)) {
    return refused('A single dose cannot have a repeating schedule.');
  }
  const dosesPerDay = singleDose ? 1 : (frequency ?? inferredFrequency);
  const missing = [
    ...('unknown' in regimen.dose || regimen.dose.value.upperAmount !== undefined
      ? ['exact dose']
      : []),
    ...('unknown' in regimen.perDoseMax ? ['per-dose maximum'] : []),
    ...('unknown' in regimen.perDayMax ? ['daily maximum'] : []),
    ...(!dosesPerDay ? ['daily frequency'] : []),
    ...(!days ? ['exact course duration'] : []),
    ...('unknown' in regimen.formRequired ? ['form'] : []),
  ];
  if (
    !dosesPerDay ||
    !days ||
    !('value' in regimen.dose) ||
    !('value' in regimen.perDoseMax) ||
    !('value' in regimen.perDayMax) ||
    !('value' in regimen.formRequired) ||
    missing.length
  )
    return { kind: 'unknown', missing };
  if (regimen.formRequired.value !== product.form)
    return refused('Product form does not match the regimen.');

  const expectedStrength = regimen.requiredStrength;
  const strength = StrengthSchema.safeParse(product.strength);
  if (expectedStrength && 'unknown' in expectedStrength) return unknown('required strength');
  if (expectedStrength && !matchesStrength(strength.data, expectedStrength.value)) {
    return refused('Product strength does not match the reviewed formulation.');
  }
  const unit = product.form === 'liquid' ? 'ml' : product.form === 'drops' ? 'drop' : product.form;
  const dose = resolveDose(regimen.dose.value, patient.weightKg);
  const maxSingle = resolveDose(regimen.perDoseMax.value, patient.weightKg);
  const maxDaily = resolveDose(regimen.perDayMax.value, patient.weightKg);
  if (!dose || !maxSingle || !maxDaily) return unknown('weightKg');
  if (dose.unit === unit && !expectedStrength)
    return unknown('reviewed strength for this unit-based dose');
  if (unit === 'drop') return unknown('reviewed drop packaging and conversion');
  const amount = productUnits(dose, unit, strength.data, product.generic);
  if (!amount) return unknown('compatible product strength or unit');

  const maxSingleUnits = productUnits(maxSingle, unit, strength.data, product.generic);
  const maxDailyUnits = productUnits(maxDaily, unit, strength.data, product.generic);
  if (!maxSingleUnits || !maxDailyUnits) return unknown('compatible maximum dose units');
  if (exceeds(amount, maxSingleUnits))
    return refused('Dose exceeds the reviewed per-dose maximum.');
  if (exceeds(multiply(amount, decimal(dosesPerDay)), maxDailyUnits)) {
    return refused('Dose exceeds the reviewed daily maximum.');
  }

  if (!whole(amount)) {
    if ('unknown' in regimen.rounding) return unknown('dose measurement or splitting permission');
    const permission = regimen.rounding.value;
    const allowed =
      (unit === 'tablet' && permission === 'half_tablet_ok') ||
      (unit === 'ml' && permission === 'ml_0_5');
    if (!allowed || !whole(multiply(amount, decimal(2)))) {
      return refused(
        'The exact dose cannot be given with the reviewed measurement or splitting rule.',
      );
    }
  }
  if (!Number.isFinite(display(amount)) || display(amount) <= 0)
    return refused('Dose cannot be represented.');
  const doseText = `${String(display(dose.amount))} ${dose.unit}`;
  const prescribed = regimen.dose.value;
  const weightWorking = prescribed.unit.endsWith('/kg')
    ? `${String(prescribed.amount)} ${prescribed.unit} × ${String(patient.weightKg)} kg = `
    : '';
  const productStrength = strength.data?.amounts[0]?.mg;
  const concentration =
    dose.unit === 'mg' && productStrength
      ? ` at ${String(productStrength)} mg per ${strength.data?.perMl ? `${String(strength.data.perMl)} ml` : unit}`
      : '';
  const conversion = `${weightWorking}${doseText} per dose = ${String(display(amount))} ${unit} per dose${concentration}`;
  const checks =
    `Within ${String(display(maxSingle.amount))} ${maxSingle.unit} per dose and ` +
    `${String(display(maxDaily.amount))} ${maxDaily.unit} per day`;
  return {
    kind: 'ok',
    dose: amount,
    unit,
    dosesPerDay,
    days,
    interval,
    singleDose,
    checks,
    conversion,
  };
}

type Units = ReturnType<typeof decomposeBaseUnits>;
export type QuantityResult =
  | Failure
  | {
      kind: 'ok';
      neededBaseUnits: number;
      totalBaseUnits: number;
      units: Units;
      working: string;
    };

function stockQuantity(
  product: DispensingProduct,
  course: Fraction,
  unit: Amount['unit'],
): { needed: number; total: number; units: Units } | Failure {
  if (product.units.some(({ baseQty: factor }) => !Number.isSafeInteger(factor) || factor <= 0)) {
    return refused('Product units must have positive whole sizes.');
  }
  const selected = defaultSaleUnit(product.units, product.defaultUnit ?? 'strip');
  if (!selected) return unknown('product units');
  if (unit === 'ml') {
    const volume = product.bottleMl;
    const bottle = product.units.find(({ level }) => level === 'bottle');
    if (!volume || !Number.isSafeInteger(volume) || volume <= 0 || !bottle) {
      return unknown('bottle size and stock unit');
    }
    if (bottle.baseQty !== 1 && bottle.baseQty !== volume) {
      return refused('Bottle stock units do not match the bottle volume.');
    }
    if (!canSell(bottle, product.units)) return unknown('saleable bottle unit');
    const qty = ceil(divide(course, decimal(volume)));
    const total = qty * bottle.baseQty;
    if (!Number.isSafeInteger(total)) return refused('Course quantity exceeds whole stock units.');
    return {
      needed: bottle.baseQty === 1 ? qty : ceil(course),
      total,
      units: [{ level: bottle.level, name: bottle.name, qty }],
    };
  }

  const needed = ceil(course);
  if (!Number.isSafeInteger(needed)) return refused('Course quantity exceeds whole stock units.');
  const choices = product.units.filter(
    (candidate) => candidate.baseQty <= selected.baseQty && canSell(candidate, product.units),
  );
  const canSellSingles = choices.some(({ baseQty: factor }) => factor === 1);
  if (!product.wholeDefaultUnitsOnly && canSellSingles) {
    return { needed, total: needed, units: decomposeBaseUnits(baseQty(needed), choices) };
  }
  const qty = Math.ceil(needed / selected.baseQty);
  const total = qty * selected.baseQty;
  if (!Number.isSafeInteger(total)) return refused('Course quantity exceeds whole stock units.');
  return { needed, total, units: [{ level: selected.level, name: selected.name, qty }] };
}

function canSell(candidate: DispensingUnit, units: readonly DispensingUnit[]): boolean {
  return units.every(
    (larger) =>
      larger.splittable ||
      larger.baseQty <= candidate.baseQty ||
      larger.baseQty % candidate.baseQty !== 0,
  );
}

export function quantityFor(input: DispensingInput): QuantityResult {
  const admin = administration(input);
  if (admin.kind !== 'ok') return admin;
  const administrations = BigInt(admin.days) * BigInt(admin.dosesPerDay);
  const course = multiply(admin.dose, { numerator: administrations, denominator: 1n });
  const stock = stockQuantity(input.product, course, admin.unit);
  if ('kind' in stock) return stock;
  const units = stock.units.map(({ qty, name }) => `${String(qty)} ${pluralUnitWord(name, qty)}`);
  return {
    kind: 'ok',
    neededBaseUnits: stock.needed,
    totalBaseUnits: stock.total,
    units: stock.units,
    working: [
      admin.conversion,
      `${String(admin.dosesPerDay)} doses per day × ${String(admin.days)} days = ${String(display(course))} ${admin.unit}`,
      admin.checks,
      `Dispense ${units.join(' + ')}`,
    ].join('. '),
  };
}

export function labelText(input: DispensingInput): string | null {
  const admin = administration(input);
  if (admin.kind !== 'ok') return null;
  const dose = display(admin.dose);
  const unit = pluralUnitWord(admin.unit, dose);
  const doseText =
    dose === 0.5 && admin.unit === 'tablet' ? 'half a tablet' : `${String(dose)} ${unit}`;
  if (admin.singleDose) return `Take ${doseText} once`;
  const duration = pluralUnitWord('day', admin.days);
  if (admin.interval) {
    const interval = pluralUnitWord('hour', admin.interval);
    return `Take ${doseText} every ${String(admin.interval)} ${interval} for ${String(admin.days)} ${duration}`;
  }
  return (
    parseDosageShorthand(
      `${String(dose)}x${String(admin.dosesPerDay)}x${String(admin.days)}`,
      admin.unit,
    )?.instructions ??
    `Take ${doseText} ${String(admin.dosesPerDay)} times a day for ${String(admin.days)} ${duration}`
  );
}

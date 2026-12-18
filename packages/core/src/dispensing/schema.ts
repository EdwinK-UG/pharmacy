import { z } from 'zod';
import { GUIDED_RULE_ID_RE, GuidedFormGroupSchema, TEST_ONLY_LABEL } from '../guided-sale/rules.js';
import { genericMatchKey } from '../nda-dictionary.js';

const id = z.string().regex(GUIDED_RULE_ID_RE);
const text = z.string().trim().min(1);
const decimal = z.number().finite().positive();
const count = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const CitationSchema = z.strictObject({
  section: text,
  page: count,
  pdfPage: count,
  quote: text.refine((quote) => quote.split(/\s+/u).length <= 25, 'Use at most 25 words'),
});

export function cited<T extends z.ZodType>(value: T) {
  return z.strictObject({ value, cite: CitationSchema });
}

export const UnknownSchema = z.strictObject({
  unknown: z.literal(true),
  why: text,
  cite: CitationSchema.optional(),
});

function stated<T extends z.ZodType>(value: T) {
  return z.union([cited(value), UnknownSchema]);
}

export const StatusSchema = z
  .strictObject({
    state: z.enum(['draft', 'approved', 'rejected', 'retired']),
    approvedBy: text.optional(),
    approvedAt: z.iso.date().optional(),
    contentHash: digest,
    note: text.optional(),
  })
  .refine(
    (status) => status.state !== 'approved' || Boolean(status.approvedBy && status.approvedAt),
    'Approval requires a pharmacist name and date',
  );

const band = z
  .strictObject({
    min: z.number().nonnegative().optional(),
    max: z.number().nonnegative().optional(),
    minExclusive: z.literal(true).optional(),
    maxExclusive: z.literal(true).optional(),
  })
  .refine(
    ({ min, max, minExclusive, maxExclusive }) =>
      (min !== undefined || max !== undefined) &&
      (!minExclusive || min !== undefined) &&
      (!maxExclusive || max !== undefined) &&
      (min === undefined ||
        max === undefined ||
        min < max ||
        (min === max && !minExclusive && !maxExclusive)),
    'The band must describe at least one possible value',
  );

export const PopulationSchema = z.strictObject({
  ageMonths: cited(band).optional(),
  weightKg: cited(band).optional(),
  ageGroup: cited(z.enum(['adult', 'child', 'elderly'])).optional(),
  sex: cited(z.enum(['female', 'male'])).optional(),
  pregnancy: cited(
    z.enum(['any', 'not_pregnant', 'trimester1', 'trimester2', 'trimester3']),
  ).optional(),
  breastfeeding: cited(z.boolean()).optional(),
});

const dose = z.strictObject({
  amount: decimal,
  upperAmount: decimal.optional(),
  unit: z.enum(['mg', 'mg/kg', 'ml', 'ml/kg', 'tablet', 'capsule', 'sachet', 'drop']),
});
const doseRange = dose.refine(
  ({ amount, upperAmount }) => upperAmount === undefined || upperAmount > amount,
  'Dose range must increase',
);
const maxDose = dose.omit({ upperAmount: true });
const days = z.strictObject({ min: count, max: count }).refine(({ min, max }) => min <= max);

export const StrengthSchema = z.strictObject({
  amounts: z
    .array(z.strictObject({ ingredient: text, mg: decimal }))
    .min(1)
    .refine(
      (parts) =>
        new Set(parts.map((part) => genericMatchKey(part.ingredient))).size === parts.length,
      'Strength must specify each ingredient once',
    ),
  perMl: decimal.optional(),
});

const clinicalForm = z.enum(['tablet', 'capsule', 'liquid', 'sachet', 'drops']);
const checkWhen = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('always') }),
  z.strictObject({ kind: z.literal('population'), population: PopulationSchema }),
  z.strictObject({ kind: z.literal('condition'), conditionId: id }),
  z.strictObject({ kind: z.literal('fact'), factId: id }),
]);

const check = cited(
  z.strictObject({
    when: checkWhen,
    level: z.enum(['stop', 'warn', 'info']),
    text,
  }),
);

export const RegimenSchema = z.strictObject({
  id,
  indication: id,
  population: PopulationSchema,
  context: cited(text).optional(),
  dose: stated(doseRange),
  perDoseMax: stated(maxDose),
  perDayMax: stated(maxDose),
  timesPerDay: stated(count),
  intervalHours: stated(decimal),
  durationDays: z.union([
    stated(z.union([count, days])),
    z.strictObject({ untilWhat: cited(text) }),
    z.strictObject({ singleDose: cited(z.literal(true)) }),
  ]),
  schedule: cited(text).optional(),
  rounding: stated(z.enum(['half_tablet_ok', 'whole_only', 'ml_0_5'])),
  formRequired: stated(clinicalForm),
  requiredStrength: stated(StrengthSchema).optional(),
  cautions: z.array(cited(text)).optional(),
  status: StatusSchema,
});

export const MonographSchema = z.strictObject({
  id,
  generic: text.refine((value) => Boolean(genericMatchKey(value)), 'Use a generic name'),
  forms: z.array(cited(GuidedFormGroupSchema)),
  regimens: z.array(RegimenSchema),
  contraindications: z.array(check),
  cautions: z.array(check),
  dangerSigns: z.array(cited(text)),
  referWhen: z.array(cited(text)),
  counselling: z.array(cited(text)),
  levelOfCare: cited(text).optional(),
  status: StatusSchema,
});

export const ConditionSchema = z.strictObject({
  id,
  name: text,
  source: CitationSchema,
  links: z.array(z.strictObject({ monographId: id, regimenId: id })),
  gaps: z.array(UnknownSchema),
  dangerSigns: z.array(cited(text)),
  referWhen: z.array(cited(text)),
  counselling: z.array(cited(text)),
  status: StatusSchema,
});

export const PackSchema = z
  .strictObject({
    packId: id,
    packVersion: count,
    source: z.strictObject({
      title: text,
      edition: text,
      publisher: text,
      fileName: text,
      sha256: digest,
      pages: count,
    }),
    label: z.literal(TEST_ONLY_LABEL).optional(),
    monographs: z.array(MonographSchema),
    conditions: z.array(ConditionSchema),
  })
  .superRefine((pack, ctx) => {
    const ids = new Set<string>();
    const generics = new Set<string>();
    const regimens = new Map<string, string>();
    const checkId = (itemId: string) => {
      if (ids.has(itemId)) ctx.addIssue({ code: 'custom', message: `Repeated item ID ${itemId}` });
      ids.add(itemId);
    };
    for (const monograph of pack.monographs) {
      checkId(monograph.id);
      const key = genericMatchKey(monograph.generic);
      if (generics.has(key)) ctx.addIssue({ code: 'custom', message: `Repeated generic ${key}` });
      generics.add(key);
      for (const regimen of monograph.regimens) {
        checkId(regimen.id);
        regimens.set(`${monograph.id}/${regimen.id}`, regimen.indication);
      }
    }
    for (const condition of pack.conditions) {
      checkId(condition.id);
      for (const link of condition.links) {
        const key = `${link.monographId}/${link.regimenId}`;
        if (regimens.get(key) !== condition.id) {
          ctx.addIssue({ code: 'custom', message: `Invalid or repeated link ${key}` });
        }
        regimens.delete(key);
      }
    }
    if (regimens.size) ctx.addIssue({ code: 'custom', message: 'A regimen has no condition link' });
  });

export type Citation = z.infer<typeof CitationSchema>;
export type Cited<T> = { value: T; cite: Citation };
export type Unknown = z.infer<typeof UnknownSchema>;
export type Status = z.infer<typeof StatusSchema>;
export type Population = z.infer<typeof PopulationSchema>;
export type Regimen = z.infer<typeof RegimenSchema>;
export type Monograph = z.infer<typeof MonographSchema>;
export type Condition = z.infer<typeof ConditionSchema>;
export type RulePack = z.infer<typeof PackSchema>;
export type Strength = z.infer<typeof StrengthSchema>;
export type ClinicalForm = z.infer<typeof clinicalForm>;

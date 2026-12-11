import { z } from 'zod';

/**
 * The guided-sale rule library (PLAN §2 and §3).
 *
 * A rule is what the dispenser sees for one condition: the questions to ask, the danger signs that
 * mean "refer", the generics a guideline points to, add-ons, counselling prompts and follow-up
 * advice, with the guideline section it comes from. Rules never name a brand or a dose: products
 * are found by generic at the counter, among what is registered and in stock (`match.ts`), and the
 * directions to the patient stay the label instructions the dispenser writes.
 *
 * The sample rules below are PLACEHOLDERS for a pharmacist to check against the cited Uganda
 * Clinical Guidelines 2023 sections. They are always shown as TEST ONLY (REVIEW_GUIDE §2: no
 * invented clinical content; PLAN §16 rule 9).
 */

const line = /*#__PURE__*/ z.string().trim().min(1).max(200);

/** How a product is taken, read from its dosage form (`guideFormGroup` in match.ts). */
export const GuidedFormGroupSchema = /*#__PURE__*/ z.enum([
  'oral',
  'topical',
  'eye',
  'ear',
  'nasal',
  'inhaled',
  'injection',
  'rectal_vaginal',
]);
export type GuidedFormGroup = z.infer<typeof GuidedFormGroupSchema>;

export const GuidedGenericPickSchema = /*#__PURE__*/ z.object({
  /** INN as in the generics list / NDA register, e.g. "Artemether + Lumefantrine". */
  generic: z.string().trim().min(2).max(80),
  /** Why the rule points to it; shown with the suggestion. */
  note: z.string().trim().max(200).nullable(),
  /**
   * Which forms of the generic to suggest. Oral unless the rule says otherwise, so ciprofloxacin
   * for typhoid never suggests ciprofloxacin eye drops.
   */
  forms: z.array(GuidedFormGroupSchema).min(1).max(8).optional(),
});
export type GuidedGenericPick = z.infer<typeof GuidedGenericPickSchema>;

export const GuidedRuleSourceSchema = /*#__PURE__*/ z.object({
  guideline: z.string().trim().min(1).max(120),
  edition: z.string().trim().max(20),
  /** Section number(s) and title, e.g. "2.5.2.1 Uncomplicated Malaria". */
  section: z.string().trim().min(1).max(160),
});
export type GuidedRuleSource = z.infer<typeof GuidedRuleSourceSchema>;

export const GUIDED_RULE_ID_RE = /^[a-z0-9][a-z0-9_.-]{1,63}$/;

export const GuidedRuleSchema = /*#__PURE__*/ z.object({
  id: z.string().regex(GUIDED_RULE_ID_RE),
  name: z.string().trim().min(1).max(60),
  /**
   * What customers say that points to this condition ("fever", "runny nose"), so the dispenser can
   * find it by typing the complaint. A search aid only: it never decides the condition.
   */
  complaints: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  askPrompts: z.array(line).max(12),
  dangerSigns: z.array(line).max(12),
  recommend: z.array(GuidedGenericPickSchema).max(8),
  addOns: z.array(GuidedGenericPickSchema).max(6),
  counsel: z.array(line).max(10),
  followUp: line.nullable(),
  source: GuidedRuleSourceSchema.nullable(),
});
export type GuidedRule = z.infer<typeof GuidedRuleSchema>;

export const SAMPLE_RULE_PREFIX = 'sample.';
export const CUSTOM_RULE_PREFIX = 'custom.';
export const TEST_ONLY_LABEL = 'TEST ONLY — NOT FOR CLINICAL USE';

const UCG: Pick<GuidedRuleSource, 'guideline' | 'edition'> = {
  guideline: 'Uganda Clinical Guidelines',
  edition: '2023',
};

const SHARED_COUNSEL = [
  'Read the label directions back to the patient and check they understood.',
  'Come back, or go to a health facility, if not better or if any danger sign appears.',
];

/**
 * Sample pack: the four conditions named in the conversation (malaria, flu, stomach ache,
 * typhoid), plus the blood-supplement add-on it gave as the upsell example. Placeholders only.
 */
export const SAMPLE_RULES: readonly GuidedRule[] = [
  {
    id: 'sample.malaria',
    name: 'Malaria (uncomplicated)',
    complaints: [
      'malaria',
      'fever',
      'hot body',
      'chills',
      'shivering',
      'headache',
      'body pains',
      'joint pains',
      'vomiting',
      'weakness',
      'no appetite',
    ],
    askPrompts: [
      'How long has the fever been? Chills, headache, body pains, vomiting?',
      'Has a malaria test (RDT or blood slide) been done? What was the result?',
      'Who is it for: a young child, a pregnant woman, or an adult?',
      'Has any malaria medicine been taken already for this illness?',
    ],
    dangerSigns: [
      'Unable to drink, eat or breastfeed',
      'Vomiting everything',
      'Convulsions (fits)',
      'Confused, very drowsy or unconscious',
      'Unable to sit or stand',
      'Difficulty breathing',
      'Dark urine, yellow eyes or unusual bleeding',
    ],
    recommend: [
      {
        generic: 'Artemether + Lumefantrine',
        note: 'Example from the conversation (Coartem). Check against UCG 2.5.2.1 and a positive test.',
      },
    ],
    addOns: [
      { generic: 'Paracetamol', note: 'For fever. Check UCG 2.5.2.1.' },
      {
        generic: 'Ferrous Sulfate + Folic Acid',
        note: 'Blood supplement from the conversation. Check UCG 11.1.1 before offering.',
      },
      {
        generic: 'Ferrous Sulfate',
        note: 'Blood supplement from the conversation. Check UCG 11.1.1 before offering.',
      },
    ],
    counsel: ['Finish the whole course, even when feeling better.', ...SHARED_COUNSEL],
    followUp:
      'Come back if not better, or go to a health facility at once if a danger sign appears.',
    source: {
      guideline: UCG.guideline,
      edition: UCG.edition,
      section:
        '2.5.2 Malaria; 2.5.2.1 Uncomplicated Malaria; 2.5.2.2 Complicated/Severe Malaria (danger signs)',
    },
  },
  {
    id: 'sample.cold_flu',
    name: 'Cold and flu',
    complaints: [
      'cold',
      'flu',
      'cough',
      'runny nose',
      'blocked nose',
      'sneezing',
      'sore throat',
      'fever',
      'headache',
      'body pains',
    ],
    askPrompts: [
      'How long has it been? Fever, cough, sore throat, runny nose?',
      'Any difficulty breathing or chest pain?',
      'Who is it for: a young child, an older person, pregnant, or a long-term illness such as asthma or diabetes?',
      'If there is fever, has malaria been ruled out?',
    ],
    dangerSigns: [
      'Difficulty breathing or fast breathing',
      'Chest pain',
      'Confused or very drowsy',
      'Unable to drink',
      'Fever that does not settle',
    ],
    recommend: [{ generic: 'Paracetamol', note: 'For fever and aches. Check UCG 5.2.3.' }],
    addOns: [
      {
        generic: 'Ascorbic Acid',
        note: 'Supplement, not a treatment. Pharmacist to decide whether to keep this.',
      },
    ],
    counsel: ['Rest and drink plenty of fluids.', ...SHARED_COUNSEL],
    followUp: 'Come back if not better, or at once if breathing becomes difficult.',
    source: {
      guideline: UCG.guideline,
      edition: UCG.edition,
      section: '5.2.3 Coryza (Common Cold); 5.2.5 Influenza ("Flu")',
    },
  },
  {
    id: 'sample.stomach_ache',
    name: 'Stomach ache (dyspepsia)',
    complaints: [
      'stomach ache',
      'abdominal pain',
      'heartburn',
      'indigestion',
      'ulcers',
      'gastritis',
      'bloating',
      'nausea',
    ],
    askPrompts: [
      'Where is the pain, how long has it been, and is it linked to meals?',
      'Any vomiting, diarrhoea or fever?',
      'Taking pain medicines such as ibuprofen or diclofenac, or alcohol?',
      'Any weight loss or difficulty swallowing?',
    ],
    dangerSigns: [
      'Vomiting blood, or black stools',
      'Severe pain that does not settle, or a hard swollen belly',
      'Weight loss or difficulty swallowing',
      'Pregnant with belly pain',
    ],
    recommend: [{ generic: 'Omeprazole', note: 'Check UCG 6.3.2 and 6.3.5 for when it applies.' }],
    addOns: [],
    counsel: SHARED_COUNSEL,
    followUp:
      'Come back if not better, or go to a health facility at once if a danger sign appears.',
    source: {
      guideline: UCG.guideline,
      edition: UCG.edition,
      section: '6.3.2 Dyspepsia; 6.3.4 Gastritis; 6.3.5 Peptic Ulcer Disease',
    },
  },
  {
    id: 'sample.typhoid',
    name: 'Typhoid',
    complaints: [
      'typhoid',
      'fever',
      'abdominal pain',
      'stomach ache',
      'diarrhoea',
      'constipation',
      'headache',
      'weakness',
    ],
    askPrompts: [
      'Has typhoid been confirmed by a health facility test? Which test?',
      'How long has the fever been? Belly pain, diarrhoea or constipation?',
      'Who is it for: a child, pregnant, or an adult?',
      'Any antibiotic taken already for this illness?',
    ],
    dangerSigns: [
      'Severe belly pain or a swollen belly',
      'Confused or very drowsy',
      'Blood in stool or black stools',
      'Very weak, unable to drink',
    ],
    recommend: [
      {
        generic: 'Ciprofloxacin',
        note: 'Prescription-only: needs a pharmacist and a confirmed diagnosis. Check UCG 2.1.9.',
      },
    ],
    addOns: [{ generic: 'Paracetamol', note: 'For fever. Check UCG 2.1.9.' }],
    counsel: ['Finish the whole course, even when feeling better.', ...SHARED_COUNSEL],
    followUp:
      'Come back if not better, or go to a health facility at once if a danger sign appears.',
    source: {
      guideline: UCG.guideline,
      edition: UCG.edition,
      section: '2.1.9 Typhoid Fever (Enteric Fever)',
    },
  },
];

// ---------------------------------------------------------------------------------------------
// The pharmacy's library state (setting `guidedSale.ruleLibrary`)
// ---------------------------------------------------------------------------------------------

export const RuleReviewSchema = /*#__PURE__*/ z.object({
  by: z.string().min(1).max(80),
  /** ISO timestamp. */
  at: z.string().min(1).max(40),
});
export type RuleReview = z.infer<typeof RuleReviewSchema>;

export const RuleLibraryStateSchema = /*#__PURE__*/ z
  .object({
    v: z.literal(1),
    /** Rule ids switched off by the owner (sample or custom). */
    disabled: z.array(z.string().regex(GUIDED_RULE_ID_RE)).max(100),
    /** Who marked a rule as checked by a pharmacist, and when. */
    reviewed: z.record(z.string().regex(GUIDED_RULE_ID_RE), RuleReviewSchema),
    /** The pharmacy's own rules. */
    custom: z.array(GuidedRuleSchema).max(30),
  })
  .superRefine((lib, ctx) => {
    const seen = new Set<string>();
    for (const [i, r] of lib.custom.entries()) {
      if (!r.id.startsWith(CUSTOM_RULE_PREFIX)) {
        ctx.addIssue({
          code: 'custom',
          path: ['custom', i, 'id'],
          message: 'Own rules start custom.',
        });
      }
      if (seen.has(r.id)) {
        ctx.addIssue({ code: 'custom', path: ['custom', i, 'id'], message: 'Duplicate rule id' });
      }
      seen.add(r.id);
    }
  });
export type RuleLibraryState = z.infer<typeof RuleLibraryStateSchema>;

export function emptyRuleLibrary(): RuleLibraryState {
  return { v: 1, disabled: [], reviewed: {}, custom: [] };
}

/**
 * Never throws. Nothing saved yet reads as the empty library (samples on). A damaged value reads as
 * every sample switched off, so a rule the owner turned off never comes back by accident.
 */
export function parseRuleLibrary(json: string): RuleLibraryState {
  if (!json.trim()) return emptyRuleLibrary();
  const closed = (): RuleLibraryState => ({
    ...emptyRuleLibrary(),
    disabled: SAMPLE_RULES.map((r) => r.id),
  });
  try {
    const parsed = RuleLibraryStateSchema.safeParse(JSON.parse(json) as unknown);
    return parsed.success ? parsed.data : closed();
  } catch {
    return closed();
  }
}

/**
 * Is the saved library unreadable (damaged, or written by a newer version)? The owner screen then
 * refuses to save over it, so the pharmacy's own rules are not lost.
 */
export function ruleLibraryUnreadable(json: string): boolean {
  if (!json.trim()) return false;
  try {
    return !RuleLibraryStateSchema.safeParse(JSON.parse(json) as unknown).success;
  } catch {
    return true;
  }
}

/** The JSON text to save; throws a readable error when the library is invalid. */
export function serializeRuleLibrary(lib: RuleLibraryState): string {
  return JSON.stringify(RuleLibraryStateSchema.parse(lib));
}

export interface LibraryRule {
  rule: GuidedRule;
  /** A shipped placeholder: always shown as TEST ONLY at the counter. */
  sample: boolean;
  enabled: boolean;
  review: RuleReview | null;
}

/** Every rule the owner can see, samples first, with its on/off and review state. */
export function libraryRules(lib: RuleLibraryState): LibraryRule[] {
  const disabled = new Set(lib.disabled);
  const one = (rule: GuidedRule, sample: boolean): LibraryRule => ({
    rule,
    sample,
    enabled: !disabled.has(rule.id),
    review: lib.reviewed[rule.id] ?? null,
  });
  return [...SAMPLE_RULES.map((r) => one(r, true)), ...lib.custom.map((r) => one(r, false))];
}

/** The rules the counter offers. */
export function activeRules(lib: RuleLibraryState): LibraryRule[] {
  return libraryRules(lib).filter((r) => r.enabled);
}

export function isSampleRuleId(id: string): boolean {
  return id.startsWith(SAMPLE_RULE_PREFIX);
}

/** A new custom rule id from a name, unique in the library. */
export function newCustomRuleId(name: string, lib: RuleLibraryState): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'rule';
  const taken = new Set(lib.custom.map((r) => r.id));
  let id = `${CUSTOM_RULE_PREFIX}${base}`;
  for (let n = 2; taken.has(id); n += 1) id = `${CUSTOM_RULE_PREFIX}${base}_${String(n)}`;
  return id;
}

/** A sample rule copied into the pharmacy's own rules, ready to edit. */
export function copyRuleToCustom(rule: GuidedRule, lib: RuleLibraryState): GuidedRule {
  return { ...rule, id: newCustomRuleId(rule.name, lib), name: rule.name.slice(0, 60) };
}

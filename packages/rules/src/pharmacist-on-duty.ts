/**
 * Rule pack `UG-pharmacist-on-duty-v1` (PLAN §4.4, §11.1).
 *
 * Pure functions only. The owner's setting `compliance.pharmacistOnDuty` decides whether the rule
 * runs (`off` / `warn` / `block`, default `off`). With the rule `off` it produces NO finding, so
 * nothing is prompted and nothing is recorded (PLAN §3.1 principle 6, HANDOFF §4 rule 6).
 *
 * [VALIDATE] Which classes count as "POM" for this rule needs sign-off by the product owner /
 * counsel. Until then it reuses the wholesale mapping (Q17): Class A, Class B, Class C and
 * Controlled need a pharmacist; OTC and unclassified goods never do.
 */
import type { ComplianceRuleMode } from './index.js';

export const PHARMACIST_ON_DUTY_RULE_ID = 'pharmacist_on_duty';
export const PHARMACIST_ON_DUTY_PACK_ID = 'UG-pharmacist-on-duty-v1';
export const PHARMACIST_ON_DUTY_CITE = 'Cap. 206 s.13 (pharmacist supervision); PSU practice rules';

const POM_REG_CLASSES: ReadonlySet<string> = new Set(['ClassA', 'ClassB', 'ClassC', 'Controlled']);

/** True for catalogue regulatory classes that are supplied only under a pharmacist (POM). */
export function isPomRegClass(regClass: string): boolean {
  return POM_REG_CLASSES.has(regClass);
}

export interface PharmacistOnDutyInput {
  mode: ComplianceRuleMode;
  /** Catalogue regulatory class of every line being sold. */
  lineRegClasses: readonly string[];
  /** True when a registered pharmacist is signed in on this device (duty session or acting). */
  pharmacistPresent: boolean;
}

export interface PharmacistOnDutyFinding {
  ruleId: typeof PHARMACIST_ON_DUTY_RULE_ID;
  mode: 'warn' | 'block';
  message: string;
  cite: string;
}

/** Returns a finding only when the rule is on, the sale has POM lines and no pharmacist is present. */
export function evaluatePharmacistOnDuty(
  input: PharmacistOnDutyInput,
): PharmacistOnDutyFinding | null {
  if (input.mode === 'off') return null;
  if (input.pharmacistPresent) return null;
  if (!input.lineRegClasses.some(isPomRegClass)) return null;
  return {
    ruleId: PHARMACIST_ON_DUTY_RULE_ID,
    mode: input.mode,
    message: 'A pharmacist must be signed in on duty to sell prescription-only medicines',
    cite: PHARMACIST_ON_DUTY_CITE,
  };
}

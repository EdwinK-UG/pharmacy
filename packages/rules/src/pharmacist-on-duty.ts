/**
 * Rule pack `UG-pharmacist-on-duty-v1` (PLAN §4.4, §11.1).
 *
 * Pure functions only. The owner's setting `compliance.pharmacistOnDuty` decides whether the rule
 * runs (`off` / `warn` / `block`, default `off`). With the rule `off` it produces NO finding, so
 * nothing is prompted and nothing is recorded (PLAN §3.1 principle 6, HANDOFF §4 rule 6).
 *
 * Which classes need a pharmacist is the owner's choice (Q41, answered 2026-11-28), setting
 * `compliance.pharmacistOnDutyScope`:
 * - `classes_a_b` (default): Class A, Class B and Controlled lines;
 * - `classes_a_b_c`: Class A, Class B, Class C and Controlled lines.
 * Controlled goods are always covered once the rule is on (they are stricter than Class A). OTC and
 * unclassified goods never need a pharmacist. The rule itself stays `off` by default.
 */
import type { ComplianceRuleMode } from './index.js';

export const PHARMACIST_ON_DUTY_RULE_ID = 'pharmacist_on_duty';
export const PHARMACIST_ON_DUTY_PACK_ID = 'UG-pharmacist-on-duty-v1';
export const PHARMACIST_ON_DUTY_CITE = 'Cap. 206 s.13 (pharmacist supervision); PSU practice rules';

/** Which catalogue classes need a pharmacist on duty (owner setting, Q41). */
export type PharmacistDutyScope = 'classes_a_b' | 'classes_a_b_c';
export const DEFAULT_PHARMACIST_DUTY_SCOPE: PharmacistDutyScope = 'classes_a_b';

const SCOPE_CLASSES: Record<PharmacistDutyScope, ReadonlySet<string>> = {
  classes_a_b: new Set(['ClassA', 'ClassB', 'Controlled']),
  classes_a_b_c: new Set(['ClassA', 'ClassB', 'ClassC', 'Controlled']),
};

/** True for catalogue regulatory classes that need a pharmacist under the chosen scope (default A and B). */
export function isPomRegClass(
  regClass: string,
  scope: PharmacistDutyScope = DEFAULT_PHARMACIST_DUTY_SCOPE,
): boolean {
  return SCOPE_CLASSES[scope].has(regClass);
}

export interface PharmacistOnDutyInput {
  mode: ComplianceRuleMode;
  /** Catalogue regulatory class of every line being sold. */
  lineRegClasses: readonly string[];
  /** The owner's scope setting; omitted means the default, Class A and B. */
  scope?: PharmacistDutyScope;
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
  if (!input.lineRegClasses.some((c) => isPomRegClass(c, input.scope))) return null;
  return {
    ruleId: PHARMACIST_ON_DUTY_RULE_ID,
    mode: input.mode,
    message: 'A pharmacist must be signed in on duty to sell these medicines',
    cite: PHARMACIST_ON_DUTY_CITE,
  };
}

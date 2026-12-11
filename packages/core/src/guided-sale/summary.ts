import type { GuidedRule } from './rules.js';

/**
 * The short counselling summary the dispenser reads to the patient (PLAN §2 item 6; the
 * conversation's "summary which you speak to the patient").
 *
 * It invents nothing: the items and their label directions come from the cart as the dispenser
 * wrote them, and the advice lines come from the rule a pharmacist approved. No expected-effect
 * times, side effects or doses unless a pharmacist wrote them into the rule.
 */
export interface SummaryItem {
  name: string;
  /** The label directions on the cart line, exactly as entered; null when none yet. */
  labelInstructions: string | null;
}

export interface CounsellingSummaryInput {
  rule: GuidedRule | null;
  items: readonly SummaryItem[];
  referred: boolean;
}

export interface CounsellingSummary {
  heading: string;
  items: { name: string; directions: string }[];
  advice: string[];
  followUp: string | null;
  referral: string | null;
}

export function buildCounsellingSummary(input: CounsellingSummaryInput): CounsellingSummary {
  const { rule, items, referred } = input;
  return {
    heading: rule ? `Today's advice: ${rule.name}` : "Today's advice",
    items: items.map((i) => ({
      name: i.name,
      directions: i.labelInstructions?.trim() || 'Directions as on the label.',
    })),
    advice: rule ? [...rule.counsel] : [],
    followUp: rule?.followUp ?? null,
    referral: referred
      ? 'A danger sign was found: please go to a health facility today for a check-up.'
      : null,
  };
}

/** Plain text of the summary, for copying or reading out. */
export function counsellingSummaryText(s: CounsellingSummary): string {
  const lines: string[] = [s.heading];
  if (s.referral) lines.push('', s.referral);
  if (s.items.length > 0) {
    lines.push('');
    for (const i of s.items) lines.push(`- ${i.name}: ${i.directions}`);
  }
  if (s.advice.length > 0) {
    lines.push('');
    for (const a of s.advice) lines.push(`- ${a}`);
  }
  if (s.followUp) lines.push('', s.followUp);
  return lines.join('\n');
}

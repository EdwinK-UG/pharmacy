/**
 * Small pure helpers of the owner screen, kept apart so they can be tested without a browser.
 */
import {
  GuidedFormGroupSchema,
  type GuidedFormGroup,
  type GuidedRule,
  type GuidedSaleUserModes,
} from '@dawa/core/guided-sale';

/**
 * Would switching the feature on show the guide to nobody? True when the default is off and no
 * one has a guide of their own; the screen then starts everyone on the full guide.
 */
export function switchOnNeedsDefault(
  defaultMode: string,
  people: readonly string[],
  modes: GuidedSaleUserModes,
): boolean {
  return defaultMode === 'off' && people.every((id) => (modes[id]?.mode ?? 'off') === 'off');
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** One pick per line: `generic | note | forms`, the note and forms optional (forms default oral). */
export function picksToText(picks: GuidedRule['recommend']): string {
  return picks
    .map((p) => {
      const forms = p.forms && !(p.forms.length === 1 && p.forms[0] === 'oral') ? p.forms : null;
      if (forms) return `${p.generic} | ${p.note ?? ''} | ${forms.join(', ')}`;
      return p.note ? `${p.generic} | ${p.note}` : p.generic;
    })
    .join('\n');
}

const FORM_WORDS: readonly string[] = GuidedFormGroupSchema.options;

export function textToPicks(text: string): GuidedRule['recommend'] {
  return lines(text).map((l) => {
    const [generic = '', note = '', forms = ''] = l.split('|').map((x) => x.trim());
    const formList = forms
      .split(/[,\s]+/)
      .map((f) => f.trim().toLowerCase())
      .filter(Boolean);
    const bad = formList.find((f) => !FORM_WORDS.includes(f));
    if (bad) throw new Error(`"${bad}" is not a form. Use: ${FORM_WORDS.join(', ')}.`);
    return {
      generic,
      note: note || null,
      ...(formList.length > 0 ? { forms: formList as GuidedFormGroup[] } : {}),
    };
  });
}


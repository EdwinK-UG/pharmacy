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
  // With the list of people not loaded yet, change nothing.
  if (people.length === 0) return false;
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

/** The form words of a segment, or null when it is not a list of forms ("eyes" reads as eye). */
function formsOf(segment: string): GuidedFormGroup[] | null {
  const words = segment
    .split(/[,\s]+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean)
    .map((w) => (FORM_WORDS.includes(w) ? w : w.replace(/s$/, '')));
  if (words.length === 0) return null;
  const known = words.filter((w) => FORM_WORDS.includes(w));
  if (known.length === words.length) return known as GuidedFormGroup[];
  if (known.length > 0) {
    const bad = words.find((w) => !FORM_WORDS.includes(w)) ?? '';
    throw new Error(`"${bad}" is not a form. Use: ${FORM_WORDS.join(', ')}.`);
  }
  return null;
}

/**
 * Reads `generic | note | forms`. The last part counts as forms only when every word in it is a
 * form, so a note that itself holds "|" (allowed before forms existed) stays a note.
 */
export function textToPicks(text: string): GuidedRule['recommend'] {
  return lines(text).map((l) => {
    const [generic = '', ...rest] = l.split('|').map((x) => x.trim());
    const forms = rest.length > 0 ? formsOf(rest[rest.length - 1] ?? '') : null;
    const noteParts = forms ? rest.slice(0, -1) : rest;
    const note = noteParts.join(' | ').trim();
    return {
      generic,
      note: note || null,
      ...(forms ? { forms } : {}),
    };
  });
}

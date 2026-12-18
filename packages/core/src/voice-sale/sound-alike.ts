/**
 * Sound-alike medicine groups for Voice Sale (ADR-038).
 *
 * TEST ONLY — NOT FOR CLINICAL USE.
 * Provided as a small starter list for Edwin (pharmacist) to review and extend.
 * A hit here ONLY forces the dispenser to choose/confirm on the Confirm screen (amber flag);
 * it never blocks a sale.
 */
export const SOUND_ALIKE_STATUS = 'TEST ONLY — NOT FOR CLINICAL USE';

export interface SoundAlikeGroup {
  id: string;
  /** Lower-case generic/brand stems that sound alike when spoken. */
  names: readonly string[];
  label: string;
}

export const SOUND_ALIKE_GROUPS: readonly SoundAlikeGroup[] = [
  {
    id: 'sa-hydralazine-hydroxyzine',
    names: ['hydralazine', 'hydroxyzine'],
    label: 'hydralazine / hydroxyzine',
  },
  {
    id: 'sa-cetirizine-sertraline',
    names: ['cetirizine', 'sertraline'],
    label: 'cetirizine / sertraline',
  },
  {
    id: 'sa-chlorpromazine-chlorpropamide',
    names: ['chlorpromazine', 'chlorpropamide'],
    label: 'chlorpromazine / chlorpropamide',
  },
  {
    id: 'sa-clonidine-clonazepam',
    names: ['clonidine', 'clonazepam'],
    label: 'clonidine / clonazepam',
  },
  {
    id: 'sa-prednisone-prednisolone',
    names: ['prednisone', 'prednisolone'],
    label: 'prednisone / prednisolone',
  },
  {
    id: 'sa-carbamazepine-oxcarbazepine',
    names: ['carbamazepine', 'oxcarbazepine'],
    label: 'carbamazepine / oxcarbazepine',
  },
  {
    id: 'sa-amlodipine-amiloride',
    names: ['amlodipine', 'amiloride'],
    label: 'amlodipine / amiloride',
  },
];

function extractWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 4);
}

/**
 * Checks whether the spoken phrase or any candidate medicine name belongs to a sound-alike group.
 * Returns the pair label (e.g. "cetirizine / sertraline") so the confirm screen forces the
 * dispenser to verify the exact product, or null when no sound-alike pair is involved.
 */
export function detectSoundAlike(
  spokenPhrase: string,
  candidateTexts: readonly string[] = [],
): SoundAlikeGroup | null {
  const words = new Set<string>(extractWords(spokenPhrase));
  for (const c of candidateTexts) {
    for (const w of extractWords(c)) words.add(w);
  }
  for (const group of SOUND_ALIKE_GROUPS) {
    if (group.names.some((name) => words.has(name))) {
      return group;
    }
  }
  return null;
}

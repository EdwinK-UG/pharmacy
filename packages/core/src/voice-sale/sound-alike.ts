/**
 * Sound-alike medicine groups for Voice Sale (ADR-038).
 *
 * A warning forces an explicit choice. It never recommends a substitute.
 * Register rows are screening candidates, not documented incidents.
 * See docs/design/voice-sale/BRANDS.md for provenance and limits.
 */
export const SOUND_ALIKE_STATUS = 'Verify brand, ingredient, strength and form';

export interface SoundAlikeGroup {
  id: string;
  /** Lower-case generic/brand stems that sound alike when spoken. */
  names: readonly string[];
  label: string;
}

export const SOUND_ALIKE_GROUPS: readonly SoundAlikeGroup[] = [
  ...[
    ['Alarid', 'Alerid'],
    ['Brumax', 'Brumox'],
    ['Clarix', 'Clavix'],
    ['Finadol', 'Finazol'],
    ['Levocin', 'Levozin'],
    ['Malacur', 'Malacure'],
    ['Medomol', 'Medomox'],
    ['Vermor', 'Vermox', 'Vermorex'],
    ['Agocal', 'Agohal', 'Agonal'],
    ['Agotram', 'Agotrax'],
    ['Agoben', 'Agofen', 'Agopen', 'Agofer'],
    ['Agoclox', 'Agoflox'],
    ['Humulin', 'Humalog'],
    ['NovoMix', 'NovoRapid'],
    ['Losec', 'Lasix'],
    ['OxyNorm', 'OxyContin'],
  ].map((brands) => {
    const names = brands.map((brand) => brand.toLowerCase());
    return { id: 'sa-' + names.join('-'), names, label: brands.join(' / ') };
  }),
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
    .replace(/([a-z])(?=\d)/g, '$1 ')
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

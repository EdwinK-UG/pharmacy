import { SOUND_ALIKE_GROUPS } from './sound-alike.js';
import { describe, expect, it } from 'vitest';
import { buildSpeechHints, type SpeechHintProduct } from './hints.js';

const item = (brandName: string, extra: Partial<SpeechHintProduct> = {}): SpeechHintProduct => ({
  id: brandName,
  brandName,
  genericName: '',
  ndaRegistered: true,
  totalSellableBase: 1,
  ...extra,
});

describe('buildSpeechHints', () => {
  it('ranks by recent sales then name, deduplicates names, and strips strength and packaging', () => {
    const panadol = item('Panadol 500mg 20 tablets', { genericName: 'Paracetamol' });
    const items = [
      panadol,
      item('Medex 250mg/5ml Pack of 30', { genericName: 'paracetamol' }),
      item('Bandage', { kind: 'device', ndaRegistered: false }),
    ];
    const sales = new Map([[panadol.id, 10]]);
    expect(buildSpeechHints(items, sales)).toBe('Panadol, Paracetamol, Bandage, Medex.');
    expect(buildSpeechHints([...items].reverse(), sales)).toBe(buildSpeechHints(items, sales));
  });

  it('fits every eligible warning name, including brand names, inside the hard limit', () => {
    const names = SOUND_ALIKE_GROUPS.flatMap((g) => g.names);
    const result = buildSpeechHints(names.map((name) => item(name)));
    expect(result.length).toBeLessThanOrEqual(800);
    for (const name of names) expect(result).toContain(name);
  });
  it('reserves eligible sound-alike spellings inside the budget and excludes unsellable stock', () => {
    const filler = Array.from({ length: 100 }, (_, i) =>
      item('Very Long Product Name ' + 'A'.repeat(i + 5)),
    );
    const result = buildSpeechHints([
      ...filler,
      item('Zed', { genericName: 'Hydroxyzine Hydrochloride' }),
      item('Cetirizine', { totalSellableBase: 0 }),
      item('Sertraline', { active: false }),
      item('Prednisone', { ndaRegistered: false }),
    ]);
    expect(result.length).toBeLessThanOrEqual(800);
    expect(result).not.toMatch(/Cetirizine|Sertraline/i);
    // Stock without an NDA number is sellable by voice since 19 Dec 2026, so it is hinted too.
    expect(result).toMatch(/hydroxyzine/);
    expect(result).toMatch(/prednisone/i);
  });
});

export interface ParsedDosageShorthand {
  shorthand: string;
  dosePerAdmin: number;
  timesPerDay: number;
  days: number;
  suggestedBaseQty: number;
  instructions: string;
}

export interface DosagePreset {
  code: string;
  label: string;
  shorthand: string;
  suggestedBaseQty: number;
  instructions: string;
}

/**
 * Common pharmacy label shorthand presets (non-clinical text templates for dispensing labels).
 */
export const DOSAGE_SHORTHAND_PRESETS: readonly DosagePreset[] = [
  {
    code: '1x3x5',
    label: '1 × 3 × 5 days (15)',
    shorthand: '1x3x5',
    suggestedBaseQty: 15,
    instructions: 'Take 1 tablet 3 times a day for 5 days',
  },
  {
    code: '1x2x5',
    label: '1 × 2 × 5 days (10)',
    shorthand: '1x2x5',
    suggestedBaseQty: 10,
    instructions: 'Take 1 tablet twice a day for 5 days',
  },
  {
    code: '2x3x5',
    label: '2 × 3 × 5 days (30)',
    shorthand: '2x3x5',
    suggestedBaseQty: 30,
    instructions: 'Take 2 tablets 3 times a day for 5 days',
  },
  {
    code: '1x1x30',
    label: '1 × 1 × 30 days (30)',
    shorthand: '1x1x30',
    suggestedBaseQty: 30,
    instructions: 'Take 1 tablet once a day for 30 days',
  },
  {
    code: '4x2x3',
    label: '4 × 2 × 3 days (24)',
    shorthand: '4x2x3',
    suggestedBaseQty: 24,
    instructions: 'Take 4 tablets twice a day for 3 days',
  },
];

/** Measures that are written the same in singular and plural ("5 ml", never "5 mls"). */
const INVARIANT_UNITS = new Set(['ml', 'mg', 'g', 'mcg', 'iu', 'cc']);

function pluralizeUnit(unitName: string, count: number): string {
  if (count === 1) return unitName;
  if (unitName.endsWith('s')) return unitName;
  if (INVARIANT_UNITS.has(unitName.toLowerCase())) return unitName;
  if (unitName === 'suppository') return 'suppositories';
  return `${unitName}s`;
}

function formatFrequency(timesPerDay: number): string {
  if (timesPerDay === 1) return 'once a day';
  if (timesPerDay === 2) return 'twice a day';
  return `${String(timesPerDay)} times a day`;
}

/**
 * Parses pharmacy counter dosage shorthand such as "1x3x5" or "2*2*7" into human-readable
 * label instructions and an integer auto-suggested base quantity (PLAN §4.3).
 * Returns null if the string is not valid AxBxC shorthand.
 */
export function parseDosageShorthand(
  input: string,
  unitName = 'tablet',
): ParsedDosageShorthand | null {
  const cleaned = input.trim().toLowerCase().replace(/\s+/g, '');
  const m = /^(\d+)[x*×](\d+)[x*×](\d+)$/.exec(cleaned);
  if (!m?.[1] || !m[2] || !m[3]) return null;

  const dosePerAdmin = Number(m[1]);
  const timesPerDay = Number(m[2]);
  const days = Number(m[3]);

  if (
    !Number.isSafeInteger(dosePerAdmin) ||
    !Number.isSafeInteger(timesPerDay) ||
    !Number.isSafeInteger(days) ||
    dosePerAdmin <= 0 ||
    timesPerDay <= 0 ||
    days <= 0
  ) {
    return null;
  }

  const suggestedBaseQty = dosePerAdmin * timesPerDay * days;
  const unitLabel = pluralizeUnit(unitName.trim() || 'tablet', dosePerAdmin);
  const dayLabel = days === 1 ? '1 day' : `${String(days)} days`;
  const instructions = `Take ${String(dosePerAdmin)} ${unitLabel} ${formatFrequency(timesPerDay)} for ${dayLabel}`;

  return {
    shorthand: `${String(dosePerAdmin)}x${String(timesPerDay)}x${String(days)}`,
    dosePerAdmin,
    timesPerDay,
    days,
    suggestedBaseQty,
    instructions,
  };
}

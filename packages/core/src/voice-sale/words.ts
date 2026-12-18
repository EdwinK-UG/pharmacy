/**
 * Single word table for Voice Sale (ADR-038).
 *
 * Version 1 supports English words and digits only. Keep all number, unit, and context word tables
 * in this one file so Luganda and Swahili words can be added cleanly from Edwin's confirmed list.
 */

/** English cardinal number words (Luganda and Swahili tables can be merged here in a later PR). */
export const NUMBER_UNITS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

export const NUMBER_TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

/** Frequency words inside spoken regimens ("once daily", "twice a day", "thrice daily"). */
export const FREQUENCY_WORDS: Readonly<Record<string, number>> = {
  once: 1,
  twice: 2,
  thrice: 3,
};

/** Fraction words that are refused in Version 1 (dispenser must enter exact whole units). */
export const FRACTION_WORDS: ReadonlySet<string> = new Set([
  'half',
  'halves',
  'quarter',
  'quarters',
  'third',
  'thirds',
]);

export type SpokenUnitKind =
  | 'tablet'
  | 'capsule'
  | 'strip'
  | 'pack'
  | 'box'
  | 'bottle'
  | 'tube'
  | 'sachet';

/**
 * Spoken unit words mapped to canonical unit kinds.
 * Never uses the word "blister" (always "strip").
 */
export const UNIT_WORDS: Readonly<Record<string, SpokenUnitKind>> = {
  tablet: 'tablet',
  tablets: 'tablet',
  tab: 'tablet',
  tabs: 'tablet',
  capsule: 'capsule',
  capsules: 'capsule',
  cap: 'capsule',
  caps: 'capsule',
  strip: 'strip',
  strips: 'strip',
  pack: 'pack',
  packs: 'pack',
  packet: 'pack',
  packets: 'pack',
  pkt: 'pack',
  pkts: 'pack',
  box: 'box',
  boxes: 'box',
  bottle: 'bottle',
  bottles: 'bottle',
  btl: 'bottle',
  btls: 'bottle',
  tube: 'tube',
  tubes: 'tube',
  sachet: 'sachet',
  sachets: 'sachet',
  // TEST ONLY — local counter words for Edwin to confirm or remove:
  card: 'strip',
  cards: 'strip',
  tin: 'pack',
  tins: 'pack',
  piece: 'tablet',
  pieces: 'tablet',
};

/** Unit kinds that map directly to a product's single smallest base unit (baseQty = 1). */
export const BASE_UNIT_KINDS: ReadonlySet<SpokenUnitKind> = new Set([
  'tablet',
  'capsule',
  'sachet',
]);

/** Unit kinds that map to a whole container/pack when the product has no smaller strip. */
export const CONTAINER_UNIT_KINDS: ReadonlySet<SpokenUnitKind> = new Set([
  'pack',
  'box',
  'bottle',
  'tube',
]);

export type VoiceContextKind = 'child' | 'pregnant' | 'breastfeeding' | 'elderly';

/**
 * Patient context words: ALWAYS flagged and NEVER used to calculate or change a quantity in v1.
 *
 * TEST ONLY (confirm with Edwin): whether 'child', 'baby', 'infant', 'pregnant', and
 * 'breastfeeding' should require a pharmacist approval prompt before adding to cart.
 */
export const CONTEXT_WORD_MAP: Readonly<Record<string, VoiceContextKind>> = {
  child: 'child',
  children: 'child',
  baby: 'child',
  babies: 'child',
  infant: 'child',
  infants: 'child',
  kid: 'child',
  kids: 'child',
  son: 'child',
  daughter: 'child',
  pregnant: 'pregnant',
  pregnancy: 'pregnant',
  breastfeeding: 'breastfeeding',
  lactating: 'breastfeeding',
  elderly: 'elderly',
  old: 'elderly',
};

/**
 * Exact words from §2E that trigger whole-order pharmacist approval (TEST ONLY — confirm with Edwin).
 */
export const PHARMACIST_CHECK_CONTEXT_WORDS: ReadonlySet<string> = new Set([
  'pregnant',
  'breastfeeding',
  'child',
  'baby',
  'infant',
]);

/** Common strength unit suffixes kept as search hints, never parsed as order quantities. */
export const STRENGTH_UNITS: ReadonlySet<string> = new Set([
  'mg',
  'milligram',
  'milligrams',
  'mcg',
  'ug',
  'g',
  'gm',
  'gram',
  'grams',
  'ml',
  'iu',
  '%',
]);

/** Common bare pharmaceutical tablet/capsule strengths when spoken without "mg" (e.g. "Panadol 500 two strips"). */
export const BARE_STRENGTH_NUMBERS: ReadonlySet<number> = new Set([
  5, 10, 20, 25, 40, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 625, 750, 800, 850, 1000,
]);

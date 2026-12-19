import { parseDosageShorthand, type ParsedDosageShorthand } from '../dosage-shorthand.js';
import type { VoiceSaleFlag } from './record.js';
import {
  BARE_STRENGTH_NUMBERS,
  CONTEXT_WORD_MAP,
  FRACTION_WORDS,
  FREQUENCY_WORDS,
  NUMBER_TENS,
  NUMBER_UNITS,
  STRENGTH_UNITS,
  UNIT_WORDS,
  type SpokenUnitKind,
  type VoiceContextKind,
} from './words.js';

export type VoiceTokenRole =
  | 'product'
  | 'strength'
  | 'quantity'
  | 'unit'
  | 'regimen'
  | 'duration'
  | 'context'
  | 'fraction'
  | 'ignored';

export interface VoiceTokenAnnotation {
  text: string;
  role: VoiceTokenRole;
  note?: string;
}

/**
 * Placeholder slot for Version 2 (approved UCG rules from packages/core/src/dispensing/).
 * Always null in Version 1.
 */
export interface VoiceRuleSuggestionSlot {
  ruleId: string;
  citation: string;
  working: string;
}

export interface ParsedVoiceLine {
  index: number;
  rawText: string;
  /** Product phrase with quantities, units, regimens, durations, and context words stripped. */
  productPhrase: string;
  /** Combined search query sent to PharmacySearchIndex (productPhrase + strengthHint). */
  searchQuery: string;
  /** Strength hint kept for search ranking, never used as a quantity (e.g. "500mg", "20/120"). */
  strengthHint: string | null;
  /** Whole positive quantity understood, or null when missing / refused / regimen needed. */
  qty: number | null;
  /** Spoken unit word normalised to canonical kind, or null when omitted (uses default sale unit). */
  unitKind: SpokenUnitKind | null;
  /** Parsed regimen from AxBxC or spoken regimen via parseDosageShorthand, if any. */
  regimen: ParsedDosageShorthand | null;
  /** Context flags detected on this line (never alter quantity). */
  contextKinds: VoiceContextKind[];
  /** True when a recognised patient context needs the provisional pharmacist check. */
  triggersPharmacistContextCheck: boolean;
  /** Fixed-enum flags explaining why this line may need the dispenser's attention. */
  flags: VoiceSaleFlag[];
  /** Plain-language prompt when the line needs the dispenser's input (e.g. duration without regimen). */
  promptNote: string | null;
  /** Word-by-word explanation of what the parser understood. */
  tokens: VoiceTokenAnnotation[];
  /** Reserved for Version 2 approved clinical rules; always null in Version 1. */
  suggestedByRule: VoiceRuleSuggestionSlot | null;
}

export interface ParsedVoiceOrder {
  rawText: string;
  lines: ParsedVoiceLine[];
  contextKinds: VoiceContextKind[];
  /**
   * TEST ONLY (confirm with Edwin): true when "pregnant", "breastfeeding", "child", "baby", or
   * "infant" was heard anywhere in the order, requiring pharmacist approval before adding to cart.
   */
  needsPharmacistContextCheck: boolean;
}

export const DURATION_PROMPT_TEXT = 'How many a day? Say or type the regimen, for example 1x3x7';

// Keep complete, known combination names together. A second ingredient alone is ambiguous.
const COMBINATIONS = new Set([
  'artemether and lumefantrine',
  'amoxicillin and clavulanate',
  'amoxicillin and clavulanic',
  'sulfamethoxazole and trimethoprim',
  'trimethoprim and sulfamethoxazole',
  'baby and infant',
]);

const FILLER_WORDS = new Set([
  'of',
  'for',
  'a',
  'an',
  'the',
  'my',
  'her',
  'his',
  'their',
  'our',
  'please',
  'give',
  'me',
  'need',
  'needs',
  'want',
  'wants',
  'with',
  'patient',
  'person',
  'woman',
  'man',
  'boy',
  'girl',
  'mother',
  'mom',
  'mum',
  'lady',
  'is',
  'who',
  'year',
  'years',
  'yr',
  'yrs',
  'month',
  'months',
  'mo',
  'mos',
  'age',
  'aged',
  'enough',
]);

/** Parses a contiguous English number expression (digits or words) starting at `start`. */
export function parseEnglishNumberAt(
  words: readonly string[],
  start: number,
  allowArticleA = false,
): { value: number; consumed: number } | null {
  const first = words[start];
  if (!first) return null;

  if (/^\d+$/.test(first)) {
    const val = Number.parseInt(first, 10);
    if (!Number.isSafeInteger(val)) return null;
    // Handle "1 hundred" / "2 hundred"
    if (words[start + 1] === 'hundred' && val > 0 && val < 10) {
      let total = val * 100;
      let consumed = 2;
      if (words[start + consumed] === 'and') consumed += 1;
      const tail = parseUnderHundred(words, start + consumed);
      if (tail) {
        total += tail.value;
        consumed += tail.consumed;
      }
      return { value: total, consumed };
    }
    return { value: val, consumed: 1 };
  }

  if (allowArticleA && (first === 'a' || first === 'an')) {
    if (words[start + 1] === 'hundred') {
      let total = 100;
      let consumed = 2;
      if (words[start + consumed] === 'and') consumed += 1;
      const tail = parseUnderHundred(words, start + consumed);
      if (tail) {
        total += tail.value;
        consumed += tail.consumed;
      }
      return { value: total, consumed };
    }
    return { value: 1, consumed: 1 };
  }

  if (first === 'hundred') {
    return { value: 100, consumed: 1 };
  }

  const head = parseUnderHundred(words, start);
  if (!head) return null;

  let total = head.value;
  let consumed = head.consumed;
  if (words[start + consumed] === 'hundred' && total > 0 && total < 10) {
    total *= 100;
    consumed += 1;
    let nextIdx = start + consumed;
    if (words[nextIdx] === 'and') {
      nextIdx += 1;
    }
    const tail = parseUnderHundred(words, nextIdx);
    if (tail) {
      total += tail.value;
      consumed = nextIdx - start + tail.consumed;
    }
  }
  return { value: total, consumed };
}

function parseUnderHundred(
  words: readonly string[],
  start: number,
): { value: number; consumed: number } | null {
  const w = words[start];
  if (!w) return null;
  if (w in NUMBER_TENS) {
    const tens = NUMBER_TENS[w] ?? 0;
    const next = words[start + 1];
    if (
      next &&
      next in NUMBER_UNITS &&
      (NUMBER_UNITS[next] ?? 0) > 0 &&
      (NUMBER_UNITS[next] ?? 0) < 10
    ) {
      return { value: tens + (NUMBER_UNITS[next] ?? 0), consumed: 2 };
    }
    return { value: tens, consumed: 1 };
  }
  if (w in NUMBER_UNITS) {
    return { value: NUMBER_UNITS[w] ?? 0, consumed: 1 };
  }
  return null;
}

/**
 * Splits a multi-item voice order into individual line segments without breaking:
 * - "one and a half" / "two and a quarter" (so fraction refusal catches them)
 * - "one hundred and twenty" (compound numbers)
 * - common fixed combination drug names ("artemether and lumefantrine", "amoxicillin and clavulanic acid")
 */
export interface VoiceParseOptions {
  /**
   * Stocked product names that contain a separator word ("Day and Night Nurse"). A name in this
   * list is never split. Lower case, single spaces.
   */
  protectedNames?: readonly string[];
}

const cleanWord = (w: string) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');

function insideProtectedName(
  parts: readonly string[],
  i: number,
  names: readonly (readonly string[])[],
): boolean {
  const here = cleanWord(parts[i] ?? '');
  return names.some((name) =>
    name.some(
      (word, k) => word === here && name.every((w, j) => cleanWord(parts[i - k + j] ?? '') === w),
    ),
  );
}

// Words that would otherwise split a name or read as part of a course or a condition.
const NAME_RISK_WORDS = new Set([
  'and',
  'plus',
  'also',
  'then',
  'or',
  'to',
  'only',
  'day',
  'night',
  'morning',
  'evening',
  'daily',
  'maximum',
  'when',
]);

/** True when a stocked name needs protecting from the order splitter and course rules. */
export function isProtectedVoiceName(name: string): boolean {
  const words = name.split(/\s+/).map(cleanWord).filter(Boolean);
  return words.length > 1 && words.some((w) => NAME_RISK_WORDS.has(w));
}

function protectedNameWords(options: VoiceParseOptions): string[][] {
  return (options.protectedNames ?? [])
    .map((n) => n.split(/\s+/).map(cleanWord).filter(Boolean))
    .filter((n) => n.length > 1)
    .sort((a, b) => b.length - a.length);
}

export function splitVoiceSegments(raw: string, options: VoiceParseOptions = {}): string[] {
  const protectedNames = protectedNameWords(options);
  const normalised = raw
    // Keep decimal commas and Unicode fractions together before splitting a list.
    .replace(/(\d),(?=\d)/g, '$1.')
    .replace(/[\u2044\u2215]/gu, '/')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/\b(?:breast[\s-]+feeding|breastfed)\b/gi, 'breastfeeding')
    .replace(/\b(one|a)[-\s]+(half|quarter|third)\b/gi, '$1 $2')
    .replace(/\r\n?/g, '\n')
    .replace(/[;•]+/g, '\n')
    .replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)-([a-z]+)\b/gi, '$1 $2')
    // A stop between words may arrive without a space. Keep decimal strengths and
    // leading fractions intact. Validate both items before accepting a soft break.
    .replace(/([a-z])\.(?=[a-z])/gi, '$1. ')
    .replace(/,/g, '\n');

  const chunks: string[] = [];
  for (const line of normalised.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Split on standalone words: plus, also, then, and (with guards for "and")
    const parts = trimmed.split(/\s+/);
    let current: string[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const rawTok = parts[i] ?? '';
      const low = rawTok.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
      const next1 = (parts[i + 1] ?? '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
      const next2 = (parts[i + 2] ?? '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
      const prev1 = (parts[i - 1] ?? '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');

      // "Brumax Plus tablets" is a name. An ambiguous Plus must not drop the suffix.
      const plusBetweenItems =
        low === 'plus' &&
        !!next1 &&
        !(next1 in UNIT_WORDS) &&
        !parseEnglishNumberAt([next1], 0, true) &&
        !/^\d/.test(next1);
      const isHardSep =
        (plusBetweenItems || low === 'also' || low === 'then') &&
        !insideProtectedName(parts, i, protectedNames);
      let isAndSep = false;
      if (low === 'and') {
        const isFractionAnd =
          FRACTION_WORDS.has(next1) ||
          ((next1 === 'a' || next1 === 'an') && FRACTION_WORDS.has(next2));
        const isHundredAnd = prev1 === 'hundred' && (next1 in NUMBER_UNITS || next1 in NUMBER_TENS);
        const isComboAnd = COMBINATIONS.has([prev1, 'and', next1].join(' '));
        isAndSep =
          !isFractionAnd &&
          !isHundredAnd &&
          !isComboAnd &&
          !insideProtectedName(parts, i, protectedNames);
      }

      if (isHardSep || isAndSep) {
        if (!current.length) continue;
        chunks.push(current.join(' ').trim());
        current = [];
      } else {
        current.push(rawTok);
      }
    }
    if (current.length > 0) {
      chunks.push(current.join(' ').trim());
    }
  }

  return chunks.flatMap((chunk) => splitAtQuantityBoundaries(chunk, protectedNames));
}

// Speech recognition often omits punctuation. Locate explicit counts first, then verify
// each proposed item with the same rules used for the actual order. This keeps "of",
// compound quantities, registered names and strength tokens out of the boundary rules.
function splitAtQuantityBoundaries(
  chunk: string,
  protectedNames: readonly (readonly string[])[],
): string[] {
  // "Panadol.2 tablets" may be the start of the next item or a leading
  // decimal. Try the break only between complete items. On failure return
  // the original chunk so the fraction check still sees the decimal point.
  const parts = chunk
    .replace(/([a-z])\.(?=\d+\s+([a-z]+)\b)/gi, (raw: string, letter: string, unit: string) =>
      Object.hasOwn(UNIT_WORDS, unit.toLowerCase()) ? letter + '. ' : raw,
    )
    .split(/\s+/);
  const lows = parts.map((part) => part.toLowerCase().replace(/[.,:!?]+$/g, ''));
  const pairs: { start: number; end: number }[] = [];
  for (let i = 0; i < lows.length; i += 1) {
    if (/^\d+x\d+x\d+$/.test(lows[i] ?? '')) {
      pairs.push({ start: i, end: i + 1 });
      continue;
    }
    const num = parseEnglishNumberAt(lows, i, true);
    if (num && Object.hasOwn(UNIT_WORDS, lows[i + num.consumed] ?? '')) {
      pairs.push({ start: i, end: i + num.consumed + 1 });
      i += num.consumed;
    }
  }
  if (pairs.length < 2) return [chunk];

  const items: string[] = [];
  let start = 0;
  for (const [i, pair] of pairs.entries()) {
    const next = pairs[i + 1];
    if (pair.start > start && parts[pair.start - 1]?.endsWith('.')) return [chunk];
    // "Panadol 2 strips | cetirizine 1 strip" or "2 strips of Panadol | 1 strip of cetirizine".
    // Never take a name from the following item to complete an incomplete one.
    const nameFirst =
      pair.start > start && lows.slice(start, pair.start).some((w) => !FILLER_WORDS.has(w));
    let end = !next ? parts.length : nameFirst ? pair.end : next.start;
    // A sentence stop can separate a count-first item from a name-first one.
    // Only cut between two explicit counts and keep decimal points inside numbers.
    if (next) {
      for (let j = pair.end - 1; j < next.start; j++) {
        if (parts[j]?.endsWith('.')) {
          end = j + 1;
          break;
        }
      }
    }
    const item = parts.slice(start, end).join(' ');
    const line = parseVoiceSegment(item, i, protectedNames);
    if (
      !line.productPhrase ||
      !line.qty ||
      (!line.unitKind && !line.regimen) ||
      line.contextKinds.length ||
      line.flags.some((flag) => flag !== 'regimen_parsed') ||
      line.tokens.some((t) => t.role === 'ignored' && !/^(of|the|please)$/i.test(t.text))
    )
      return [chunk];
    items.push(item);
    start = end;
  }
  return items;
}

interface RawToken {
  raw: string;
  low: string;
  role: VoiceTokenRole | null;
  note?: string;
}

function tokenizeSegment(segment: string): RawToken[] {
  // Keep ratios like "20/120" and shorthands like "1x3x7" intact.
  const pre = segment
    .replace(/(\d)\s*([x×*])\s*(?=\d)/gi, '$1$2')
    .replace(/(\d)\s*\/\s*(?=\d)/g, '$1/')
    .replace(/([a-z])\.(?=\d)/gi, '$1 .')
    .replace(/(^|\s)\.(?=\d)/g, '$10.')
    .replace(/([a-z]+|\d+)-(year|month|week)s?-old\b/gi, '$1 $2 old')
    .replace(/[()]/g, ' ');
  return pre
    .split(/\s+/)
    .map((raw) => raw.replace(/^[.,:!?]+|[.,:!?]+$/g, ''))
    .filter((raw) => raw.length > 0)
    .map((raw) => ({
      raw,
      low: raw.toLowerCase(),
      role: null,
    }));
}

function markRange(
  tokens: RawToken[],
  start: number,
  len: number,
  role: VoiceTokenRole,
  note?: string,
) {
  for (let i = start; i < start + len && i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok) {
      tok.role = role;
      if (note && i === start) tok.note = note;
    }
  }
}

function daysFromPeriod(count: number, unitWord: string): number | null {
  if (count <= 0) return null;
  if (unitWord === 'day' || unitWord === 'days') return count;
  if (unitWord === 'week' || unitWord === 'weeks') return count * 7;
  // Months have no fixed day count. A duration still blocks automatic quantity.
  if (unitWord === 'month' || unitWord === 'months') return 0;
  return null;
}

function parseFrequencyAt(
  lows: readonly string[],
  start: number,
): { timesPerDay: number; consumed: number } | null {
  const w0 = lows[start];
  if (!w0) return null;

  // "once daily" / "once a day" / "twice daily" / "twice a day" / "thrice daily"
  if (w0 in FREQUENCY_WORDS) {
    const freq = FREQUENCY_WORDS[w0] ?? 1;
    let c = 1;
    if (lows[start + c] === 'daily') c += 1;
    else if (
      (lows[start + c] === 'a' || lows[start + c] === 'per') &&
      lows[start + c + 1] === 'day'
    ) {
      c += 2;
    } else if (lows[start + c] === 'day') {
      c += 1;
    } else {
      return null;
    }
    return { timesPerDay: freq, consumed: c };
  }

  // A fixed interval cannot be represented by the frequency-only label.
  if (w0 === 'every') return null;

  // "three times a day" / "3 times daily" / "3 times per day" / "3x a day"
  const num = parseEnglishNumberAt(lows, start, false);
  if (num && num.value > 0 && num.value <= 12) {
    const afterNum = start + num.consumed;
    if (lows[afterNum] === 'times' || lows[afterNum] === 'time') {
      let c = num.consumed + 1;
      if (lows[start + c] === 'daily') c += 1;
      else if (
        (lows[start + c] === 'a' || lows[start + c] === 'per') &&
        lows[start + c + 1] === 'day'
      ) {
        c += 2;
      } else if (lows[start + c] === 'day') {
        c += 1;
      } else {
        return null;
      }
      return { timesPerDay: num.value, consumed: c };
    }
  }

  return null;
}

function parseForDurationAt(
  lows: readonly string[],
  start: number,
): { days: number; consumed: number } | null {
  let idx = start;
  let extra = 0;
  if (lows[idx] === 'enough' && lows[idx + 1] === 'for') {
    idx += 2;
    extra = 2;
  } else if (lows[idx] === 'for') {
    idx += 1;
    extra = 1;
  } else {
    return null;
  }

  const num = parseEnglishNumberAt(lows, idx, true);
  if (!num) return null;
  const periodWord = lows[idx + num.consumed];
  if (!periodWord) return null;
  const days = daysFromPeriod(num.value, periodWord);
  if (days === null) return null;
  return { days, consumed: extra + num.consumed + 1 };
}

function parseVoiceSegment(
  segment: string,
  index: number,
  protectedNames: readonly (readonly string[])[] = [],
): ParsedVoiceLine {
  const tokens = tokenizeSegment(segment);
  const lows = tokens.map((t) => t.low);
  const flags = new Set<VoiceSaleFlag>();
  const contextSet = new Set<VoiceContextKind>();
  let promptNote: string | null = null;

  // 0. A stocked name such as "Day and Night Nurse" or "Panadol Night" is one product name,
  // never a separator, a time of day or a course word.
  for (let i = 0; i < tokens.length; i += 1) {
    for (const name of protectedNames) {
      if (name.every((w, j) => cleanWord(lows[i + j] ?? '') === w)) {
        markRange(tokens, i, name.length, 'product');
        i += name.length - 1;
        break;
      }
    }
  }

  // 1. Detect context words and age expressions (NEVER change quantity)
  for (let i = 0; i < tokens.length; i += 1) {
    const low = lows[i] ?? '';
    // Preserve the registered multiword suffix in the lookup. Keep the context
    // check until the pharmacy has agreed how to distinguish names from age.
    if (low === 'baby' && lows[i + 1] === 'and' && lows[i + 2] === 'infant') {
      markRange(tokens, i, 3, 'product');
      contextSet.add('child');
      i += 2;
      continue;
    }
    // A labelled variant number belongs to the medicine, never to a sale count.
    if (
      /^\d+$/.test(low) &&
      (/^(?:novomix|mix|flexpen)$/i.test(lows[i - 1] ?? '') ||
        /^(?:flexpen|penfill|kwikpen)$/i.test(lows[i + 1] ?? ''))
    ) {
      markRange(tokens, i, 1, 'product');
      continue;
    }
    if (low in CONTEXT_WORD_MAP) {
      const kind = CONTEXT_WORD_MAP[low];
      if (kind) {
        contextSet.add(kind);
        markRange(tokens, i, 1, 'context', kind);
      }
      continue;
    }
    // Age patterns: "4 years old", "five years", "8 months old", "14 months"
    const num = parseEnglishNumberAt(lows, i, false);
    if (num) {
      const u = lows[i + num.consumed] ?? '';
      const isAgeUnit =
        u === 'year' ||
        u === 'years' ||
        u === 'yr' ||
        u === 'yrs' ||
        u === 'month' ||
        u === 'months' ||
        u === 'mo' ||
        u === 'mos';
      const nextAfterUnit = lows[i + num.consumed + 1] ?? '';
      const prevWord = lows[i - 1] ?? '';
      // Distinguish "for 5 months" (duration) from "5 months old" / "age 5 months" / "4 years old"
      const markedAge =
        prevWord === 'age' ||
        prevWord === 'aged' ||
        (CONTEXT_WORD_MAP[prevWord] === 'child' && !u && !isAgeUnit);
      const isAgeContext =
        nextAfterUnit === 'old' ||
        markedAge ||
        prevWord !== 'for' ||
        /^(?:years?|yrs?|mos?)$/.test(u);
      const weeks =
        (u === 'week' || u === 'weeks') && (prevWord !== 'for' || nextAfterUnit === 'old');
      if ((isAgeUnit && isAgeContext) || markedAge || weeks) {
        const len = num.consumed + Number(isAgeUnit || weeks) + (nextAfterUnit === 'old' ? 1 : 0);
        if ((u.startsWith('year') || u.startsWith('yr')) && num.value >= 65) {
          contextSet.add('elderly');
          markRange(tokens, i, len, 'context', 'elderly');
        } else if (
          (weeks && nextAfterUnit === 'old') ||
          (!weeks && (u.startsWith('month') || u.startsWith('mo') || num.value < 18))
        ) {
          contextSet.add('child');
          markRange(tokens, i, len, 'context', 'child');
        } else {
          markRange(tokens, i, len, 'context', 'age');
        }
        i += len - 1;
      }
    }
  }

  // Use the same provisional check for recognised child, pregnancy and feeding
  // context regardless of inflection or whether an age was spoken in words.
  const triggersPharmacistContextCheck = [...contextSet].some((k) => k !== 'elderly');
  for (const kind of contextSet) {
    if (kind === 'child') flags.add('context_child');
    else if (kind === 'pregnant') flags.add('context_pregnant');
    else if (kind === 'breastfeeding') flags.add('context_breastfeeding');
    else if (kind === 'elderly') flags.add('context_elderly');
  }

  // 2. Detect explicit strength tokens ("500mg", "500 mg", "250 milligrams", "20/120", "125mg/5ml", "1g", "0.5%")
  const strengthParts: string[] = [];
  const strengthUnit = (word: string) =>
    word
      .replace(/^micrograms?$/, 'mcg')
      .replace(/^milligrams?$/, 'mg')
      .replace(/^(?:grams?|gm)$/, 'g')
      .replace(/^(?:millilit(?:re|er)s?|mls)$/, 'ml');
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.role !== null) continue;
    const low = lows[i] ?? '';
    const raw = tokens[i]?.raw ?? '';

    // Combined token: "500mg", "125mg/5ml", "20/120mg", "20/120", "1g", "0.5%"
    const slashBareMatch = /^(\d+)\/(\d+)$/.exec(low);
    const isBareComboStrength =
      slashBareMatch !== null && Number(slashBareMatch[1]) >= 5 && Number(slashBareMatch[2]) >= 10;
    if (
      /^\d+(?:\.\d+)?(?:mg|mcg|ug|g|gm|ml|iu|%)$/i.test(low) ||
      /^\d+(?:\.\d+)?(?:mg|mcg|ug|g)\/\d+(?:\.\d+)?(?:mg|mcg|ug|ml|g)?$/i.test(low) ||
      /^\d+(?:\.\d+)?\/\d+(?:\.\d+)?(?:mg|mcg|ug|ml|g)$/i.test(low) ||
      isBareComboStrength
    ) {
      strengthParts.push(raw);
      markRange(tokens, i, 1, 'strength', 'strength hint');
      continue;
    }

    const wordStrength = parseEnglishNumberAt(lows, i, true);
    if (
      wordStrength &&
      !/^\d+$/.test(low) &&
      STRENGTH_UNITS.has(lows[i + wordStrength.consumed] ?? '')
    ) {
      const u = lows[i + wordStrength.consumed] ?? '';
      strengthParts.push(String(wordStrength.value) + strengthUnit(u));
      markRange(tokens, i, wordStrength.consumed + 1, 'strength', 'strength hint');
      i += wordStrength.consumed;
      continue;
    }
    // Two-token strength: "500 mg", "250 milligrams", "1 gram", "100 ml"
    if (/^\d+(?:\.\d+)?$/.test(low)) {
      const nextLow = lows[i + 1] ?? '';
      if (STRENGTH_UNITS.has(nextLow)) {
        const compactUnit = strengthUnit(nextLow);
        strengthParts.push(`${raw}${compactUnit}`);
        markRange(tokens, i, 2, 'strength', 'strength hint');
        i += 1;
      }
    }
  }

  // Refuse the entire expression before a trailing "a tablet" can become a dose.
  const fractional = tokens.some(
    (t) =>
      t.role === null &&
      (FRACTION_WORDS.has(t.low) ||
        /[½¼¾⅐-⅞]|\d[./]\d|(?:^|-)(?:half|halves|quarters?|thirds?|point)(?:-|$)/.test(t.low)),
  );
  // 3. Detect regimen (AxBxC shorthand OR spoken regimen) -> pass to parseDosageShorthand
  let regimen: ParsedDosageShorthand | null = null;
  let qty: number | null = null;
  let unitKind: SpokenUnitKind | null = null;

  // 3a. Direct shorthand token ("1x3x7", "2*2*5", "1×3×5")
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.role !== null) continue;
    if (fractional) break;
    const parsed = parseDosageShorthand(tokens[i]?.raw ?? '');
    if (parsed) {
      regimen = parsed;
      qty = parsed.suggestedBaseQty;
      unitKind = null;
      flags.add('regimen_parsed');
      markRange(
        tokens,
        i,
        1,
        'regimen',
        `${parsed.shorthand} = ${String(parsed.suggestedBaseQty)}`,
      );
      break;
    }
  }

  // 3b. Spoken regimen: "<dose> [tablet(s)/capsule(s)] <frequency> for <duration>"
  if (!regimen && !fractional) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i]?.role !== null) continue;
      const doseNum = parseEnglishNumberAt(lows, i, true);
      if (!doseNum || doseNum.value <= 0 || doseNum.value > 20) continue;

      let cursor = i + doseNum.consumed;
      let doseUnit: SpokenUnitKind | null = null;
      const maybeUnit = lows[cursor];
      if (maybeUnit && maybeUnit in UNIT_WORDS) {
        const mapped = UNIT_WORDS[maybeUnit];
        if (mapped === 'tablet' || mapped === 'capsule' || mapped === 'sachet') {
          doseUnit = mapped;
          cursor += 1;
        }
      }

      const freq = parseFrequencyAt(lows, cursor);
      if (!freq) continue;
      cursor += freq.consumed;

      const dur = parseForDurationAt(lows, cursor);
      if (!dur || !dur.days) continue;
      cursor += dur.consumed;
      // The low-case word stream also contains tokens already identified as
      // age or strength. Never reuse them as a dose or duration.
      if (tokens.slice(i, cursor).some((t) => t.role !== null)) continue;

      const shorthand = `${String(doseNum.value)}x${String(freq.timesPerDay)}x${String(dur.days)}`;
      const parsed = parseDosageShorthand(shorthand, doseUnit ?? 'tablet');
      if (parsed) {
        regimen = parsed;
        qty = parsed.suggestedBaseQty;
        unitKind = doseUnit;
        flags.add('regimen_parsed');
        markRange(
          tokens,
          i,
          cursor - i,
          'regimen',
          `${parsed.shorthand} = ${String(parsed.suggestedBaseQty)}`,
        );
        break;
      }
    }
  }

  // 4. Detect standalone duration without a regimen ("for a week", "for five days", "enough for a month")
  let hasDurationWithoutRegimen = false;
  if (!regimen) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i]?.role !== null) continue;
      const dur = parseForDurationAt(lows, i);
      if (dur) {
        hasDurationWithoutRegimen = true;
        flags.add('duration_without_regimen');
        promptNote = DURATION_PROMPT_TEXT;
        markRange(tokens, i, dur.consumed, 'duration', 'needs regimen');
        i += dur.consumed - 1;
      }
    }
  }

  // 5. Detect fractions ("half", "one and a half", "1/2", "1.5") — refused in Version 1
  let hasFraction = fractional;
  if (fractional) flags.add('fraction_not_allowed');
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.role !== null) continue;
    const low = lows[i] ?? '';

    // Decimal or slash fraction token ("1.5", "0.5", "1/2", "3/4")
    if (/^\d+\.\d+$/.test(low) || /^\d+\/\d+$/.test(low)) {
      hasFraction = true;
      flags.add('fraction_not_allowed');
      markRange(tokens, i, 1, 'fraction', 'whole units only');
      // Consume trailing unit word if present so it doesn't pollute product search
      const nextU = lows[i + 1];
      if (nextU && nextU in UNIT_WORDS && tokens[i + 1]?.role === null) {
        markRange(tokens, i + 1, 1, 'unit');
      }
      continue;
    }

    // "<number> and [a] half/quarter/third"
    const num = parseEnglishNumberAt(lows, i, false);
    if (num && lows[i + num.consumed] === 'and') {
      const a1 = lows[i + num.consumed + 1] ?? '';
      const a2 = lows[i + num.consumed + 2] ?? '';
      if (FRACTION_WORDS.has(a1)) {
        hasFraction = true;
        flags.add('fraction_not_allowed');
        markRange(tokens, i, num.consumed + 2, 'fraction', 'whole units only');
        continue;
      }
      if ((a1 === 'a' || a1 === 'an') && FRACTION_WORDS.has(a2)) {
        hasFraction = true;
        flags.add('fraction_not_allowed');
        markRange(tokens, i, num.consumed + 3, 'fraction', 'whole units only');
        continue;
      }
    }

    // "half", "a half", "quarter", "half a strip"
    if (FRACTION_WORDS.has(low)) {
      hasFraction = true;
      flags.add('fraction_not_allowed');
      markRange(tokens, i, 1, 'fraction', 'whole units only');
      continue;
    }
    if ((low === 'a' || low === 'an') && FRACTION_WORDS.has(lows[i + 1] ?? '')) {
      hasFraction = true;
      flags.add('fraction_not_allowed');
      markRange(tokens, i, 2, 'fraction', 'whole units only');
    }
  }

  // A separate duration can never multiply an explicit sale count.
  // A partial regimen still needs manual entry.
  const partialFrequency = tokens.some(
    (t) =>
      t.role === null && /^(?:once|twice|thrice|times|daily|every|[x×*]|\d+[x×*].*)$/.test(t.low),
  );
  if (!regimen && !hasFraction && !partialFrequency) {
    // First pass: look for explicit "<number> <unit>" (highest priority, unambiguous)
    interface QtyMatch {
      start: number;
      numLen: number;
      value: number;
      unit: SpokenUnitKind | null;
      hasUnit: boolean;
    }
    const candidates: QtyMatch[] = [];

    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i]?.role !== null) continue;
      // Allow "a" / "an" ONLY when immediately followed by a unit word ("a strip", "a pack")
      const nextWord = lows[i + 1] ?? '';
      const allowA = (lows[i] === 'a' || lows[i] === 'an') && nextWord in UNIT_WORDS;
      const num = parseEnglishNumberAt(lows, i, allowA);
      if (!num || num.value <= 0) continue;

      const afterIdx = i + num.consumed;
      const unitTok = tokens[afterIdx];
      const unitWord = unitTok && unitTok.role === null ? unitTok.low : '';
      const mappedUnit = unitWord in UNIT_WORDS ? (UNIT_WORDS[unitWord] ?? null) : null;

      candidates.push({
        start: i,
        numLen: num.consumed,
        value: num.value,
        unit: mappedUnit,
        hasUnit: mappedUnit !== null,
      });
      i += num.consumed + (mappedUnit ? 1 : 0) - 1;
    }

    // Choose explicit number+unit first; otherwise choose a bare number that isn't a bare strength
    const withUnit = candidates.find((c) => c.hasUnit);
    let chosen: QtyMatch | undefined = withUnit;

    if (!chosen && !hasDurationWithoutRegimen) {
      // Bare number without unit: treat common strengths ("Panadol 500", "Amoxicillin 250")
      // as strength hints rather than quantities!
      chosen = candidates.find(
        (c) =>
          !BARE_STRENGTH_NUMBERS.has(c.value) &&
          !contextSet.size &&
          !lows.includes('for') &&
          // A bare count before or after the name ("two Panadol", "Panadol 2").
          (c.start + c.numLen === tokens.length || c.start === 0) &&
          !/^(?:of|aged?|weighing|every|per|over|under|at)$/i.test(lows[c.start - 1] ?? ''),
      );
    }

    // Any OTHER bare number that looks like a strength (e.g. "Panadol 500 two strips" or "Omeprazole 20 one strip")
    for (const c of candidates) {
      if (c === chosen) continue;
      if (!c.hasUnit && BARE_STRENGTH_NUMBERS.has(c.value)) {
        strengthParts.push(String(c.value));
        markRange(tokens, c.start, c.numLen, 'strength', 'strength hint');
      }
    }

    if (
      candidates.some((c) => c !== chosen && (c.hasUnit || !BARE_STRENGTH_NUMBERS.has(c.value)))
    ) {
      chosen = undefined;
      flags.add('quantity_unclear');
      promptNote = 'Multiple numbers heard. Check each quantity and unit.';
    }
    if (chosen) {
      if (hasDurationWithoutRegimen)
        promptNote = 'Confirm the stated quantity. No dosage instructions will be added.';
      qty = chosen.value;
      unitKind = chosen.unit;
      markRange(tokens, chosen.start, chosen.numLen, 'quantity', String(chosen.value));
      if (chosen.hasUnit) {
        markRange(tokens, chosen.start + chosen.numLen, 1, 'unit', chosen.unit ?? undefined);
      }
    }
  } else {
    // Even with a regimen or fraction, keep bare strength numbers (e.g. "Amoxicillin 500 1x3x5")
    // as strength hints, not product words or quantities.
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i]?.role !== null) continue;
      const low = lows[i] ?? '';
      if (/^\d+$/.test(low)) {
        const v = Number.parseInt(low, 10);
        if (BARE_STRENGTH_NUMBERS.has(v)) {
          strengthParts.push(String(v));
          markRange(tokens, i, 1, 'strength', 'strength hint');
        }
      }
    }
  }

  // Never flatten a conditional or incomplete instruction into a fixed label.
  // Even an unknown trailing word could change a completed course.
  const unsupported = tokens.some(
    (t) =>
      t.role === null &&
      /^(?:kilos?|kilograms?|kgs?|lbs?|pounds?|drops?|teaspoons?|tsp|pills?|pcs?|puffs?|vials?|ampoules?|scoops?|daily|hourly|nightly|prn|sos|bid|tid|qid|bd|tds|qds|stat|od|weekly|needed|required|necessary|except|unless|until|if|when|alternate|alternating|skip|or|to|as-needed|only|maximum|morning|night|evening|\d+[-–]\d+|\d+(?:kg|kgs|hrs?|mls|yrs?))$/i.test(
        t.low,
      ),
  );
  const trailing =
    regimen &&
    tokens
      .slice(tokens.map((t) => t.role).lastIndexOf('regimen') + 1)
      .some(
        (t) =>
          t.role === null && !['for', 'a', 'an', 'the', 'my', 'patient', 'please'].includes(t.low),
      );
  // A partial regimen or an explicit zero is never a request for a default unit.
  if (
    (unsupported ||
      trailing ||
      tokens.some(
        (t) =>
          (t.role === null &&
            !!regimen &&
            (t.low in UNIT_WORDS || t.low in NUMBER_UNITS || /^\d+$/.test(t.low))) ||
          (t.role === null &&
            /^(?:cards?|pieces?|tins?|[-−]\d+|zero|0+|once|twice|thrice|times|daily|every|[x×*]|\d+[x×*].*|days?|weeks?|hours?|hrs?)$/.test(
              t.low,
            )),
      )) &&
    !hasFraction &&
    (!hasDurationWithoutRegimen || unsupported || partialFrequency)
  ) {
    qty = null;
    regimen = null;
    flags.delete('regimen_parsed');
    flags.add('quantity_unclear');
    promptNote = 'Check the quantity or enter the complete regimen.';
  }
  // Unresolved counts and units must never broaden a name search. In particular,
  // keep an extra unit from silently changing a count into the default sale unit.
  const unassignedUnits = tokens.filter((t) => t.role === null && Object.hasOwn(UNIT_WORDS, t.low));
  if (unassignedUnits.length && !hasFraction && !hasDurationWithoutRegimen) {
    qty = null;
    flags.add('quantity_unclear');
    unitKind =
      !unitKind && unassignedUnits.length === 1
        ? (UNIT_WORDS[unassignedUnits[0]?.low ?? ''] ?? null)
        : null;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.role !== null) continue;
    if (FILLER_WORDS.has(tok.low)) {
      tok.role = 'ignored';
    } else if (Object.hasOwn(UNIT_WORDS, tok.low)) {
      tok.role = 'unit';
    } else if (parseEnglishNumberAt(lows, i) || /^\d+$/.test(tok.low)) {
      tok.role = 'quantity';
      // A number outside the safe integer range cannot silently disappear.
      if (!hasFraction && !hasDurationWithoutRegimen && !flags.has('quantity_unclear')) {
        flags.add('quantity_unclear');
        qty = null;
      }
    } else {
      tok.role = 'product';
    }
  }

  if (
    qty === null &&
    !hasFraction &&
    !hasDurationWithoutRegimen &&
    !flags.has('quantity_unclear')
  ) {
    flags.add('no_quantity');
  }

  const productWords = tokens.filter((t) => t.role === 'product').map((t) => t.raw);
  const productPhrase = productWords.join(' ').trim();
  const strengthHint = strengthParts.length > 0 ? strengthParts.join(' ') : null;
  // Strip trailing generic unit letters (e.g. "500mg" -> "500") in the search query: PharmacySearchIndex
  // splits "500mg" into ["500mg", "500", "mg"] and scanning the ubiquitous "mg" posting list adds
  // ~15 ms per query on a 20,000-product catalogue without improving ranking.
  const searchStrength = strengthParts
    .map((s) => s.replace(/(?:mg|mcg|ug|gm|g|ml|iu)$/i, ''))
    .filter(Boolean)
    .join(' ');
  const searchQuery = [productPhrase, searchStrength].filter(Boolean).join(' ').trim();

  return {
    index,
    rawText: segment,
    productPhrase,
    searchQuery,
    strengthHint,
    qty,
    unitKind,
    regimen,
    contextKinds: [...contextSet],
    triggersPharmacistContextCheck,
    flags: [...flags],
    promptNote,
    tokens: tokens.map((t) => ({
      text: t.raw,
      role: t.role ?? 'ignored',
      ...(t.note ? { note: t.note } : {}),
    })),
    suggestedByRule: null,
  };
}

/**
 * Pure, deterministic parser for spoken or typed counter orders (ADR-038).
 * Zero AI, zero network calls; identical text always yields identical output.
 */
export function parseVoiceOrder(text: string, options: VoiceParseOptions = {}): ParsedVoiceOrder {
  const segments = splitVoiceSegments(text, options);
  const protectedNames = protectedNameWords(options);
  const lines = segments.map((seg, i) => parseVoiceSegment(seg, i, protectedNames));

  const allContexts = new Set<VoiceContextKind>();
  let needsPharmacistContextCheck = false;
  for (const line of lines) {
    for (const c of line.contextKinds) allContexts.add(c);
    if (line.triggersPharmacistContextCheck) needsPharmacistContextCheck = true;
  }

  return {
    rawText: text,
    lines,
    contextKinds: [...allContexts],
    needsPharmacistContextCheck,
  };
}

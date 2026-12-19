import { isPomRegClass } from '@dawa/rules';
import { baseQty, decomposeBaseUnits, defaultSaleUnit, type SaleUnitChoice } from '../units.js';
import type { ParsedVoiceLine } from './parser.js';
import type { VoiceSaleFlag } from './record.js';
import { soundScore, soundsLike, soundsLikeStart } from './phonetic.js';
import { detectSoundAlike } from './sound-alike.js';
import { BASE_UNIT_KINDS, UNIT_WORDS, type SpokenUnitKind } from './words.js';

export interface VoiceMatchUnit extends SaleUnitChoice {
  level: string;
  name: string;
  baseQty: number;
  sellPriceUgx: number;
  splittable: boolean;
}

export interface VoiceMatchProduct {
  id: string;
  brandName: string;
  genericName: string;
  strengthValue: string;
  strengthUnit: string;
  dosageForm: string;
  /** 'medicine' unless device, cosmetic, supplement, etc. */
  kind?: string;
  regClass: string;
  active?: boolean;
  totalSellableBase: number;
  units: readonly VoiceMatchUnit[];
}

export interface VoiceSearchHit {
  productId: string;
  score: number;
}

export interface VoiceMatchedCandidate {
  product: VoiceMatchProduct;
  score: number;
  rank: 1 | 2 | 3;
  rxOnly: boolean;
}

export interface ResolvedSpokenQuantity {
  /** Selected unit level on the product (or null if product has no units). */
  unitLevel: string | null;
  unitName: string | null;
  unitBaseQty: number;
  /** Quantity in `unitLevel` (e.g. 2 strips or 30 tablets), or null when unresolved. */
  qtyInUnit: number | null;
  /** Total smallest base units (e.g. 20 tablets), or null when unresolved. */
  qtyBase: number | null;
  /** True when the till default (1 strip / default sale unit) was filled in for an omitted qty. */
  usedDefaultQty: boolean;
  flags: VoiceSaleFlag[];
  note: string | null;
}

export interface VoiceMatchedLine {
  parsed: ParsedVoiceLine;
  /** Best match + up to 2 alternatives (eligible active, in-stock, NDA-registered for medicines). */
  candidates: VoiceMatchedCandidate[];
  /** Highest ranked compatible product, or null if no compatible match exists. */
  selectedProduct: VoiceMatchProduct | null;
  /** 1 when auto-selected, null when dispenser must choose. */
  selectedRank: 1 | 2 | 3 | null;
  quantity: ResolvedSpokenQuantity;
  /** Advisory label for competing sound-alike names. */
  soundAlikeLabel: string | null;
  /** Human-readable working line (e.g. "1 x 3 x 7 = 21 tablets = 2 strips + 1 tablet"). */
  workingText: string | null;
  /** Combined flags from parser, matching, sound-alike, Rx, and quantity resolution. */
  flags: VoiceSaleFlag[];
  /** True when the dispenser must resolve or tick this line before "Add to cart" is enabled. */
  needsAttention: boolean;
  /** How the selected product's name relates to what was heard, or null when nothing was selected. */
  matchKind: VoiceNameRelation | null;
  /** True when the selection came from this till's earlier choices for the same heard name. */
  learned: boolean;
  /** The competing product named in the advisory, when there is one. */
  rivalProductId: string | null;
  /** Why no product could be offered, when no candidate exists. */
  missingReason: VoiceMissingReason | null;
}

/**
 * How a stocked product's name relates to the heard name:
 * - exact: the same brand, brand without its own form and strength, or generic name
 * - family: a longer brand that starts with the heard words ("Panadol" -> "Panadol Advance")
 * - sounds_like: a close-sounding name ("banado" -> Panadol)
 */
export type VoiceNameRelation = 'exact' | 'family' | 'sounds_like';

/** Why a line has no candidate. */
export type VoiceMissingReason =
  | { kind: 'not_found' }
  | { kind: 'out_of_stock'; brandName: string }
  | { kind: 'switched_off'; brandName: string }
  | { kind: 'not_a_match'; brandName: string };

/** Minimum relative score for a competing product to trigger an advisory. */
export const CLOSE_MATCH_RATIO = 0.88;

type VoiceStockProduct = Pick<VoiceMatchProduct, 'id' | 'kind' | 'active' | 'totalSellableBase'>;

/**
 * Active products with sellable stock today. Voice sale sells the same stock as Sell: an NDA
 * registration number is no longer required (Edwin, 19 Dec 2026), so stock brought in with
 * Move-in, which carries no NDA number, can be sold by voice. The second argument is kept for
 * callers written before that decision and is ignored.
 */
export function isEligibleVoiceProduct(
  p: VoiceStockProduct,
  _ndaRegistered?: ReadonlySet<string> | null,
): boolean {
  if (p.active === false) return false;
  if (p.totalSellableBase <= 0) return false;
  return true;
}

/** True when `unit` can be sold on its own (no non-splittable container above it holds it). */
function canSellUnitAlone(unit: VoiceMatchUnit, all: readonly VoiceMatchUnit[]): boolean {
  return all.every(
    (l) => !(l.baseQty > unit.baseQty && !l.splittable && l.baseQty % unit.baseQty === 0),
  );
}

// Products saved before #237 keep the register's 'blister' level for a strip.
// Read it as a strip when matching stock, without accepting "blister" as speech.
const LEGACY_PRODUCT_UNITS: Readonly<Record<string, SpokenUnitKind>> = {
  blister: 'strip',
  blisters: 'strip',
};

function productUnitKind(word: string): SpokenUnitKind | undefined {
  if (Object.prototype.hasOwnProperty.call(UNIT_WORDS, word)) return UNIT_WORDS[word];
  if (Object.prototype.hasOwnProperty.call(LEGACY_PRODUCT_UNITS, word))
    return LEGACY_PRODUCT_UNITS[word];
  return undefined;
}

function findUnitForSpokenKind(
  units: readonly VoiceMatchUnit[],
  kind: SpokenUnitKind,
): { unit: VoiceMatchUnit | null; nonSplittable: boolean } {
  if (units.length === 0) return { unit: null, nonSplittable: false };
  // Match the container itself. "Pack of 10 strips" is a pack, regardless
  // of unit order. A descriptive name cannot override a canonical level.
  const matches = units.filter((unit) => {
    const first =
      unit.name
        .trim()
        .toLowerCase()
        .split(/[^a-z]+/)[0] ?? '';
    const level = unit.level.trim().toLowerCase();
    const canonical = productUnitKind(level) ?? productUnitKind(first);
    return canonical === kind && (!BASE_UNIT_KINDS.has(kind) || unit.baseQty === 1);
  });
  const matched = matches.length === 1 ? matches[0] : undefined;
  if (!matched) return { unit: null, nonSplittable: false };
  if (!canSellUnitAlone(matched, units)) {
    return { unit: null, nonSplittable: true };
  }
  return { unit: matched, nonSplittable: false };
}

/**
 * Formats base units into the product's unit breakdown, e.g. "2 strips + 1 tablet".
 * Always uses the product's own unit names (never writes "blister").
 */
export function formatBaseUnitBreakdown(
  totalBase: number,
  units: readonly VoiceMatchUnit[],
): string {
  if (totalBase <= 0 || units.length === 0) return '';
  const safeLevels = units.filter((u) => canSellUnitAlone(u, units));
  const parts = decomposeBaseUnits(
    baseQty(totalBase),
    (safeLevels.length > 0 ? safeLevels : units).map((u) => ({
      level: u.level,
      name: cleanUnitWord(u.level, u.name),
      baseQty: baseQty(u.baseQty),
    })),
  );
  return parts
    .map((p) => {
      const singular = p.name.replace(/s$/i, '');
      const label = p.qty === 1 ? singular : pluraliseUnit(singular);
      return `${String(p.qty)} ${label}`;
    })
    .join(' + ');
}

function cleanUnitWord(level: string, name: string): string {
  const fromLevel = level
    .trim()
    .toLowerCase()
    .replace(/blister/gi, 'strip');
  if (fromLevel && /^[a-z]+$/.test(fromLevel)) return fromLevel;
  const stripped = name
    .replace(/blister/gi, 'strip')
    .replace(/\s+of\s+\d+.*$/i, '')
    .trim()
    .toLowerCase();
  return stripped || 'unit';
}

function pluraliseUnit(singular: string): string {
  if (singular.endsWith('x') || singular.endsWith('s')) return `${singular}es`;
  return `${singular}s`;
}

/**
 * Resolves a parsed voice line's quantity and unit against a concrete product (ADR-032 + ADR-038).
 */
export function resolveSpokenQuantity(
  parsed: ParsedVoiceLine,
  product: VoiceMatchProduct | null,
  defaultUnitChoice: 'strip' | 'pack' | 'single' = 'strip',
  /** Unit level this till learned for a bare count ("two Panadol") of this product, if any. */
  learnedBareUnitLevel: string | null = null,
): ResolvedSpokenQuantity {
  if (!product) {
    return {
      unitLevel: null,
      unitName: null,
      unitBaseQty: 1,
      qtyInUnit: parsed.qty,
      qtyBase: null,
      usedDefaultQty: false,
      flags: [],
      note: null,
    };
  }

  const fallbackUnit =
    defaultSaleUnit(product.units, defaultUnitChoice) ?? product.units[0] ?? null;

  // Duration without regimen or fraction refused: keep quantity empty so dispenser enters it
  if (
    (parsed.flags.includes('duration_without_regimen') && parsed.qty === null) ||
    parsed.flags.includes('fraction_not_allowed') ||
    parsed.flags.includes('quantity_unclear')
  ) {
    const unit = parsed.unitKind
      ? findUnitForSpokenKind(product.units, parsed.unitKind).unit
      : fallbackUnit;
    return {
      unitLevel: unit?.level ?? null,
      unitName: unit?.name ?? null,
      unitBaseQty: unit?.baseQty ?? 1,
      qtyInUnit: null,
      qtyBase: null,
      usedDefaultQty: false,
      flags: [],
      note: parsed.promptNote,
    };
  }

  // No quantity spoken at all: show the till default (1 strip / default unit) in amber, needs a tick
  if (parsed.qty === null) {
    const u = fallbackUnit;
    return {
      unitLevel: u?.level ?? null,
      unitName: u?.name ?? null,
      unitBaseQty: u?.baseQty ?? 1,
      qtyInUnit: u ? 1 : null,
      qtyBase: u ? u.baseQty : null,
      usedDefaultQty: true,
      flags: ['no_quantity'],
      note: u
        ? `No quantity heard — defaulting to 1 ${u.name.toLowerCase().replace(/blister/g, 'strip')}. Please confirm.`
        : null,
    };
  }

  // Regimen spoken: quantity is already in base units (tablets/capsules)
  if (parsed.regimen) {
    const baseUnit = product.units.find((u) => u.baseQty === 1);
    const form = product.dosageForm.toLowerCase();
    const kind =
      parsed.unitKind ??
      (/\btablets?\b/.test(form)
        ? 'tablet'
        : /\bcapsules?\b/.test(form)
          ? 'capsule'
          : /\bsachets?\b/.test(form)
            ? 'sachet'
            : null);
    if (
      !kind ||
      !baseUnit ||
      !new RegExp('\\b' + kind + 's?\\b', 'i').test(baseUnit.level + ' ' + baseUnit.name) ||
      !new RegExp('\\b' + kind + 's?\\b', 'i').test(form)
    ) {
      return {
        unitLevel: null,
        unitName: null,
        unitBaseQty: 1,
        qtyInUnit: null,
        qtyBase: null,
        usedDefaultQty: false,
        flags: ['unit_unavailable'],
        note: 'Check the product and dose unit. Re-enter the order without an incompatible regimen.',
      };
    }
    if (baseUnit && canSellUnitAlone(baseUnit, product.units)) {
      return {
        unitLevel: baseUnit.level,
        unitName: baseUnit.name,
        unitBaseQty: 1,
        qtyInUnit: parsed.qty,
        qtyBase: parsed.qty,
        usedDefaultQty: false,
        flags: [],
        note: null,
      };
    }
    // Non-splittable product (e.g. a bottle): cannot sell individual base units unless divisible
    if (fallbackUnit && fallbackUnit.baseQty > 1 && parsed.qty % fallbackUnit.baseQty !== 0) {
      return {
        unitLevel: fallbackUnit.level,
        unitName: fallbackUnit.name,
        unitBaseQty: fallbackUnit.baseQty,
        qtyInUnit: null,
        qtyBase: null,
        usedDefaultQty: false,
        flags: ['non_splittable'],
        note: `${product.brandName} cannot be split into ${String(parsed.qty)} single units. Choose whole ${fallbackUnit.name.toLowerCase().replace(/blister/g, 'strip')}s.`,
      };
    }
    return {
      unitLevel: fallbackUnit?.level ?? null,
      unitName: fallbackUnit?.name ?? null,
      unitBaseQty: fallbackUnit?.baseQty ?? 1,
      qtyInUnit: fallbackUnit ? Math.round(parsed.qty / fallbackUnit.baseQty) : parsed.qty,
      qtyBase: parsed.qty,
      usedDefaultQty: false,
      flags: [],
      note: null,
    };
  }

  // Spoken quantity WITH a unit word
  if (parsed.unitKind !== null) {
    const found = findUnitForSpokenKind(product.units, parsed.unitKind);
    if (found.nonSplittable) {
      return {
        unitLevel: fallbackUnit?.level ?? null,
        unitName: fallbackUnit?.name ?? null,
        unitBaseQty: fallbackUnit?.baseQty ?? 1,
        qtyInUnit: null,
        qtyBase: null,
        usedDefaultQty: false,
        flags: ['non_splittable'],
        note: `${product.brandName} cannot be split into ${parsed.unitKind}s. Choose a whole unit.`,
      };
    }
    if (!found.unit) {
      return {
        unitLevel: null,
        unitName: null,
        unitBaseQty: fallbackUnit?.baseQty ?? 1,
        qtyInUnit: null,
        qtyBase: null,
        usedDefaultQty: false,
        flags: ['unit_unavailable'],
        note: `${product.brandName} is not sold by the ${parsed.unitKind}. Pick a unit below.`,
      };
    }
    return {
      unitLevel: found.unit.level,
      unitName: found.unit.name,
      unitBaseQty: found.unit.baseQty,
      qtyInUnit: parsed.qty,
      qtyBase: parsed.qty * found.unit.baseQty,
      usedDefaultQty: false,
      flags: [],
      note: null,
    };
  }

  // Spoken quantity with NO unit word -> the unit this till learned for a bare count, else the
  // product's default sale unit (ADR-032).
  const learnedUnit = learnedBareUnitLevel
    ? product.units.find((unit) => unit.level === learnedBareUnitLevel)
    : undefined;
  const u =
    learnedUnit && canSellUnitAlone(learnedUnit, product.units) ? learnedUnit : fallbackUnit;
  if (!u) {
    return {
      unitLevel: null,
      unitName: null,
      unitBaseQty: 1,
      qtyInUnit: parsed.qty,
      qtyBase: parsed.qty,
      usedDefaultQty: false,
      flags: ['unit_unavailable'],
      note: 'No sale unit configured on this product.',
    };
  }

  return {
    unitLevel: u.level,
    unitName: u.name,
    unitBaseQty: u.baseQty,
    qtyInUnit: parsed.qty,
    qtyBase: parsed.qty * u.baseQty,
    usedDefaultQty: false,
    flags: [],
    note: null,
  };
}

/**
 * Formats the working explanation shown on the Confirm screen:
 * e.g. "1 x 3 x 7 = 21 tablets = 2 strips + 1 tablet" or "2 strips = 20 tablets".
 */
export function buildWorkingText(
  parsed: ParsedVoiceLine,
  product: VoiceMatchProduct | null,
  qty: ResolvedSpokenQuantity,
): string | null {
  if (!product || qty.qtyBase === null) return null;
  const breakdown = formatBaseUnitBreakdown(qty.qtyBase, product.units);

  if (parsed.regimen) {
    const r = parsed.regimen;
    const baseU = product.units.find((u) => u.baseQty === 1);
    const singular = baseU
      ? cleanUnitWord(baseU.level, baseU.name)
      : cleanUnitWord(product.dosageForm, 'unit');
    const unitWord = r.suggestedBaseQty === 1 ? singular : pluraliseUnit(singular);
    const formula = `${String(r.dosePerAdmin)} x ${String(r.timesPerDay)} x ${String(r.days)} = ${String(r.suggestedBaseQty)} ${unitWord}`;
    if (breakdown && breakdown !== `${String(r.suggestedBaseQty)} ${unitWord}`) {
      return `${formula} = ${breakdown}`;
    }
    return formula;
  }

  if (qty.qtyInUnit !== null && qty.unitName) {
    const unitLabel =
      qty.qtyInUnit === 1
        ? qty.unitName
            .replace(/blister/gi, 'strip')
            .replace(/s$/i, '')
            .toLowerCase()
        : qty.unitName
              .toLowerCase()
              .replace(/blister/g, 'strip')
              .endsWith('s')
          ? qty.unitName.toLowerCase().replace(/blister/g, 'strip')
          : `${qty.unitName.toLowerCase().replace(/blister/g, 'strip')}s`;
    if (qty.unitBaseQty > 1) {
      return `${String(qty.qtyInUnit)} ${unitLabel} = ${String(qty.qtyBase)} base units`;
    }
    if (breakdown && breakdown !== `${String(qty.qtyInUnit)} ${unitLabel}`) {
      return `${String(qty.qtyInUnit)} ${unitLabel} = ${breakdown}`;
    }
    return `${String(qty.qtyInUnit)} ${unitLabel}`;
  }

  return breakdown || null;
}

const identity = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Equal single strengths written in another mass unit ("1 g" and 1000 mg).
const MCG_PER: Readonly<Record<string, number>> = { mcg: 1, mg: 1000, g: 1_000_000, gm: 1_000_000 };
function massInMcg(value: string, unit = ''): number | null {
  const m = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(value + unit);
  const per = m?.[2] ? MCG_PER[m[2]] : undefined;
  return m && per ? Math.round(Number(m[1]) * per * 1000) / 1000 : null;
}

export function voiceStrengthMatches(line: ParsedVoiceLine, product: VoiceMatchProduct): boolean {
  if (!line.strengthHint) return true;
  const normalized = (s: string) =>
    s
      .toLowerCase()
      .replace(/\s+/g, '')
      .replace(/(?:ug|µg|μg)/g, 'mcg');
  const heard = normalized(line.strengthHint);
  const value = normalized(product.strengthValue);
  const unit = normalized(product.strengthUnit);
  if (!value) return false;
  if (heard === value + unit || (heard === value && /^\d+(?:\.\d+)?$/.test(heard))) return true;
  const heardMass = massInMcg(heard);
  // A concentration is never equivalent to a single mass.
  const productMass = massInMcg(value, unit);
  return heardMass !== null && productMass !== null && heardMass === productMass;
}

// Register names often carry the product's own form and strength ("Agosprin Tablets",
// "Montelair 10MG Tablet"). Drop only words that repeat this product's own dosage form
// or strength, never a qualifier such as Extra, Plus, Forte or SR.
const FORM_WORDS: readonly (readonly [RegExp, readonly string[]])[] = [
  [/tablet|caplet/, ['tab', 'tabs', 'tablet', 'tablets', 'caplet', 'caplets']],
  [/capsule/, ['cap', 'caps', 'capsule', 'capsules']],
  [/syrup|suspension|solution|elixir/, ['syrup', 'syr', 'suspension', 'susp', 'solution']],
  [/cream/, ['cream']],
  [/ointment/, ['ointment', 'oint']],
  [/gel/, ['gel']],
  [/injection/, ['injection', 'inj']],
];
function brandCore(product: VoiceMatchProduct): string {
  const form = product.dosageForm.toLowerCase();
  const formWords = new Set(FORM_WORDS.filter(([re]) => re.test(form)).flatMap(([, w]) => w));
  const value = product.strengthValue.toLowerCase().replace(/\s+/g, '');
  const unit = product.strengthUnit.toLowerCase().replace(/\s+/g, '');
  const words = identity(product.brandName).split(' ');
  const kept: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? '';
    if (formWords.has(w)) continue;
    if (/^\d+(?:\.\d+)?$/.test(value) && (w === value + unit || w === value)) {
      if (w === value && words[i + 1] === unit) i += 1;
      continue;
    }
    kept.push(w);
  }
  return kept.join(' ');
}

// Tablets and capsules are both counts and explicit form requests. A stale
// unit name in the register must not override a conflicting dosage form.
export function voiceFormMatches(line: ParsedVoiceLine, product: VoiceMatchProduct): boolean {
  if (line.unitKind === 'tablet') return /\b(?:tab|tablet|caplet)s?\b/i.test(product.dosageForm);
  if (line.unitKind === 'capsule') return /\b(?:cap|capsule)s?\b/i.test(product.dosageForm);
  return true;
}

const compact = (name: string) => name.replace(/ /g, '');

function sameVoiceName(query: string, product: VoiceMatchProduct): boolean {
  if (!query) return false;
  const q = compact(query);
  // Words may be split or joined differently ("levo cetirizine" for Levocetirizine).
  return [identity(product.brandName), brandCore(product), identity(product.genericName)].some(
    (name) => !!name && compact(name) === q,
  );
}

/** A longer brand that starts with every heard word ("Panadol" -> "Panadol Advance"). */
function brandFamily(query: string, product: VoiceMatchProduct): boolean {
  if (!query) return false;
  const heard = query.split(' ');
  const words = brandCore(product).split(' ');
  return words.length > heard.length && heard.every((w, i) => words[i] === w);
}

function soundsLikeName(query: string, product: VoiceMatchProduct): boolean {
  const core = brandCore(product);
  return (
    soundsLike(query, core) ||
    soundsLikeStart(query, core) ||
    soundsLike(query, product.genericName)
  );
}

/** How the heard name relates to this product's name, or null when it doesn't. */
export function voiceNameRelation(
  line: ParsedVoiceLine,
  product: VoiceMatchProduct,
): VoiceNameRelation | null {
  const query = identity(line.productPhrase);
  if (sameVoiceName(query, product)) return 'exact';
  if (brandFamily(query, product)) return 'family';
  return query && soundsLikeName(query, product) ? 'sounds_like' : null;
}

export function exactVoiceIdentity(line: ParsedVoiceLine, product: VoiceMatchProduct): boolean {
  return (
    sameVoiceName(identity(line.productPhrase), product) &&
    voiceFormMatches(line, product) &&
    voiceStrengthMatches(line, product)
  );
}

const names = (p: VoiceMatchProduct) => [p.brandName, p.genericName];

/** A listed sound-alike name swapped for another member of its group ("Levocin" -> Levozin). */
function listedSoundAlikeSwap(line: ParsedVoiceLine, product: VoiceMatchProduct): boolean {
  return !!detectSoundAlike(line.productPhrase, names(product));
}

/**
 * Spoken directions may carry over to the product when its name is the heard name, a brand
 * of that name ("Panadol" -> "Panadol Advance", Edwin 19 Dec 2026) or a close-sounding name,
 * and strength and form agree. Never to a different member of a listed sound-alike group.
 */
export function voiceDirectionsCarryOver(
  line: ParsedVoiceLine,
  product: VoiceMatchProduct,
): boolean {
  const relation = voiceNameRelation(line, product);
  return (
    relation !== null &&
    voiceFormMatches(line, product) &&
    voiceStrengthMatches(line, product) &&
    (relation === 'exact' || !listedSoundAlikeSwap(line, product))
  );
}

/** Same generic, strength and form: interchangeable brands, so no warning between them. */
export function equivalentVoiceProducts(a: VoiceMatchProduct, b: VoiceMatchProduct): boolean {
  const strength = (p: VoiceMatchProduct) =>
    massInMcg(
      p.strengthValue.toLowerCase().replace(/\s+/g, ''),
      p.strengthUnit.toLowerCase().replace(/\s+/g, ''),
    ) ?? (p.strengthValue + p.strengthUnit).toLowerCase().replace(/\s+/g, '');
  const form = (p: VoiceMatchProduct) =>
    FORM_WORDS.findIndex(([re]) => re.test(p.dosageForm.toLowerCase()));
  return (
    !!identity(a.genericName) &&
    identity(a.genericName) === identity(b.genericName) &&
    strength(a) === strength(b) &&
    (form(a) === -1 ? identity(a.dosageForm) === identity(b.dosageForm) : form(a) === form(b))
  );
}

/**
 * Matches one parsed voice line against search hits from the Sell screen's search engine.
 * - Filters to active products with sellable stock today.
 * - Names are matched exactly first, then as a longer brand of the heard name, then by sound.
 * - The most likely compatible product is always preselected (Edwin's decision). Close or
 *   similar competing names, misheard names and learned picks are advisory: amber, not blocking.
 * - Interchangeable brands (same generic, strength and form) never warn about each other.
 * - No match can bypass strength and form checks.
 */
export function resolveVoiceLineMatch(params: {
  parsed: ParsedVoiceLine;
  hits: readonly VoiceSearchHit[];
  productsById: ReadonlyMap<string, VoiceMatchProduct>;
  /** Ignored since Voice sale stopped requiring NDA numbers; kept for older callers. */
  ndaRegistered?: ReadonlySet<string> | null;
  dutyScope?: Parameters<typeof isPomRegClass>[1];
  defaultUnitChoice?: 'strip' | 'pack' | 'single';
  /** Optional phonetic matches, ordered by likelihood after scored search results. */
  soundsLikeIds?: readonly string[];
  /** Products this till chose before for the same heard name, most chosen first. */
  learnedIds?: readonly string[];
  /** Every product in the catalogue, eligible or not, to explain an empty line. */
  allProductsById?: ReadonlyMap<string, VoiceMatchProduct>;
  /** Unit level this till learned for a bare count of a product. */
  learnedBareUnit?: (productId: string) => string | null;
}): VoiceMatchedLine {
  const { parsed, productsById, defaultUnitChoice = 'strip' } = params;
  const suggested = new Set(params.soundsLikeIds ?? []);
  const learnedOrder = [...new Set(params.learnedIds ?? [])];
  const learnedSet = new Set(learnedOrder);
  const hits = [
    ...params.hits,
    ...[...suggested, ...learnedOrder].map((productId) => ({ productId, score: 0 })),
  ];

  type Eligible = Omit<VoiceMatchedCandidate, 'rank'>;
  const eligible: Eligible[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.productId)) continue;
    const prod = productsById.get(hit.productId);
    if (!prod || !isEligibleVoiceProduct(prod)) continue;
    seen.add(hit.productId);
    eligible.push({
      product: prod,
      score: hit.score,
      rxOnly: isPomRegClass(prod.regClass, params.dutyScope),
    });
  }

  const flags = new Set<VoiceSaleFlag>(parsed.flags);

  // Sell can return unrelated hits on a shared strength or synonym. Compare
  // candidates within this medicine only, before truncating the dropdown.
  eligible.sort((a, b) => b.score - a.score);
  const query = identity(parsed.productPhrase);
  let exact = eligible.filter((c) => sameVoiceName(query, c.product));
  let family = exact.length ? [] : eligible.filter((c) => brandFamily(query, c.product));
  if (query && !exact.length && !family.length) {
    // The search keeps only its best hits. A stocked product with the heard name must not
    // be missed because other products ranked higher.
    const extra: Eligible[] = [];
    for (const prod of productsById.values()) {
      if (seen.has(prod.id) || !isEligibleVoiceProduct(prod)) continue;
      if (sameVoiceName(query, prod) || brandFamily(query, prod)) {
        extra.push({
          product: prod,
          score: 0,
          rxOnly: isPomRegClass(prod.regClass, params.dutyScope),
        });
      }
    }
    eligible.push(...extra);
    exact = extra.filter((c) => sameVoiceName(query, c.product));
    family = exact.length ? [] : extra.filter((c) => brandFamily(query, c.product));
  }
  const named = exact.length ? exact : family;
  const kind: VoiceNameRelation | null = exact.length
    ? 'exact'
    : family.length
      ? 'family'
      : query
        ? 'sounds_like'
        : null;
  const compatible = (c: Eligible) =>
    voiceStrengthMatches(parsed, c.product) && voiceFormMatches(parsed, c.product);
  const phonetic = (c: Eligible) =>
    suggested.has(c.product.id) || (!!query && soundsLikeName(query, c.product));
  // Earlier choices for this heard name come first, then the name matches.
  const learnedMatches = eligible
    .filter((c) => learnedSet.has(c.product.id))
    .sort((a, b) => learnedOrder.indexOf(a.product.id) - learnedOrder.indexOf(b.product.id));
  // A whole name that sounds like what was heard comes before the start of a longer name.
  const closeness = (c: Eligible) =>
    Math.max(
      soundScore(query, brandCore(c.product)),
      soundScore(query, c.product.genericName),
      suggested.has(c.product.id) ? 1 : 0,
    );
  const nameMatches = named.length
    ? named
    : eligible
        .filter(phonetic)
        .map((c, order) => ({ c, order, close: closeness(c) }))
        .sort((a, b) => b.close - a.close || a.order - b.order)
        .map(({ c }) => c);
  const matches = [...learnedMatches, ...nameMatches.filter((c) => !learnedSet.has(c.product.id))];
  const valid = matches.filter(compatible);
  const best = valid[0];
  // The search index also ranks spelling variants. Keep its order, but admit
  // a different name only if it actually competes with this medicine.
  const choices = best
    ? [
        ...valid,
        ...eligible.filter((c) => {
          if (valid.includes(c)) return false;
          if (!named.length || !compatible(c)) return false;
          return (
            phonetic(c) ||
            (c.score >= best.score * CLOSE_MATCH_RATIO &&
              !!detectSoundAlike(parsed.productPhrase, names(c.product)))
          );
        }),
      ]
    : matches;
  const autoPicked = best ? choices[0] : undefined;
  const learned = !!autoPicked && learnedSet.has(autoPicked.product.id);
  const pickedRelation: VoiceNameRelation | null = autoPicked
    ? (voiceNameRelation(parsed, autoPicked.product) ?? (learned ? 'sounds_like' : kind))
    : null;
  // Interchangeable brands are a free choice in the dropdown, never a warning.
  const rival = autoPicked
    ? choices.slice(1).find((c) => !equivalentVoiceProducts(c.product, autoPicked.product))
    : undefined;
  let soundAlikeLabel: string | null = null;
  if (autoPicked && pickedRelation === 'sounds_like') {
    // A misheard name is always checked, with or without a competing product.
    flags.add('sound_alike');
    soundAlikeLabel =
      detectSoundAlike(parsed.productPhrase, names(autoPicked.product))?.label ??
      (rival
        ? (detectSoundAlike(names(autoPicked.product).join(' '), names(rival.product))?.label ??
          null)
        : null);
  } else if (autoPicked && learned && pickedRelation !== 'exact') {
    flags.add('sound_alike');
  }
  if (autoPicked && rival) {
    const close = rival.score >= autoPicked.score * CLOSE_MATCH_RATIO;
    // Compare the two actual names. A transcription like "Alorid" may not
    // spell either of the two stocked names exactly.
    const pair = detectSoundAlike(names(autoPicked.product).join(' '), names(rival.product));
    if (pair || !named.includes(rival)) {
      soundAlikeLabel ??= pair?.label ?? null;
      flags.add('sound_alike');
    }
    // An unspecified brand of a family ("Panadol" with Advance and Extra) is always checked.
    if (close || pickedRelation === 'family') flags.add('close_match');
  }

  const selectedProduct = autoPicked?.product ?? null;
  const selectedRank = autoPicked ? 1 : null;

  if (autoPicked?.rxOnly) flags.add('rx_only');

  const quantity = resolveSpokenQuantity(
    parsed,
    choices[0]?.product ?? null,
    defaultUnitChoice,
    choices[0] ? (params.learnedBareUnit?.(choices[0].product.id) ?? null) : null,
  );
  for (const f of quantity.flags) flags.add(f);

  const workingText = buildWorkingText(parsed, choices[0]?.product ?? null, quantity);

  const blockingFlags: readonly VoiceSaleFlag[] = [
    'no_quantity',
    'context_child',
    'context_pregnant',
    'context_breastfeeding',
    'context_elderly',
    'duration_without_regimen',
    'fraction_not_allowed',
    'unit_unavailable',
    'non_splittable',
  ];
  const needsAttention =
    selectedProduct === null ||
    (!!parsed.regimen && !voiceDirectionsCarryOver(parsed, selectedProduct)) ||
    quantity.qtyBase === null ||
    blockingFlags.some((f) => flags.has(f));

  return {
    parsed,
    // A correct product outside the first three hits must still be offered as a quick choice.
    candidates: choices
      .slice(0, 3)
      .map((candidate, index) => ({ ...candidate, rank: (index + 1) as 1 | 2 | 3 })),
    selectedProduct,
    selectedRank,
    quantity,
    soundAlikeLabel,
    workingText,
    flags: [...flags],
    needsAttention,
    matchKind: pickedRelation,
    learned,
    rivalProductId: rival?.product.id ?? null,
    missingReason: choices.length ? null : explainMissing(parsed, params.allProductsById, hits),
  };
}

/** The real reason no product was offered, so the dispenser isn't told "not in stock" wrongly. */
function explainMissing(
  parsed: ParsedVoiceLine,
  all: ReadonlyMap<string, VoiceMatchProduct> | undefined,
  hits: readonly VoiceSearchHit[],
): VoiceMissingReason {
  const query = identity(parsed.productPhrase);
  if (!all || !query) return { kind: 'not_found' };
  // The ordinary search ranks the catalogue; fall back to every product for exact names.
  const pool = [
    ...hits.map((h) => all.get(h.productId)).filter((p): p is VoiceMatchProduct => !!p),
    ...all.values(),
  ];
  const named =
    pool.find((p) => sameVoiceName(query, p)) ??
    pool.find((p) => brandFamily(query, p)) ??
    hits
      .map((h) => all.get(h.productId))
      .find((p): p is VoiceMatchProduct => !!p && soundsLikeName(query, p));
  if (!named) return { kind: 'not_found' };
  if (named.active === false) return { kind: 'switched_off', brandName: named.brandName };
  if (named.totalSellableBase <= 0) return { kind: 'out_of_stock', brandName: named.brandName };
  return { kind: 'not_a_match', brandName: named.brandName };
}

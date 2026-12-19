import {
  exactVoiceIdentity,
  voiceStrengthMatches,
  voiceFormMatches,
  type ParsedVoiceLine,
  type VoiceMatchProduct,
  type VoiceMatchedLine,
} from '@dawa/core/voice-sale';

export function displayUnit(name: string) {
  return name.replace(/blister/gi, 'strip');
}

export function canSellUnitAlone(
  unit: { baseQty: number; splittable: boolean },
  all: readonly { baseQty: number; splittable: boolean }[],
): boolean {
  return all.every(
    (l) => !(l.baseQty > unit.baseQty && !l.splittable && l.baseQty % unit.baseQty === 0),
  );
}

export interface ConfirmRowState {
  rowId: string;
  matched: VoiceMatchedLine;
  selectedProductId: string | null;
  selectedRank: 1 | 2 | 3 | null;
  productChanged: boolean;
  unitLevel: string | null;
  qtyText: string;
  qtyChanged: boolean;
  /** Dispenser ticked to accept default 1 strip when no quantity was heard. */
  defaultQtyConfirmed: boolean;
  /** Dispenser ticked to acknowledge patient context flag (child, pregnant, elderly, etc.). */
  contextChecked: boolean;
  /** Compact inline manual search query for swapping product. */
  manualSearchOpen: boolean;
  manualSearchQuery: string;
  searchId: number | null;
  manualSearchHits: VoiceMatchProduct[];
}

export function rowSelectedProduct(
  row: ConfirmRowState,
  productsById: ReadonlyMap<string, VoiceMatchProduct>,
): VoiceMatchProduct | null {
  return row.selectedProductId ? (productsById.get(row.selectedProductId) ?? null) : null;
}

export function rowParsedQty(row: ConfirmRowState): number | null {
  const trimmed = row.qtyText.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export function rowSelectedUnit(row: ConfirmRowState, prod: VoiceMatchProduct | null) {
  if (!prod || !row.unitLevel) return null;
  const found = prod.units.find((u) => u.level === row.unitLevel) ?? null;
  if (!found) return null;
  return canSellUnitAlone(found, prod.units) ? found : null;
}

export function rowNeedsContextTick(parsed: ParsedVoiceLine): boolean {
  return (
    parsed.contextKinds.length > 0 ||
    (parsed.flags.includes('duration_without_regimen') && parsed.qty !== null)
  );
}

/** Directions cannot be transferred to a different medicine. */
export function conflictsWithOrder(row: ConfirmRowState, prod: VoiceMatchProduct): boolean {
  const parsed = row.matched.parsed;
  return (
    !voiceFormMatches(parsed, prod) ||
    !voiceStrengthMatches(parsed, prod) ||
    (!!parsed.regimen && !exactVoiceIdentity(parsed, prod))
  );
}

// Only blocking checks belong here. A match advisory never disables Add.
export function rowProblem(row: ConfirmRowState, prod: VoiceMatchProduct | null): string | null {
  const { parsed, candidates, quantity } = row.matched;
  const strengthConflict =
    parsed.strengthHint &&
    (prod
      ? !voiceStrengthMatches(parsed, prod)
      : candidates.length > 0 && candidates.every((c) => !voiceStrengthMatches(parsed, c.product)));
  if (row.manualSearchQuery.trim()) {
    if (row.searchId !== null) return 'Searching stock…';
    return row.manualSearchHits.length ? 'Choose a search result' : 'No matching product';
  }
  if (strengthConflict) return `Heard ${parsed.strengthHint} · strength differs`;
  if (!prod) {
    if (!parsed.productPhrase) return 'Choose a medicine';
    if (!candidates.length) return `${parsed.productPhrase} isn't in your stock`;
    if (candidates.every((c) => !voiceFormMatches(parsed, c.product)))
      return 'Check the dosage form';
    return candidates.length === 1
      ? `Confirm ${parsed.productPhrase}`
      : `Choose which ${parsed.productPhrase}`;
  }
  if (!voiceFormMatches(parsed, prod)) return 'Dosage form does not match';
  if (conflictsWithOrder(row, prod)) return 'Strength or directions do not match';
  const unit = rowSelectedUnit(row, prod);
  if (!unit) return 'Choose a sale unit';
  const qty = rowParsedQty(row);
  if (qty === null) return row.qtyText ? 'Enter a whole quantity' : 'Say how many';
  const total = qty * unit.baseQty;
  if (total > prod.totalSellableBase) return 'Insufficient stock';
  if (total > 1_000_000) return 'Check the quantity';
  if (parsed.regimen && total !== quantity.qtyBase) return 'Check the regimen total';
  if (quantity.usedDefaultQty && !row.defaultQtyConfirmed && !row.qtyChanged) return 'Say how many';
  if (rowNeedsContextTick(parsed) && !row.contextChecked)
    return parsed.contextKinds.length ? 'Check patient details' : 'Check the duration';
  return null;
}

export function buildRowFromMatch(matched: VoiceMatchedLine): ConfirmRowState {
  const selectedProductId = matched.selectedProduct?.id ?? null;
  const unitLevel = matched.quantity.unitLevel;
  const qtyText =
    !matched.quantity.usedDefaultQty && matched.quantity.qtyInUnit !== null
      ? String(matched.quantity.qtyInUnit)
      : '';
  return {
    rowId: `vrow-${String(matched.parsed.index)}`,
    matched,
    selectedProductId,
    selectedRank: matched.selectedRank,
    productChanged: false,
    unitLevel,
    qtyText,
    qtyChanged: false,
    defaultQtyConfirmed: !matched.quantity.usedDefaultQty,
    contextChecked: !rowNeedsContextTick(matched.parsed),
    manualSearchOpen: false,
    manualSearchQuery: '',
    searchId: null,
    manualSearchHits: [],
  };
}

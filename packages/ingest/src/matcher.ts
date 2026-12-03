import { formFromText, ndaEntryLabel, rankCandidates, type NdaEntry } from '@dawa/core/reference';
import { normalizeDescriptionKey, normalizeStrength } from './normalizers.js';
import type { ReferenceSuggestion } from './types.js';

export interface MatchableProduct {
  id: string;
  brandName: string;
  genericName?: string | null;
  strength?: string | null;
  dosageForm?: string | null;
  barcodes: readonly string[];
  units: readonly Array<{ level: string; baseQty: number; name: string }>[number][];
}

export interface LearnedSupplierAlias {
  supplierId: string;
  supplierCode?: string | null;
  normalizedDescription: string;
  productId: string;
  unitLevel: string;
}

export interface ProductMatchCandidate {
  productId: string;
  unitLevel: string;
  score: number; // 0..1
  source: 'alias' | 'gtin' | 'fuzzy';
  reason: string;
}

export interface ProductMatchResult {
  /** A catalogue product (alias, GTIN or confident fuzzy hit). NEVER from the reference lists. */
  bestMatch: ProductMatchCandidate | null;
  candidates: ProductMatchCandidate[];
  /**
   * NDA-register and non-drug-list suggestions for a line the catalogue could not settle. The clerk
   * picks one (or none): nothing here creates a product or matches a line by itself.
   */
  suggestions: ReferenceSuggestion[];
}

/** The offline reference data the reader may suggest from (P1b dictionaries). */
export interface ReferenceData {
  ndaEntries: readonly NdaEntry[];
  /** At most this many suggestions (default 5). */
  limit?: number;
}

/**
 * A catalogue fuzzy match at or above this score is final and hides the reference suggestions;
 * below it, the suggestions are shown after it ("did you mean ...").
 */
const CATALOGUE_CONFIDENT_SCORE = 0.8;

const FORM_SYNONYMS: Record<string, string> = {
  tab: 'tablet',
  tabs: 'tablet',
  tablet: 'tablet',
  tablets: 'tablet',
  cap: 'capsule',
  caps: 'capsule',
  capsule: 'capsule',
  capsules: 'capsule',
  syr: 'syrup',
  syrup: 'syrup',
  susp: 'suspension',
  suspension: 'suspension',
  inj: 'injection',
  injection: 'injection',
  amp: 'injection',
  vial: 'injection',
  cream: 'cream',
  oint: 'ointment',
  ointment: 'ointment',
  drops: 'drops',
  gel: 'gel',
  sachet: 'sachet',
  sachets: 'sachet',
  infusion: 'infusion',
  iv: 'infusion',
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function detectDosageForm(text: string): string | null {
  for (const tok of tokenize(text)) {
    const mapped = FORM_SYNONYMS[tok];
    if (mapped) return mapped;
  }
  return null;
}

function pickUnitLevelForPack(product: MatchableProduct, packBaseQty: number): string {
  const exact = product.units.find((u) => u.baseQty === packBaseQty);
  if (exact) return exact.level;
  const sorted = [...product.units].sort((a, b) => b.baseQty - a.baseQty);
  return sorted[0]?.level ?? 'unit';
}

function tokenJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) {
      overlap++;
    } else {
      // Allow prefix match for abbreviations like "amox" -> "amoxicillin"
      for (const bTok of setB) {
        if (tok.length >= 4 && bTok.length >= 4 && (bTok.startsWith(tok) || tok.startsWith(bTok))) {
          overlap += 0.85;
          break;
        }
      }
    }
  }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : Math.min(1, overlap / union);
}

/**
 * Matches a single draft invoice line to a catalogue product in PLAN §5.3 priority order:
 * 1. Learned supplier item code or normalized description alias (exact)
 * 2. GTIN / barcode (exact)
 * 3. Fuzzy match: token similarity with EXACT strength match required when present + form check
 * 4. Top 5 candidates returned for "Ask once" UI confirmation
 */
export function matchInvoiceLine(params: {
  supplierId?: string | null;
  supplierCode?: string | null;
  gtin?: string | null;
  description: string;
  packBaseQty: number;
  catalogue: readonly MatchableProduct[];
  aliases: readonly LearnedSupplierAlias[];
  /** Reader improvement 2c: when given, unsettled lines also get NDA / non-drug suggestions. */
  reference?: ReferenceData | undefined;
}): ProductMatchResult {
  const { supplierId, supplierCode, gtin, description, packBaseQty, catalogue, aliases } = params;
  const productById = new Map(catalogue.map((p) => [p.id, p]));
  const descKey = normalizeDescriptionKey(description);

  // 1. Learned supplier alias (by supplier code first, then normalized description)
  if (supplierId) {
    const byCode = supplierCode
      ? aliases.find(
          (a) =>
            a.supplierId === supplierId &&
            a.supplierCode &&
            a.supplierCode.trim().toLowerCase() === supplierCode.trim().toLowerCase(),
        )
      : undefined;
    const byDesc = aliases.find(
      (a) => a.supplierId === supplierId && a.normalizedDescription === descKey,
    );
    const aliasHit = byCode ?? byDesc;
    if (aliasHit && productById.has(aliasHit.productId)) {
      const candidate: ProductMatchCandidate = {
        productId: aliasHit.productId,
        unitLevel: aliasHit.unitLevel,
        score: 1,
        source: 'alias',
        reason: byCode ? 'Exact learned supplier code alias' : 'Exact learned description alias',
      };
      return { bestMatch: candidate, candidates: [candidate], suggestions: [] };
    }
  }

  // 2. GTIN / barcode exact match
  if (gtin) {
    const cleanGtin = gtin.trim();
    const gtin13 =
      cleanGtin.length === 14 && cleanGtin.startsWith('0') ? cleanGtin.slice(1) : cleanGtin;
    const hit = catalogue.find((p) => p.barcodes.some((b) => b === cleanGtin || b === gtin13));
    if (hit) {
      const candidate: ProductMatchCandidate = {
        productId: hit.id,
        unitLevel: pickUnitLevelForPack(hit, packBaseQty),
        score: 1,
        source: 'gtin',
        reason: `Exact GTIN/barcode match (${cleanGtin})`,
      };
      return { bestMatch: candidate, candidates: [candidate], suggestions: [] };
    }
  }

  // 3. Fuzzy match: token similarity + exact strength match required + dosage form compatibility
  const lineStrength = normalizeStrength(description);
  const lineForm = detectDosageForm(description);
  const lineTokens = tokenize(description).filter(
    (t) => !(t in FORM_SYNONYMS) && normalizeStrength(t) === null,
  );

  const scored: ProductMatchCandidate[] = [];
  for (const prod of catalogue) {
    const prodStrength = prod.strength
      ? normalizeStrength(prod.strength)
      : normalizeStrength(`${prod.brandName} ${prod.genericName ?? ''}`);

    // PLAN §5.3: exact strength match required when both specify strength
    if (lineStrength && prodStrength && lineStrength !== prodStrength) {
      continue;
    }

    const prodForm = prod.dosageForm
      ? (FORM_SYNONYMS[prod.dosageForm.toLowerCase()] ?? prod.dosageForm.toLowerCase())
      : detectDosageForm(`${prod.brandName} ${prod.genericName ?? ''}`);

    // Incompatible dosage forms (e.g. tablet vs syrup) should not auto-match
    if (lineForm && prodForm && lineForm !== prodForm) {
      continue;
    }

    const brandTokens = tokenize(prod.brandName).filter(
      (t) => !(t in FORM_SYNONYMS) && normalizeStrength(t) === null,
    );
    const genericTokens = prod.genericName
      ? tokenize(prod.genericName).filter(
          (t) => !(t in FORM_SYNONYMS) && normalizeStrength(t) === null,
        )
      : [];
    const combinedTokens = [...brandTokens, ...genericTokens];

    const sim = Math.max(
      tokenJaccard(lineTokens, brandTokens),
      genericTokens.length > 0 ? tokenJaccard(lineTokens, genericTokens) : 0,
      tokenJaccard(lineTokens, combinedTokens),
    );
    if (sim <= 0) continue;

    let score = sim * 0.7;
    if (lineStrength && prodStrength && lineStrength === prodStrength) score += 0.2;
    if (lineForm && prodForm && lineForm === prodForm) score += 0.1;
    score = Math.min(0.99, Number(score.toFixed(3)));

    scored.push({
      productId: prod.id,
      unitLevel: pickUnitLevelForPack(prod, packBaseQty),
      score,
      source: 'fuzzy',
      reason: `Fuzzy match (${Math.round(score * 100)}%)`,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.productId.localeCompare(b.productId));
  const top5 = scored.slice(0, 5);
  const top = top5[0] ?? null;

  const bestMatch = top && top.score >= 0.55 ? top : null;
  const settled = bestMatch !== null && bestMatch.score >= CATALOGUE_CONFIDENT_SCORE;
  return {
    bestMatch,
    candidates: top5,
    suggestions: !params.reference || settled ? [] : referenceSuggestions(params, params.reference),
  };
}

/** NDA register first (consumable-looking lines get the non-drug list instead), as `rankCandidates` does. */
function referenceSuggestions(
  params: { description: string; packBaseQty: number },
  reference: ReferenceData,
): ReferenceSuggestion[] {
  const ranked = rankCandidates(
    params.description,
    reference.ndaEntries,
    {
      strength: params.description,
      form: formFromText(params.description),
      packBaseQty: params.packBaseQty > 1 ? params.packBaseQty : null,
    },
    { limit: reference.limit ?? 5 },
  );
  return ranked.map((c) =>
    c.source === 'nda'
      ? { source: 'nda', refId: c.entry.nda, label: ndaEntryLabel(c.entry), score: c.score }
      : { source: 'non_drug', refId: c.item.id, label: c.item.name, score: c.score },
  );
}

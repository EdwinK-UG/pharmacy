import {
  MAX_MATCH_CANDIDATES,
  MAX_MATCH_LINES,
  type CloudMatchLine,
  type CloudMatchPick,
} from '@dawa/cloud-reading';
import {
  matchInvoiceLine,
  type DraftInvoiceLine,
  type LearnedSupplierAlias,
  type MatchableProduct,
} from '@dawa/ingest';

/**
 * Cloud reading Max, step 3 (ADR-040), on the till: which lines to ask about, what is sent, and how
 * the answer lands on the receiving screen. The pharmacy's own product search shortlists up to five
 * of its products for each line; only their names, strength, form and pack sizes leave the till
 * (never a price, a stock level or a patient). The cloud picks one of them or none, and staff still
 * confirm every line: nothing is saved by this.
 */

/** A fuzzy match at or above this score is already settled and is not asked about. */
export const SETTLED_FUZZY_SCORE = 0.8;

/** Letters only, lower case, without strengths, units and pack words: what a name is spelt as. */
function nameKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\d+([.,]\d+)?\s*(mg|mcg|g|ml|iu|%|s)?\b/g, ' ')
    .replace(
      /\b(tabs?|tablets?|caps?|capsules?|syrup|susp|suspension|inj|injection|cream|oint|ointment|x|pack|box|strip|bottle)\b/g,
      ' ',
    )
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const word of s.split(' ')) {
    if (word.length < 3) continue;
    const w = ` ${word} `;
    for (let i = 0; i + 3 <= w.length; i++) out.add(w.slice(i, i + 3));
  }
  return out;
}

/** How alike two names are spelt (0..1), so a misspelt "AMOXYCILIN" still finds "Amoxicillin". */
export function spellingScore(a: string, b: string): number {
  return dice(trigrams(nameKey(a)), trigrams(nameKey(b)));
}

function dice(ta: ReadonlySet<string>, tb: ReadonlySet<string>): number {
  if (ta.size === 0 || tb.size === 0) return 0;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return (2 * both) / (ta.size + tb.size);
}

/** Below this spelling score a product is not offered as a candidate. */
const MIN_SPELLING_SCORE = 0.35;

function unitLevelFor(p: MatchableProduct, packBaseQty: number): string {
  const exact = p.units.find((u) => u.baseQty === packBaseQty);
  if (exact) return exact.level;
  const largest = [...p.units].sort((a, b) => b.baseQty - a.baseQty)[0];
  return largest?.level ?? 'unit';
}

/** What was asked for each line, to apply the answer to the same row (by its id). */
export interface MatchPlanEntry {
  rowId: string;
  /** Candidate product id -> the unit level the product search chose for it. */
  unitLevels: Map<string, string>;
  score: Map<string, number>;
}

export interface MatchPlan {
  lines: CloudMatchLine[];
  byLine: Map<number, MatchPlanEntry>;
}

function needsAsking(line: DraftInvoiceLine): boolean {
  if (line.verified) return false;
  if (!line.matchedProductId) return true;
  return line.matchSource === 'fuzzy' && (line.matchScore ?? 0) < SETTLED_FUZZY_SCORE;
}

function candidateText(p: MatchableProduct): CloudMatchLine['candidates'][number] {
  const name =
    p.genericName && p.genericName.trim() !== '' && p.genericName !== p.brandName
      ? `${p.brandName} (${p.genericName})`
      : p.brandName;
  return {
    id: p.id,
    name,
    ...(p.strength ? { strength: p.strength } : {}),
    ...(p.dosageForm ? { form: p.dosageForm } : {}),
    ...(p.units.length > 0
      ? { packs: p.units.slice(0, 4).map((u) => `${u.name} of ${String(u.baseQty)}`) }
      : {}),
  };
}

/**
 * The lines (from `fromIndex` on, the page just read) that the product search did not settle, each
 * with up to five of the pharmacy's products: the search's own candidates first, then the closest
 * spellings (the search needs a shared word, so a misspelt name finds nothing there). Lines with no
 * candidate at all are left out: there is nothing to pick from.
 */
export function planCloudMatch(params: {
  lines: readonly DraftInvoiceLine[];
  fromIndex: number;
  catalogue: readonly MatchableProduct[];
  aliases: readonly LearnedSupplierAlias[];
  supplierId: string | null;
}): MatchPlan {
  const { lines, fromIndex, catalogue, aliases, supplierId } = params;
  const byId = new Map(catalogue.map((p) => [p.id, p]));
  // Each product's spelling, worked out once for the whole page.
  let spelt: { p: MatchableProduct; brand: Set<string>; generic: Set<string> }[] | null = null;
  const out: CloudMatchLine[] = [];
  const byLine = new Map<number, MatchPlanEntry>();
  for (let i = fromIndex; i < lines.length && out.length < MAX_MATCH_LINES; i++) {
    const line = lines[i];
    if (!line?.rowId || !needsAsking(line) || line.description.trim() === '') continue;
    const m = matchInvoiceLine({
      supplierId,
      supplierCode: line.supplierCode ?? null,
      gtin: line.gtin ?? null,
      description: line.description,
      packBaseQty: line.packBaseQty,
      catalogue,
      aliases,
    });
    const unitLevels = new Map<string, string>();
    const score = new Map<string, number>();
    const candidates: CloudMatchLine['candidates'] = [];
    for (const c of m.candidates) {
      if (unitLevels.has(c.productId)) continue;
      const p = byId.get(c.productId);
      if (!p) continue;
      unitLevels.set(c.productId, c.unitLevel);
      score.set(c.productId, c.score);
      candidates.push(candidateText(p));
      if (candidates.length >= MAX_MATCH_CANDIDATES) break;
    }
    if (candidates.length < MAX_MATCH_CANDIDATES) {
      spelt ??= catalogue.map((p) => ({
        p,
        brand: trigrams(nameKey(p.brandName)),
        generic: trigrams(nameKey(p.genericName ?? '')),
      }));
      const mine = trigrams(nameKey(line.description));
      const close = spelt
        .filter((x) => !unitLevels.has(x.p.id))
        .map((x) => ({ p: x.p, s: Math.max(dice(mine, x.brand), dice(mine, x.generic)) }))
        .filter((x) => x.s >= MIN_SPELLING_SCORE)
        .sort((a, b) => b.s - a.s || a.p.id.localeCompare(b.p.id))
        .slice(0, MAX_MATCH_CANDIDATES - candidates.length);
      for (const { p, s: sc } of close) {
        unitLevels.set(p.id, unitLevelFor(p, line.packBaseQty));
        score.set(p.id, Number((sc * 0.5).toFixed(3)));
        candidates.push(candidateText(p));
      }
    }
    if (candidates.length === 0) continue;
    const lineNo = i + 1;
    out.push({ line: lineNo, description: line.description, packText: line.packText, candidates });
    byLine.set(lineNo, { rowId: line.rowId, unitLevels, score });
  }
  return { lines: out, byLine };
}

/**
 * The cloud's picks on the rows they were asked for. A pick sets the product (source `cloud`, with
 * the reason); "none of these" removes a weak fuzzy match so the line shows unmatched. A row staff
 * changed or ticked meanwhile is left as it is.
 */
export function applyCloudPicks(
  lines: readonly DraftInvoiceLine[],
  plan: MatchPlan,
  picks: readonly CloudMatchPick[],
): { lines: DraftInvoiceLine[]; picked: number; cleared: number } {
  const byRow = new Map<string, { pick: CloudMatchPick; entry: MatchPlanEntry }>();
  for (const pick of picks) {
    const entry = plan.byLine.get(pick.line);
    if (entry) byRow.set(entry.rowId, { pick, entry });
  }
  let picked = 0;
  let cleared = 0;
  const next = lines.map((line) => {
    const hit = line.rowId ? byRow.get(line.rowId) : undefined;
    if (!hit || !needsAsking(line)) return line;
    const { pick, entry } = hit;
    if (pick.pick !== null) {
      const level = entry.unitLevels.get(pick.pick);
      if (!level) return line;
      picked++;
      return {
        ...line,
        matchedProductId: pick.pick,
        matchedUnitLevel: level,
        matchSource: 'cloud' as const,
        matchScore: entry.score.get(pick.pick) ?? 0,
        matchNote: pick.reason || null,
      };
    }
    if (!line.matchedProductId) return { ...line, matchNote: pick.reason || null };
    cleared++;
    return {
      ...line,
      matchedProductId: null,
      matchedUnitLevel: null,
      matchSource: null,
      matchNote: pick.reason
        ? `None of your products fits: ${pick.reason}`
        : 'None of your products fits this line.',
    };
  });
  return { lines: next, picked, cleared };
}

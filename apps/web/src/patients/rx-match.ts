/**
 * Matching a prescription line to a product (PT1 part B, ADR-024 section 10). Pure functions.
 *
 * A prescription says "amoxicillin 500 mg capsules, 21". The catalogue may hold amoxicillin 250 mg,
 * a syrup, several brands. A wrong guess is a dispensing error, so the software only ever
 * **suggests**: a candidate is preselected only when its strength AND form both equal the line's
 * after normalising, and even then the pharmacist confirms (or skips) every line, and the unit
 * (tablet, strip, box) is theirs to choose unless the form names it exactly.
 */

export interface MatchUnit {
  level: string;
  name: string;
  baseQty: number;
}

export interface MatchProduct {
  id: string;
  brandName: string;
  genericName: string;
  strengthValue: string;
  strengthUnit: string;
  dosageForm: string;
  units: readonly MatchUnit[];
}

export interface MatchLine {
  drug: string;
  strength: string;
  form: string;
}

const FORM_ALIASES: Record<string, string> = {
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
  syrups: 'syrup',
  susp: 'suspension',
  suspension: 'suspension',
  suspensions: 'suspension',
  inj: 'injection',
  injection: 'injection',
  injections: 'injection',
  amp: 'ampoule',
  ampoule: 'ampoule',
  ampoules: 'ampoule',
  cream: 'cream',
  creams: 'cream',
  oint: 'ointment',
  ointment: 'ointment',
  ointments: 'ointment',
  drops: 'drops',
  drop: 'drops',
  gel: 'gel',
  gels: 'gel',
  sachet: 'sachet',
  sachets: 'sachet',
  suppository: 'suppository',
  suppositories: 'suppository',
  pessary: 'pessary',
  pessaries: 'pessary',
  inhaler: 'inhaler',
  inhalers: 'inhaler',
};

/** `Tablets`, `tabs` and `TAB` are one form; an unknown word is only lower-cased (so it matches itself). */
export function normaliseForm(raw: string): string {
  const t = raw.trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
  return FORM_ALIASES[t] ?? t;
}

/**
 * `500 mg`, `500mg` and `0.5 g` are one strength (grams become milligrams). Returns null when it is
 * not a plain number and unit, which then never counts as a match.
 */
export function normaliseStrength(value: string, unit?: string): string | null {
  const joined = unit === undefined ? value : `${value} ${unit}`;
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(mg|mcg|µg|ug|g|ml|iu|%)?\s*$/i.exec(joined);
  if (!m) return null;
  let n = Number((m[1] ?? '').replace(',', '.'));
  let u = (m[2] ?? '').toLowerCase();
  if (u === 'µg' || u === 'ug') u = 'mcg';
  if (u === 'g') {
    n *= 1000;
    u = 'mg';
  }
  if (!Number.isFinite(n)) return null;
  return `${String(Math.round(n * 1000) / 1000)}${u}`;
}

/** Strength AND form equal: the only case a candidate is preselected. Missing either side is never exact. */
export function isExactMatch(line: MatchLine, p: MatchProduct): boolean {
  const ls = normaliseStrength(line.strength);
  const ps = normaliseStrength(p.strengthValue, p.strengthUnit);
  if (ls === null || ps === null || ls !== ps) return false;
  const lf = normaliseForm(line.form);
  const pf = normaliseForm(p.dosageForm);
  return lf !== '' && pf !== '' && lf === pf;
}

/**
 * The unit to preselect: only one whose name is the line's form ("tablet" on a tablet line). Anything
 * else (strip, box, bottle) is left for the pharmacist: the prescription's quantity is in the form's
 * own unit, and never assumed to be the smallest.
 */
export function preselectUnit(line: MatchLine, p: MatchProduct): string | null {
  const f = normaliseForm(line.form);
  if (f === '') return null;
  const hit = p.units.filter((u) => normaliseForm(u.name) === f);
  return hit.length === 1 ? (hit[0]?.level ?? null) : null;
}

export interface MatchCandidate {
  productId: string;
  label: string;
  strength: string;
  form: string;
  unitNames: string[];
  exact: boolean;
  /** Preselected unit level, or null: the pharmacist chooses. */
  unitLevel: string | null;
}

export function candidatesFor(
  line: MatchLine,
  found: ReadonlyArray<{ productId: string }>,
  products: ReadonlyMap<string, MatchProduct>,
  max = 5,
): MatchCandidate[] {
  const out: MatchCandidate[] = [];
  const seen = new Set<string>();
  for (const f of found) {
    if (seen.has(f.productId)) continue;
    seen.add(f.productId);
    const p = products.get(f.productId);
    if (!p) continue;
    const exact = isExactMatch(line, p);
    out.push({
      productId: p.id,
      label: p.brandName || p.genericName,
      strength: `${p.strengthValue}${p.strengthUnit}`.trim(),
      form: p.dosageForm,
      unitNames: p.units.map((u) => u.name),
      exact,
      unitLevel: exact ? preselectUnit(line, p) : null,
    });
    if (out.length >= max) break;
  }
  // Exact matches first; the search order otherwise.
  return out.sort((a, b) => Number(b.exact) - Number(a.exact));
}

/** The candidate to preselect: the only exact one. Two exact ones (two brands) are left for the pharmacist. */
export function preselected(cands: readonly MatchCandidate[]): MatchCandidate | null {
  const exact = cands.filter((c) => c.exact);
  return exact.length === 1 ? (exact[0] ?? null) : null;
}

export interface ConfirmedMatch {
  lineNo: number;
  productId: string;
  unitLevel: string;
  qty: number;
  label: string;
}

/** What goes to the cart: only lines the pharmacist confirmed with a product AND a unit; skipped ones are dropped. */
export function confirmedMatches(
  lines: ReadonlyArray<{
    lineNo: number;
    qty: number;
    label: string;
    state:
      | { kind: 'pending' }
      | { kind: 'skipped' }
      | { kind: 'chosen'; productId: string; unitLevel: string | null };
  }>,
): ConfirmedMatch[] {
  return lines.flatMap((l) =>
    l.state.kind === 'chosen' && l.state.unitLevel
      ? [
          {
            lineNo: l.lineNo,
            productId: l.state.productId,
            unitLevel: l.state.unitLevel,
            qty: l.qty,
            label: l.label,
          },
        ]
      : [],
  );
}

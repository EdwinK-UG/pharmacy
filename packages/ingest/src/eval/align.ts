import { normalizeDescriptionKey } from '../normalizers.js';

/** Levenshtein distance (small strings). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur.push(
        Math.min(
          (prev[j] ?? 0) + 1,
          (cur[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

/** 0..1 similarity of two descriptions after normalisation. */
export function descriptionSimilarity(a: string, b: string): number {
  const x = normalizeDescriptionKey(a);
  const y = normalizeDescriptionKey(b);
  if (!x && !y) return 1;
  const max = Math.max(x.length, y.length);
  return max === 0 ? 1 : 1 - editDistance(x, y) / max;
}

export interface AlignableLine {
  description: string;
  qty: number | null;
  unitPrice: number | null;
  amount: number | null;
  /** Batch and expiry (year-month), when known: tie-breakers between otherwise identical rows. */
  batch?: string | null;
  expiry?: string | null;
}

const near = (a: number | null, b: number | null): boolean =>
  a !== null && b !== null && Math.abs(a - b) <= 0.5;

/** How alike a predicted and a truth line are (0..1). */
export function lineSimilarity(pred: AlignableLine, truth: AlignableLine): number {
  const d = descriptionSimilarity(pred.description, truth.description);
  let s = 0.6 * d;
  if (near(pred.amount, truth.amount)) s += 0.25;
  if (near(pred.qty, truth.qty)) s += 0.075;
  if (near(pred.unitPrice, truth.unitPrice)) s += 0.075;
  return s;
}

export interface Alignment {
  /** truthIndex -> predIndex (or -1). */
  truthToPred: number[];
  /** predIndex -> truthIndex (or -1). */
  predToTruth: number[];
  /**
   * Pairs made by ORDER only, between two content pairs (or the ends) that leave the same number of
   * unpaired predicted and truth lines. They are not in `truthToPred`: a line whose description AND
   * figures differ enough is not "found". They let the field scores see a row that was read with
   * noise in the wrong place. truthIndex -> predIndex (or -1).
   */
  truthToPredByOrder: number[];
}

/**
 * Order-preserving alignment (Needleman-Wunsch with free gaps): invoice lines keep their order, so a
 * missed or invented line cannot pair two others. A pair needs `minSimilarity`.
 */
/**
 * A pair below this similarity is not allowed in the skeleton: it would be two unrelated lines.
 * Between this and `minSimilarity` a pair holds its place (the row was read with a noisy name AND
 * misread figures) without being counted as found, so its neighbours cannot slide onto it.
 */
const SKELETON_FLOOR = 0.25;

export function alignLines(
  pred: readonly AlignableLine[],
  truth: readonly AlignableLine[],
  minSimilarity = 0.4,
): Alignment {
  const n = pred.length;
  const m = truth.length;
  const sim: number[][] = pred.map((p) => truth.map((t) => lineSimilarity(p, t)));
  // Tie-breakers for rows that look alike (the same product in several batches): a matching batch or
  // expiry, and being at about the same place in the list. Small, and used for the pairing only; the
  // threshold still tests the plain similarity.
  const bonus = (i: number, j: number): number => {
    const p = pred[i];
    const t = truth[j];
    let b = 0.02 * (1 - Math.min(1, Math.abs(i / Math.max(1, n) - j / Math.max(1, m)) * 4));
    // Equal counts and the same index with agreeing qty and amount: the position is the better witness.
    if (n === m && i === j && p && t && near(p.qty, t.qty) && near(p.amount, t.amount)) b += 0.15;
    if (p?.batch && t?.batch && p.batch === t.batch) b += 0.03;
    if (p?.expiry && t?.expiry && p.expiry === t.expiry) b += 0.01;
    return b;
  };
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = sim[i - 1]?.[j - 1] ?? 0;
      const diag =
        (dp[i - 1]?.[j - 1] ?? 0) + (s >= SKELETON_FLOOR ? s + bonus(i - 1, j - 1) : -Infinity);
      const up = dp[i - 1]?.[j] ?? 0;
      const left = dp[i]?.[j - 1] ?? 0;
      (dp[i] as number[])[j] = Math.max(diag, up, left);
    }
  }
  const truthToPred = new Array<number>(m).fill(-1);
  const predToTruth = new Array<number>(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const s = sim[i - 1]?.[j - 1] ?? 0;
    const cur = dp[i]?.[j] ?? 0;
    if (
      s >= SKELETON_FLOOR &&
      Math.abs(cur - ((dp[i - 1]?.[j - 1] ?? 0) + s + bonus(i - 1, j - 1))) < 1e-9
    ) {
      // Only a pair that is alike enough counts as found; a weaker skeleton pair just holds its place.
      if (s >= minSimilarity) {
        truthToPred[j - 1] = i - 1;
        predToTruth[i - 1] = j - 1;
      }
      i--;
      j--;
    } else if (Math.abs(cur - (dp[i - 1]?.[j] ?? 0)) < 1e-9) {
      i--;
    } else {
      j--;
    }
  }
  // Order pairing in the gaps: k unpaired predicted lines and k unpaired truth lines between the same
  // two content pairs are the same k rows, in order.
  const truthToPredByOrder = new Array<number>(m).fill(-1);
  let pi = 0;
  let ti = 0;
  const flush = (pEnd: number, tEnd: number): void => {
    const ps: number[] = [];
    const ts: number[] = [];
    for (let k = pi; k < pEnd; k++) if (predToTruth[k] === -1) ps.push(k);
    for (let k = ti; k < tEnd; k++) if (truthToPred[k] === -1) ts.push(k);
    if (ps.length === ts.length)
      ps.forEach((pk, idx) => (truthToPredByOrder[ts[idx] as number] = pk));
  };
  for (let t = 0; t < m; t++) {
    const p = truthToPred[t] ?? -1;
    if (p >= 0) {
      flush(p, t);
      pi = p + 1;
      ti = t + 1;
    }
  }
  flush(n, m);
  return { truthToPred, predToTruth, truthToPredByOrder };
}

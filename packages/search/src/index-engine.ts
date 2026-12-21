import type { IndexedProduct, ProductSearchEngine, SearchHit } from './types.js';

export const DEFAULT_PHARMACY_SYNONYMS: Record<string, string[]> = {
  pcm: ['paracetamol'],
  acetaminophen: ['paracetamol'],
  flagyl: ['metronidazole'],
  coartem: ['artemether', 'lumefantrine'],
  al: ['artemether', 'lumefantrine'],
  amox: ['amoxicillin'],
  amoxyl: ['amoxicillin'],
  augmentin: ['amoxicillin', 'clavulanate'],
  cipro: ['ciprofloxacin'],
  ors: ['oral', 'rehydration'],
  syr: ['syrup'],
  susp: ['suspension'],
  tab: ['tablet'],
  tabs: ['tablet'],
  cap: ['capsule'],
  caps: ['capsule'],
  inj: ['injection'],
  oint: ['ointment'],
};

function normalize(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .trim();
}

function tokenize(input: string): string[] {
  const norm = normalize(input);
  if (!norm) return [];
  const raw = norm.split(/\s+/);
  const out: string[] = [];
  for (const tok of raw) {
    out.push(tok);
    // Split combined strength tokens like "500mg" -> "500", "mg"
    const m = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(tok);
    if (m?.[1] && m[2]) {
      out.push(m[1], m[2]);
    }
    // Split ratio strengths like "250mg/5ml" -> "250mg", "5ml", "250"
    if (tok.includes('/')) {
      for (const part of tok.split('/')) {
        if (part) {
          out.push(part);
          const pm = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(part);
          if (pm?.[1]) out.push(pm[1]);
        }
      }
    }
  }
  return out;
}

function trigrams(token: string): string[] {
  if (token.length < 3) return [];
  const padded = ` ${token} `;
  const out: string[] = [];
  for (let i = 0; i <= padded.length - 3; i++) {
    out.push(padded.slice(i, i + 3));
  }
  return out;
}

function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prev = new Int16Array(lb + 1);
  let curr = new Int16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      const v = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb] ?? maxDist + 1;
}

/**
 * In-memory pharmacy counter search index:
 * - O(1) barcode lookup
 * - Sorted vocabulary binary-search prefix matching
 * - Trigram + bounded Levenshtein typo fallback
 * - Pharmacy synonym expansion
 * - Ranked by text relevance, branch sales frequency, and in-stock status (PLAN §4.2)
 */
export class PharmacySearchIndex implements ProductSearchEngine {
  private readonly products: Pick<IndexedProduct, 'id' | 'inStock' | 'salesFreq'>[];
  forEachRanking(visit: (row: Pick<IndexedProduct, 'id' | 'inStock' | 'salesFreq'>) => void) {
    this.products.forEach(visit);
  }

  private readonly barcodeMap = new Map<string, number>();
  private readonly tokenPostings = new Map<string, Int32Array>();
  private readonly sortedVocab: string[] = [];
  private readonly trigramVocab = new Map<string, number[]>();
  private readonly synonyms: Map<string, string[]>;
  private readonly maxLogFreq: number;

  constructor(
    products: IndexedProduct[],
    synonyms: Record<string, string[]> = DEFAULT_PHARMACY_SYNONYMS,
    compact = false,
  ) {
    // Workers retain only live ranking fields. Other callers keep reference semantics.
    this.products = compact
      ? products.map(({ id, inStock, salesFreq }) => ({ id, inStock, salesFreq }))
      : products;
    this.synonyms = new Map(Object.entries(synonyms));

    const tempPostings = new Map<string, number[]>();
    let maxFreq = 1;
    // Generic names, strengths, dosage forms and synonyms repeat across thousands of products:
    // each distinct text is tokenized once.
    const tokensOf = new Map<string, string[]>();

    for (let idx = 0; idx < products.length; idx++) {
      const p = products[idx];
      if (!p) continue;
      if (p.salesFreq > maxFreq) maxFreq = p.salesFreq;

      for (const bc of p.barcodes) {
        if (bc) this.barcodeMap.set(bc, idx);
      }

      const seen = new Set<string>();
      const fields = [p.brandName, p.genericName, p.strength, p.dosageForm, ...p.synonyms];
      for (const field of fields) {
        let toks = tokensOf.get(field);
        if (!toks) {
          toks = tokenize(field);
          tokensOf.set(field, toks);
        }
        for (const tok of toks) {
          if (seen.has(tok)) continue;
          seen.add(tok);
          let list = tempPostings.get(tok);
          if (!list) {
            list = [];
            tempPostings.set(tok, list);
          }
          list.push(idx);
        }
      }
    }

    this.maxLogFreq = Math.log1p(maxFreq);

    // Freeze compact Int32Arrays and sorted vocabulary for fast prefix binary search
    const vocab = Array.from(tempPostings.keys()).sort();
    this.sortedVocab = vocab;

    for (let vIdx = 0; vIdx < vocab.length; vIdx++) {
      const tok = vocab[vIdx];
      if (!tok) continue;
      const arr = tempPostings.get(tok);
      if (arr) {
        this.tokenPostings.set(tok, Int32Array.from(arr));
      }
      if (tok.length >= 3) {
        for (const tri of trigrams(tok)) {
          let list = this.trigramVocab.get(tri);
          if (!list) {
            list = [];
            this.trigramVocab.set(tri, list);
          }
          list.push(vIdx);
        }
      }
    }
  }

  private lowerBound(prefix: string): number {
    let lo = 0;
    let hi = this.sortedVocab.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.sortedVocab[mid] ?? '') < prefix) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private matchVocabTokens(qTok: string): Array<{ tok: string; weight: number }> {
    const matched: Array<{ tok: string; weight: number }> = [];
    const seen = new Set<string>();

    const add = (tok: string, weight: number) => {
      if (seen.has(tok)) return;
      seen.add(tok);
      matched.push({ tok, weight });
    };

    // 1. Exact token match
    if (this.tokenPostings.has(qTok)) {
      add(qTok, 10);
    }

    // 2. Synonym expansion
    const syns = this.synonyms.get(qTok);
    if (syns) {
      for (const syn of syns) {
        if (this.tokenPostings.has(syn)) {
          add(syn, 9.5);
        }
      }
    }

    // 3. Prefix scan via binary search over the whole range of words that start with the query
    // (review R4-S2). It used to stop after the first 32 words in alphabetical order, so on a real
    // register "cef" or "ago" never reached the brands further down the list.
    if (qTok.length >= 2) {
      const start = this.lowerBound(qTok);
      const end = this.lowerBound(`${qTok}\uffff`);
      for (let i = start; i < end; i++) {
        const cand = this.sortedVocab[i];
        if (cand && cand !== qTok) {
          add(cand, 7.5);
        }
      }
    }

    // 4. Trigram + edit-distance typo fallback when exact/prefix yielded few hits
    if (matched.length < 3 && qTok.length >= 4) {
      const counts = new Map<number, number>();
      const qTris = trigrams(qTok);
      for (const tri of qTris) {
        const vocabIds = this.trigramVocab.get(tri);
        if (!vocabIds) continue;
        for (const vIdx of vocabIds) {
          counts.set(vIdx, (counts.get(vIdx) ?? 0) + 1);
        }
      }

      const maxDist = qTok.length >= 7 ? 2 : 1;
      const minShared = Math.max(2, qTris.length - maxDist * 3);
      for (const [vIdx, shared] of counts) {
        if (shared < minShared) continue;
        const cand = this.sortedVocab[vIdx];
        if (!cand || seen.has(cand)) continue;
        const dist = boundedEditDistance(qTok, cand, maxDist);
        if (dist <= maxDist) {
          add(cand, dist === 1 ? 6 : 4);
        }
      }
    }

    return matched;
  }

  search(rawQuery: string, limit = 20): SearchHit[] {
    const trimmed = rawQuery.trim();
    if (!trimmed) return [];

    // Fast path: exact barcode lookup
    const exactBarcodeIdx = this.barcodeMap.get(trimmed);
    if (exactBarcodeIdx !== undefined) {
      const prod = this.products[exactBarcodeIdx];
      if (prod) {
        return [{ productId: prod.id, score: 1000, inStock: prod.inStock, coversAllTokens: true }];
      }
    }

    const qTokens = normalize(trimmed).split(/\s+/).filter(Boolean);
    if (qTokens.length === 0) return [];

    const docScores = new Map<number, number>();
    const docMatches = new Map<number, number>();

    for (const qTok of qTokens) {
      const vocabHits = this.matchVocabTokens(qTok);
      const tokenDocBest = new Map<number, number>();

      for (const { tok, weight } of vocabHits) {
        const postings = this.tokenPostings.get(tok);
        if (!postings) continue;
        // Cap per-posting scan only for ultra-common single-letter tokens (already avoided)
        for (let i = 0; i < postings.length; i++) {
          const docId = postings[i];
          if (docId === undefined) continue;
          const prev = tokenDocBest.get(docId);
          if (prev === undefined || weight > prev) {
            tokenDocBest.set(docId, weight);
          }
        }
      }

      for (const [docId, bestWeight] of tokenDocBest) {
        docScores.set(docId, (docScores.get(docId) ?? 0) + bestWeight);
        docMatches.set(docId, (docMatches.get(docId) ?? 0) + 1);
      }
    }

    if (docScores.size === 0) return [];

    const scored: SearchHit[] = [];
    const totalTokens = qTokens.length;

    for (const [docId, textScore] of docScores) {
      const prod = this.products[docId];
      if (!prod) continue;
      const matchedCount = docMatches.get(docId) ?? 0;
      // Strongly prefer documents matching all query tokens
      const coverageBonus = matchedCount === totalTokens ? 15 : (matchedCount / totalTokens) * 5;
      const freqBonus = (Math.log1p(prod.salesFreq) / this.maxLogFreq) * 4;
      const stockBonus = prod.inStock ? 2 : 0;

      scored.push({
        productId: prod.id,
        score: textScore + coverageBonus + freqBonus + stockBonus,
        inStock: prod.inStock,
        coversAllTokens: matchedCount === totalTokens,
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  get size(): number {
    return this.products.length;
  }

  get vocabularySize(): number {
    return this.sortedVocab.length;
  }
}

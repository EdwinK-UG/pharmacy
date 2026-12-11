import {
  suggestionsForRule,
  type GuideProductIndex,
  type GuideSuggestion,
  type SuggestOptions,
} from './match.js';
import type { GuidedRule, LibraryRule } from './rules.js';

/**
 * Finding the condition at the counter (PLAN §4.1): the dispenser types the condition or what the
 * customer complains of ("fever, headache"), and picks one or more conditions from the matches.
 * The steps after that follow what was picked. A search aid only: it lists rules whose name or
 * complaint words match, and never decides what the customer has.
 */

const STOP_WORDS = new Set(['and', 'the', 'with', 'for', 'has', 'have', 'of', 'a', 'an', 'in']);

function words(text: string): string[] {
  return (
    text
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter(Boolean)
      // British and American spellings meet: diarrhoea/diarrhea, anaemia/anemia, oedema/edema.
      .map((w) => w.replace(/ae|oe/g, 'e'))
  );
}

/** The words of a search, without filler words. Two letters is the shortest word searched. */
export function conditionQueryTokens(query: string): string[] {
  return [...new Set(words(query).filter((w) => w.length >= 2 && !STOP_WORDS.has(w)))];
}

/** A typed word meets a text when one of the text's words starts with it ("diarr" meets "diarrhoea"). */
function hits(token: string, textWords: readonly string[]): boolean {
  return textWords.some((w) => (token.length >= 3 ? w.startsWith(token) : w === token));
}

export interface ConditionMatch {
  entry: LibraryRule;
  /** The rule's complaints that the search met, to show why it is listed. */
  matchedComplaints: string[];
  /** How many of the typed words the rule met (name or complaints). */
  score: number;
  /** The name itself was met. */
  nameHit: boolean;
}

/**
 * Rules that match the search, best first: most typed words met, then a name match, then the
 * library's own order. An empty search lists every rule, so the dispenser can also just pick.
 */
export function findConditions(query: string, rules: readonly LibraryRule[]): ConditionMatch[] {
  const tokens = conditionQueryTokens(query);
  if (tokens.length === 0) {
    return rules.map((entry) => ({ entry, matchedComplaints: [], score: 0, nameHit: false }));
  }
  const out: (ConditionMatch & { order: number })[] = [];
  for (const [order, entry] of rules.entries()) {
    const nameWords = words(entry.rule.name);
    const complaintWords = entry.rule.complaints.map((c) => ({ c, w: words(c) }));
    let score = 0;
    let nameHit = false;
    const matched = new Set<string>();
    for (const t of tokens) {
      let met = false;
      if (hits(t, nameWords)) {
        met = true;
        nameHit = true;
      }
      for (const { c, w } of complaintWords) {
        if (hits(t, w)) {
          met = true;
          matched.add(c);
        }
      }
      if (met) score += 1;
    }
    if (score > 0) {
      out.push({ entry, matchedComplaints: [...matched], score, nameHit, order });
    }
  }
  out.sort(
    (a, b) => b.score - a.score || Number(b.nameHit) - Number(a.nameHit) || a.order - b.order,
  );
  return out.map(({ order: _order, ...m }) => m);
}

function unique(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    const k = l.trim().toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

/** What the steps show for the conditions picked, with repeated lines given once. */
export interface CombinedConditions {
  /** "Malaria (uncomplicated) and Typhoid". */
  name: string;
  askPrompts: string[];
  dangerSigns: string[];
  counsel: string[];
  followUps: string[];
}

export function combineConditions(rules: readonly GuidedRule[]): CombinedConditions | null {
  if (rules.length === 0) return null;
  const names = rules.map((r) => r.name);
  return {
    name:
      names.length === 1
        ? (names[0] ?? '')
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`,
    askPrompts: unique(rules.flatMap((r) => r.askPrompts)),
    dangerSigns: unique(rules.flatMap((r) => r.dangerSigns)),
    counsel: unique(rules.flatMap((r) => r.counsel)),
    followUps: unique(rules.flatMap((r) => (r.followUp ? [r.followUp] : []))),
  };
}

/**
 * Suggestions for every condition picked. A product appears once: as a recommendation if any
 * condition recommends it, otherwise as an add-on, under the first condition that named it.
 */
export function suggestionsForConditions(
  rules: readonly GuidedRule[],
  index: GuideProductIndex,
  opts: SuggestOptions,
): GuideSuggestion[] {
  const all = rules.flatMap((r) => suggestionsForRule(r, index, opts));
  const recommended = new Set(all.filter((s) => s.kind === 'recommend').map((s) => s.productId));
  const seen = new Set<string>();
  const out: GuideSuggestion[] = [];
  for (const s of all) {
    if (s.kind === 'add_on' && recommended.has(s.productId)) continue;
    const k = `${s.kind}:${s.productId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

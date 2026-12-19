/**
 * Measures, written the same for one or many: "5 ml", never "5 mls". Shared by labels (dose
 * wording) and the till (stock wording), so a unit is never spelt two ways (review of #189).
 */
const MEASURES = new Set(['ml', 'l', 'g', 'mg', 'kg', 'mcg', 'µg', 'iu', 'cc']);

/**
 * A unit word for `count` of it, in plain English: "1 tablet", "2 tablets", "2 suppositories",
 * "2 patches", "3 boxes", "5 ml". The word keeps its own letter case. A word that already ends in a
 * single "s" ("Sachets") is taken as plural already and kept; "-ss" takes "-es" ("glasses").
 */
export function pluralUnitWord(word: string, count: number): string {
  if (count === 1 || word === '') return word;
  const lower = word.toLowerCase();
  if (MEASURES.has(lower)) return word;
  if (/[^aeiou]y$/.test(lower)) return `${word.slice(0, -1)}ies`;
  if (/(ch|sh|x|z|ss)$/.test(lower)) return `${word}es`;
  if (lower.endsWith('s')) return word;
  return `${word}s`;
}

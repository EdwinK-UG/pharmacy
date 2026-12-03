import type { PositionedTextToken } from './types.js';

/**
 * Page orientation from OCR output alone. A photo stored sideways (landscape pixels, no EXIF tag) or
 * upside down still yields tokens, but as tall thin boxes of single characters (90 / 270 degrees) or
 * low-confidence gibberish (180). The reader checks the first pass; only a page that does not look
 * upright pays for extra passes on a downscaled copy (`photo-reader.ts`).
 */

export interface OrientationStats {
  tokens: number;
  /** Median box width / height: about 3 for upright text lines, about 0.3 for sideways text. */
  medianAspect: number;
  meanConfidence: number;
  /** Share of tokens that are 3+ characters of letters/digits (a word or a number). */
  wordShare: number;
  /** Higher = more like real upright text. */
  score: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

export function orientationStats(tokens: readonly PositionedTextToken[]): OrientationStats {
  const n = tokens.length;
  if (n === 0) return { tokens: 0, medianAspect: 0, meanConfidence: 0, wordShare: 0, score: 0 };
  const medianAspect = median(tokens.map((t) => (t.width ?? 1) / Math.max(1, t.height ?? 1)));
  const meanConfidence = tokens.reduce((s, t) => s + (t.confidence ?? 0.5), 0) / n;
  const words = tokens.filter((t) => {
    const clean = t.text.replace(/[^A-Za-z0-9]/g, '');
    return clean.length >= 3 && clean.length >= t.text.trim().length * 0.6;
  }).length;
  const wordShare = words / n;
  const aspectFactor = medianAspect >= 1 ? 1 : Math.max(0.05, medianAspect);
  // Few tokens can't be judged: scale down so an empty-ish page never beats a real one.
  const volume = Math.min(1, n / 30);
  return {
    tokens: n,
    medianAspect,
    meanConfidence,
    wordShare,
    score: meanConfidence * (0.4 + 0.6 * wordShare) * aspectFactor * (0.3 + 0.7 * volume),
  };
}

/** True when the first pass already reads like upright text: no extra orientation passes needed. */
export function looksUpright(stats: OrientationStats): boolean {
  return (
    stats.tokens >= 8 &&
    stats.medianAspect >= 1 &&
    stats.meanConfidence >= 0.85 &&
    stats.wordShare >= 0.5
  );
}

/**
 * Which quarter turns (clockwise) to try after a first pass that does not look upright: sideways
 * text (tall thin boxes) means 90 or 270; wide boxes with poor recognition means 180.
 */
export function candidateTurns(stats: OrientationStats): number[] {
  if (stats.tokens < 4) return [1, 2, 3]; // almost nothing read: try everything
  return stats.medianAspect < 1 ? [1, 3] : [2];
}

/** The candidate must beat the unrotated page by this factor to be chosen (prefer not to rotate). */
export const ROTATION_MARGIN = 1.25;

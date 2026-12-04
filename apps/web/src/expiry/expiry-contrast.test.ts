import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../ui/ds.css', import.meta.url), 'utf8');

/** The `{ ... }` body that follows the first occurrence of `selector` (no nested blocks in these). */
function blockAfter(selector: string, from = 0): string {
  const at = css.indexOf(selector, from);
  if (at < 0) throw new Error(`selector not found: ${selector}`);
  const open = css.indexOf('{', at);
  return css.slice(open + 1, css.indexOf('}', open));
}

function tokens(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--(ex-[a-z-]+):\s*(#[0-9a-fA-F]{6})/g))
    out[m[1] as string] = m[2] as string;
  return out;
}

const lum = (hex: string): number => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const darkMedia = css.indexOf('@media screen and (prefers-color-scheme: dark)');
const THEMES: Record<string, Record<string, string>> = {
  light: tokens(blockAfter(':root {')),
  dark: tokens(blockAfter(":root:not([data-theme='light'])", darkMedia)),
  'dark (chosen)': tokens(blockAfter(":root[data-theme='dark']")),
};
const TIERS = ['expired', 'urgent', 'soon', 'watch'] as const;

describe('expiry banner colours meet WCAG AA', () => {
  for (const [theme, t] of Object.entries(THEMES)) {
    for (const tier of TIERS) {
      it(`${tier} text on its background in ${theme} (>= 4.5:1)`, () => {
        const bg = t[`ex-${tier}-bg`];
        const fg = t[`ex-${tier}-fg`];
        expect(bg, `${tier} bg in ${theme}`).toBeDefined();
        expect(fg, `${tier} fg in ${theme}`).toBeDefined();
        expect(contrast(fg as string, bg as string)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it('keeps the four tiers visibly different in each theme', () => {
    for (const t of Object.values(THEMES)) {
      const bgs = TIERS.map((k) => t[`ex-${k}-bg`]);
      expect(new Set(bgs).size).toBe(4);
    }
  });

  it('is solid and fixed: reduced effects and brand colours do not touch it', () => {
    const reduced = blockAfter(":root[data-effects='reduced']");
    expect(reduced).not.toMatch(/--ex-/);
    const banner = blockAfter('.ds-expiry {');
    expect(banner).not.toMatch(/glass|backdrop|brand/);
    for (const m of css.matchAll(/--ex-[a-z-]+-(?:bg|fg|edge):\s*([^;]+);/g)) {
      expect(m[1]).not.toMatch(/brand|var\(/);
    }
  });
});

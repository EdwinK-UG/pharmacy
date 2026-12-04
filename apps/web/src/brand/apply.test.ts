import { describe, expect, it } from 'vitest';
import { brandFaviconHref, designTokensFor } from './apply.js';

type RGB = [number, number, number];
const rgb = (hex: string): RGB =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as RGB;
function lum(hex: string): number {
  const [r, g, b] = rgb(hex).map((x) => {
    const s = x / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as RGB;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string): number => {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const tokens = (primary: string) =>
  designTokensFor({ primary, accent: '#f59e0b', background: '#f4f8fb' });

describe('designTokensFor', () => {
  const t = tokens('#0e7490');

  it('keeps the raw brand colour as identity and adds the glass channels', () => {
    expect(t['--brand-primary']).toBe('#0e7490');
    expect(t['--brand-primary-rgb']).toBe('14 116 144');
    expect(t['--brand-accent-rgb']).toBe('245 158 11');
    expect(t['--brand-accent']).toBe('#f59e0b');
  });

  it('derives readable action shades (700 is no longer the raw colour)', () => {
    expect(t['--brand-primary-700']).toBe('#0d6b85');
    expect(t['--brand-primary-800']).toBe('#0b5c73');
    expect(t['--brand-secondary']).toBe(t['--brand-primary-800']);
    expect(t['--brand-secondary-rgb']).toBe('11 92 115');
    expect(t['--brand-on-primary']).toBe('#ffffff');
  });

  it('rejects a bad colour like the licensing pack parser does', () => {
    expect(() =>
      designTokensFor({ primary: 'teal', accent: '#f59e0b', background: '#fff' }),
    ).toThrow();
  });

  it('keeps white text readable on the action shades for any brand colour', () => {
    const samples = [
      '#000000',
      '#ffffff',
      '#fff3a6',
      '#ffff00',
      '#00ffff',
      '#ff69b4',
      '#0f766e',
      '#6b4bb1',
      '#7f7f7f',
    ];
    for (let r = 0; r < 256; r += 51) {
      for (let g = 0; g < 256; g += 51) {
        for (let b = 0; b < 256; b += 51) {
          samples.push(`#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`);
        }
      }
    }
    for (const primary of samples) {
      const s = tokens(primary);
      expect(ratio(s['--brand-primary-700'] ?? '', '#ffffff'), primary).toBeGreaterThanOrEqual(6);
      expect(ratio(s['--brand-primary-800'] ?? '', '#ffffff'), primary).toBeGreaterThanOrEqual(7.5);
      expect(ratio(s['--brand-primary-900'] ?? '', '#ffffff'), primary).toBeGreaterThanOrEqual(10);
      // Dark-theme brand ink must read on the lightest dark glass surface.
      expect(ratio(s['--brand-primary-200'] ?? '', '#304c3b'), primary).toBeGreaterThanOrEqual(7);
    }
  });
});

describe('brandFaviconHref', () => {
  it('draws the tab icon in the brand colour', () => {
    const href = brandFaviconHref('#4b5320');
    expect(href.startsWith('data:image/svg+xml,')).toBe(true);
    expect(decodeURIComponent(href)).toContain('fill="#4b5320"');
  });
  it('falls back to the shipped icon for anything but #rrggbb', () => {
    expect(brandFaviconHref('red')).toBe('/favicon.svg');
    expect(brandFaviconHref('#4b5320"/><script>')).toBe('/favicon.svg');
  });
});

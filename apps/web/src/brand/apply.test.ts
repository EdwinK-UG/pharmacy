import { describe, expect, it } from 'vitest';
import { designTokensFor } from './apply.js';

describe('designTokensFor', () => {
  const t = designTokensFor({ primary: '#0e7490', accent: '#f59e0b', background: '#f4f8fb' });

  it('keeps the licensing shades and adds the glass channels', () => {
    expect(t['--brand-primary-700']).toBe('#0e7490');
    expect(t['--brand-primary-rgb']).toBe('14 116 144');
    expect(t['--brand-accent-rgb']).toBe('245 158 11');
  });

  it('derives a blue-ward gradient stop from the primary', () => {
    expect(t['--brand-secondary']).toMatch(/^#[0-9a-f]{6}$/);
    expect(t['--brand-secondary']).not.toBe('#0e7490');
    const [r, g, b] = (t['--brand-secondary-rgb'] ?? '').split(' ').map(Number);
    expect(b).toBeGreaterThan(r ?? 0);
    expect(g).toBeLessThan(116);
  });

  it('rejects a bad colour like the licensing pack parser does', () => {
    expect(() =>
      designTokensFor({ primary: 'teal', accent: '#f59e0b', background: '#fff' }),
    ).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import { decideEffects, type DeviceSignals } from './appearance.js';

const fast: DeviceSignals = {
  deviceMemoryGb: 8,
  cores: 8,
  reducedMotion: false,
  reducedTransparency: false,
  moreContrast: false,
  frameMs: 16.7,
};

describe('decideEffects (Reduce effects)', () => {
  it('keeps the full look on a fast device', () => {
    expect(decideEffects('auto', fast).reduced).toBe(false);
  });

  it('turns itself on for a low-memory device (<= 4 GB)', () => {
    expect(decideEffects('auto', { ...fast, deviceMemoryGb: 4 }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, deviceMemoryGb: 2 }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, deviceMemoryGb: 8 }).reduced).toBe(false);
  });

  it('turns itself on for few cores (<= 4)', () => {
    expect(decideEffects('auto', { ...fast, cores: 4 }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, cores: 2 }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, cores: 6 }).reduced).toBe(false);
  });

  it('turns itself on after a slow measured frame time', () => {
    expect(decideEffects('auto', { ...fast, frameMs: 40 }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, frameMs: 20 }).reduced).toBe(false);
    expect(decideEffects('auto', { ...fast, frameMs: null }).reduced).toBe(false);
  });

  it('follows reduced-motion, reduced-transparency and more-contrast', () => {
    expect(decideEffects('auto', { ...fast, reducedMotion: true }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, reducedTransparency: true }).reduced).toBe(true);
    expect(decideEffects('auto', { ...fast, moreContrast: true }).reduced).toBe(true);
  });

  it('lets the owner override the automatic choice both ways', () => {
    const slow = { ...fast, deviceMemoryGb: 2, reducedMotion: true };
    expect(decideEffects('off', slow).reduced).toBe(false);
    expect(decideEffects('on', fast).reduced).toBe(true);
  });

  it('says why', () => {
    expect(decideEffects('auto', { ...fast, deviceMemoryGb: 2 }).reason).toMatch(/memory/);
    expect(decideEffects('auto', { ...fast, cores: 2 }).reason).toMatch(/cores/);
  });

  it('treats unknown signals (no deviceMemory API) as not low-end', () => {
    expect(decideEffects('auto', { ...fast, deviceMemoryGb: null, cores: null }).reduced).toBe(
      false,
    );
  });
});

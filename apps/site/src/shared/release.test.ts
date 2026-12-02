import { describe, expect, it } from 'vitest';
import { formatDate, formatSize, parseManifest } from './release.js';

const ok = {
  version: '0.2.0',
  file: 'DawaTill-Setup-0.2.0.exe',
  sha256: 'a'.repeat(64),
  size: 61_000_000,
  builtAt: '2026-12-02T10:00:00.000Z',
  commit: 'abcdef1234567',
};

describe('release manifest', () => {
  it('accepts the manifest the workflow writes', () => {
    expect(parseManifest(ok)).toEqual(ok);
  });
  it('refuses anything malformed or suspicious (it comes from another host)', () => {
    for (const bad of [
      null,
      'x',
      { ...ok, version: '1.0' },
      { ...ok, file: '../evil.exe' },
      { ...ok, sha256: 'A'.repeat(64) },
      { ...ok, size: -1 },
      { ...ok, size: 1.5 },
      { ...ok, builtAt: 'yesterday' },
      { ...ok, commit: 'zz' },
      { ...ok, version: '<img onerror=x>' },
    ]) {
      expect(parseManifest(bad)).toBeNull();
    }
  });
  it('formats size and date plainly', () => {
    expect(formatSize(61_000_000)).toBe('58.2 MB');
    expect(formatSize(300_000)).toBe('293 KB');
    expect(formatDate('2026-12-02T23:59:00.000Z')).toBe('2 December 2026');
  });
});

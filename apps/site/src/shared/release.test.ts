import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { formatDate, formatSize, manifestFailureAction, parseManifest } from './release.js';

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

describe('Download button when the manifest cannot be read', () => {
  it('is hidden only on a definite failure, never on a timeout', () => {
    expect(manifestFailureAction(new Error('404'))).toBe('hide-button');
    expect(manifestFailureAction(new TypeError('Failed to fetch'))).toBe('hide-button');
    expect(manifestFailureAction(new Error('bad manifest'))).toBe('hide-button');
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(manifestFailureAction(abort)).toBe('note-only');
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    expect(manifestFailureAction(timeout)).toBe('note-only');
  });
  it('the stylesheet lets the hidden attribute beat .btn { display: inline-flex }', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  });
});

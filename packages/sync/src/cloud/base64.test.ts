/**
 * R2-P1 (review #159): the protocol's base64url, a copy of `@dawa/cloud-reading`'s, gives exactly
 * what the old code gave and refuses what it refused, on every path a runtime may take. Browsers
 * and the desktop webview take the native `Uint8Array.fromBase64` path on every pulled batch.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describeBase64Matrix } from './base64-matrix.testkit.js';

describeBase64Matrix(() => import('./protocol.js'));

describe('the shared matrix', () => {
  it('is the same file in @dawa/sync and @dawa/cloud-reading', () => {
    const here = readFileSync(new URL('./base64-matrix.testkit.ts', import.meta.url), 'utf8');
    const there = readFileSync(
      new URL('../../../cloud-reading/src/base64-matrix.testkit.ts', import.meta.url),
      'utf8',
    );
    expect(here).toBe(there);
  });
});

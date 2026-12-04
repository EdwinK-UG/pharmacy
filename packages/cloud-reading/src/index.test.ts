import { describe, expect, it } from 'vitest';
import { CLOUD_TIMEOUT_MS, MAX_PACK_PHOTOS } from './index.js';

describe('cloud-reading contract constants', () => {
  it('keeps the agreed names and limits', () => {
    expect(CLOUD_TIMEOUT_MS).toEqual({ pack: 15_000, invoice: 45_000 });
    expect(MAX_PACK_PHOTOS).toBe(3);
  });
});

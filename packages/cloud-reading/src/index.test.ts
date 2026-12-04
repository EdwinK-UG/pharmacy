import { describe, expect, it } from 'vitest';
import {
  CLOUD_READ_PATHS,
  CLOUD_TIMEOUT_MS,
  MAX_PACK_PHOTOS,
  MAX_PRESCRIPTION_PHOTOS,
} from './index.js';

describe('cloud-reading contract constants', () => {
  it('keeps the agreed names and limits', () => {
    expect(CLOUD_TIMEOUT_MS).toEqual({ pack: 15_000, invoice: 45_000, prescription: 45_000 });
    expect(CLOUD_READ_PATHS.prescription).toBe('/v1/read/prescription');
    expect(MAX_PRESCRIPTION_PHOTOS).toBe(3);
    expect(MAX_PACK_PHOTOS).toBe(3);
  });
});

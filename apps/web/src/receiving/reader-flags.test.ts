import { DEFAULT_READER_FLAGS } from '@dawa/ingest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { READER_FLAGS_STORAGE_KEY, resolveOcrMaxSide, resolveReaderFlags } from './reader-flags.js';

function stubStorage(value: string | null | Error): void {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => {
      if (value instanceof Error) throw value;
      return key === READER_FLAGS_STORAGE_KEY ? value : null;
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveReaderFlags', () => {
  it('uses the defaults when nothing is stored', () => {
    stubStorage(null);
    expect(resolveReaderFlags()).toEqual(DEFAULT_READER_FLAGS);
  });

  it('lets a technician switch improvements on or off for this browser', () => {
    stubStorage('+blue-ink,+deskew');
    const f = resolveReaderFlags();
    expect(f.blueInk).toBe(true);
    expect(f.deskew).toBe(true);
    expect(f.cleanup).toBe(DEFAULT_READER_FLAGS.cleanup);
    stubStorage('none');
    expect(resolveReaderFlags().layoutMemory).toBe(false);
  });

  it('falls back to the defaults for an unknown flag or when storage throws', () => {
    stubStorage('blue-ink,nonsense');
    expect(resolveReaderFlags()).toEqual(DEFAULT_READER_FLAGS);
    stubStorage(new Error('denied'));
    expect(resolveReaderFlags()).toEqual(DEFAULT_READER_FLAGS);
  });
});

describe('resolveOcrMaxSide', () => {
  it('reads ocr-max-side from the same setting, undefined otherwise', () => {
    stubStorage('+blue-ink,ocr-max-side=3000');
    expect(resolveOcrMaxSide()).toBe(3000);
    expect(resolveReaderFlags().blueInk).toBe(true);
    stubStorage(null);
    expect(resolveOcrMaxSide()).toBeUndefined();
    stubStorage(new Error('denied'));
    expect(resolveOcrMaxSide()).toBeUndefined();
  });
});

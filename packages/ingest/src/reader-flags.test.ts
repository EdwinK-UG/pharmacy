import { describe, expect, it } from 'vitest';
import {
  DEFAULT_READER_FLAGS,
  describeReaderFlags,
  ocrItemsToTokens,
  parseReaderFlags,
  READER_FLAGS_ALL,
  READER_FLAGS_NONE,
} from './photo-reader.js';

describe('reader flags', () => {
  it('parses presets and lists', () => {
    expect(parseReaderFlags('none')).toEqual(READER_FLAGS_NONE);
    expect(parseReaderFlags('baseline')).toEqual(READER_FLAGS_NONE);
    expect(parseReaderFlags('all')).toEqual(READER_FLAGS_ALL);
    expect(parseReaderFlags('')).toEqual(DEFAULT_READER_FLAGS);
    expect(parseReaderFlags(undefined)).toEqual(DEFAULT_READER_FLAGS);
    expect(parseReaderFlags('blue-ink,deskew')).toEqual({
      ...READER_FLAGS_NONE,
      blueInk: true,
      deskew: true,
    });
  });
  it('+/- are relative to the default', () => {
    const f = parseReaderFlags('+blue-ink,-cleanup');
    expect(f.blueInk).toBe(true);
    expect(f.cleanup).toBe(false);
    expect(f.layoutMemory).toBe(DEFAULT_READER_FLAGS.layoutMemory);
  });
  it('rejects an unknown flag', () => {
    expect(() => parseReaderFlags('blue-ink,bogus')).toThrow(/Unknown reader flag/);
  });
  it('describes flags for reports', () => {
    expect(describeReaderFlags(READER_FLAGS_NONE)).toBe('baseline');
    expect(describeReaderFlags(parseReaderFlags('deskew,cleanup'))).toBe('deskew+cleanup');
  });
  it('the app default keeps the image-changing steps off until the private A/B says otherwise', () => {
    expect(DEFAULT_READER_FLAGS.blueInk).toBe(false);
    expect(DEFAULT_READER_FLAGS.deskew).toBe(false);
  });
});

describe('ocrItemsToTokens', () => {
  it('turns polygons into boxes and drops empty text', () => {
    const t = ocrItemsToTokens([
      {
        text: ' HELLO ',
        poly: [
          [10, 20],
          [110, 20],
          [110, 44],
          [10, 44],
        ],
        confidence: 0.9,
      },
      { text: '   ', poly: [[0, 0]] },
      {
        text: 'X',
        box: [
          [5, 5],
          [8, 9],
        ],
        score: 0.5,
      },
    ]);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({
      text: 'HELLO',
      x: 10,
      y: 20,
      width: 100,
      height: 24,
      confidence: 0.9,
    });
    expect(t[1]).toMatchObject({ text: 'X', width: 10, height: 10, confidence: 0.5 });
  });
});

import { describe, expect, it } from 'vitest';
import * as entry from './index.js';

describe('Worker entry module', () => {
  // workerd treats every named export of the entry module as an entrypoint and refuses to start
  // ("Incorrect type for map entry") when one is a plain value, such as a string constant.
  it('exports only functions, classes and the default handler', () => {
    const bad = Object.entries(entry)
      .filter(([name, value]) => name !== 'default' && typeof value !== 'function')
      .map(([name]) => name);
    expect(bad).toEqual([]);
  });
});

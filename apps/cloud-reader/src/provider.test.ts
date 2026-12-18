import { describe, expect, it } from 'vitest';
import { extractJsonObject } from './provider.js';
import { buildProviders, providersWithKeys } from './providers.js';

describe('extractJsonObject', () => {
  it('finds the object in a code fence and rejects non-objects', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('[1,2]')).toBeNull();
    expect(extractJsonObject('no json')).toBeNull();
    expect(extractJsonObject('{bad')).toBeNull();
  });
});

describe('buildProviders', () => {
  it('builds only the readers whose key is set, trimming the key', () => {
    expect(Object.keys(buildProviders({}))).toEqual([]);
    expect(Object.keys(buildProviders({ GEMINI_API_KEY: '  ' }))).toEqual([]);
    const both = buildProviders({ GEMINI_API_KEY: ' g-test ', DEEPSEEK_API_KEY: 'd-test' });
    expect(both.gemini?.name).toBe('gemini');
    expect(both.deepseek?.name).toBe('deepseek');
    expect(providersWithKeys({ DEEPSEEK_API_KEY: 'd-test' })).toEqual(['deepseek']);
  });
});

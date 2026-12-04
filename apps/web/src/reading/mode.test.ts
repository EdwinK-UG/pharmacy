import { afterEach, describe, expect, it } from 'vitest';
import {
  effectiveReadingMode,
  getDeviceReadingOverride,
  markReadingNoticeSeen,
  READING_DEVICE_KEY,
  readingNoticeSeen,
  setDeviceReadingOverride,
} from './mode.js';

function fakeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  };
}

afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('reading mode (shop setting + device override)', () => {
  it('the device wins; otherwise the shop; cloud is the shop default', () => {
    expect(effectiveReadingMode('cloud', null)).toBe('cloud');
    expect(effectiveReadingMode('offline', null)).toBe('offline');
    expect(effectiveReadingMode('cloud', 'offline')).toBe('offline');
    expect(effectiveReadingMode('offline', 'cloud')).toBe('cloud');
  });

  it('remembers a device override and ignores junk', () => {
    (globalThis as { localStorage?: Storage }).localStorage = fakeStorage();
    expect(getDeviceReadingOverride()).toBeNull();
    setDeviceReadingOverride('offline');
    expect(getDeviceReadingOverride()).toBe('offline');
    setDeviceReadingOverride(null);
    expect(getDeviceReadingOverride()).toBeNull();
    localStorage.setItem(READING_DEVICE_KEY, 'maybe');
    expect(getDeviceReadingOverride()).toBeNull();
  });

  it('the first-use notice is remembered per device', () => {
    (globalThis as { localStorage?: Storage }).localStorage = fakeStorage();
    expect(readingNoticeSeen()).toBe(false);
    markReadingNoticeSeen();
    expect(readingNoticeSeen()).toBe(true);
  });

  it('works with no storage at all', () => {
    expect(getDeviceReadingOverride()).toBeNull();
    expect(() => setDeviceReadingOverride('cloud')).not.toThrow();
    expect(readingNoticeSeen()).toBe(false);
  });
});

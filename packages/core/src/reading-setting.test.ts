import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_SETTINGS,
  isSettingKey,
  parseSettingValue,
  settingsFromRows,
} from './settings.js';

describe('reading.mode setting (ADR-022)', () => {
  it('defaults to cloud reading for everyone', () => {
    expect(DEFAULT_APP_SETTINGS.reading.mode).toBe('cloud');
    expect(settingsFromRows([]).reading.mode).toBe('cloud');
  });

  it('accepts only cloud or offline, as a known key', () => {
    expect(isSettingKey('reading.mode')).toBe(true);
    expect(parseSettingValue('reading.mode', 'offline')).toBe('offline');
    expect(() => parseSettingValue('reading.mode', 'hybrid')).toThrow();
  });

  it('is read back from a stored row; a bad row is ignored', () => {
    expect(settingsFromRows([{ key: 'reading.mode', value_json: '"offline"' }]).reading.mode).toBe(
      'offline',
    );
    expect(settingsFromRows([{ key: 'reading.mode', value_json: '"nope"' }]).reading.mode).toBe(
      'cloud',
    );
  });
});

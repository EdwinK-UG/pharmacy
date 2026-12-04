import { afterEach, describe, expect, it } from 'vitest';
import {
  getSessionChoice,
  resetReadingChoice,
  setLastAllowance,
  setSessionChoice,
  statusLabel,
} from './choice.js';

afterEach(resetReadingChoice);

describe('reading choice at the capture button', () => {
  it('status chip words', () => {
    expect(statusLabel('cloud', true, null)).toEqual({ text: 'Cloud reading', tone: 'ok' });
    expect(statusLabel('cloud', false, null).text).toBe('Offline: no internet');
    expect(statusLabel('offline', false, null).text).toBe('Offline reading');
    expect(statusLabel('cloud', true, { entitled: true }).text).toBe('Cloud reading');
    expect(statusLabel('cloud', true, { entitled: false, used: 8, limit: 20 }).text).toBe(
      'Trial: 12 left this month',
    );
    expect(statusLabel('cloud', true, { entitled: false, used: 20, limit: 20 }).tone).toBe('low');
  });
  it('a capture choice is kept for the session until cleared', () => {
    setSessionChoice('offline');
    expect(getSessionChoice()).toBe('offline');
    setSessionChoice(null);
    expect(getSessionChoice()).toBeNull();
    setLastAllowance({ entitled: true });
  });
});

import { describe, expect, it } from 'vitest';
import { DASHBOARD_CARDS, loadDashboardCards, saveDashboardCards } from './preferences.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe('dashboard card preferences', () => {
  const defaults = DASHBOARD_CARDS.map(({ id }) => id);

  it('starts with defaults and preserves each user’s selection, including no cards', () => {
    const storage = memoryStorage();
    expect(loadDashboardCards('user-a', storage)).toEqual(defaults);
    saveDashboardCards('user-a', ['sync'], storage);
    saveDashboardCards('user-b', [], storage);
    expect(loadDashboardCards('user-a', storage)).toEqual(['sync']);
    expect(loadDashboardCards('user-b', storage)).toEqual([]);
    expect(loadDashboardCards('user-c', storage)).toEqual(defaults);
  });

  it('ignores unknown and duplicate cards and falls back if preferences cannot be read', () => {
    const storage = memoryStorage();
    storage.setItem('dawa.dashboard.v1.user-a', '["staff","old-card","staff",7]');
    storage.setItem('dawa.dashboard.v1.user-b', 'invalid');
    expect(loadDashboardCards('user-a', storage)).toEqual(['staff']);
    expect(loadDashboardCards('user-b', storage)).toEqual(defaults);
    const unavailable = {
      getItem: () => {
        throw new Error('Storage unavailable');
      },
      setItem: () => {
        throw new Error('Storage unavailable');
      },
    };
    expect(loadDashboardCards('user-a', unavailable)).toEqual(defaults);
    expect(() => saveDashboardCards('user-a', ['staff'], unavailable)).not.toThrow();
  });
});

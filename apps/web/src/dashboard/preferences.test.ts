import { describe, expect, it } from 'vitest';
import {
  loadDashboardChartPins,
  removeDashboardChartPin,
  saveDashboardChartPin,
  type DashboardChartPin,
} from './chart-pins.js';
import { DASHBOARD_CARDS, loadDashboardCards, saveDashboardCards } from './preferences.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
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

describe('dashboard chart preferences', () => {
  const trend = {
    id: 'sales-trend',
    metric: 'net-sales',
    fromDay: '2026-12-01',
    toDay: '2026-12-09',
    channel: 'wholesale',
    style: 'columns',
  } as const satisfies DashboardChartPin;
  const expiry = {
    id: 'near-expiry',
    metric: 'expiry-batches',
    day: '2027-01-01',
    horizonMonths: 6,
  } as const satisfies DashboardChartPin;

  it('saves chart settings separately from existing cards and other users', () => {
    const storage = memoryStorage();
    saveDashboardCards('user-a', ['sync'], storage);
    expect(loadDashboardChartPins('user-a', storage)).toEqual([]);
    expect(saveDashboardChartPin('user-a', trend, storage)).toBe(true);
    expect(saveDashboardChartPin('user-a', expiry, storage)).toBe(true);
    expect(loadDashboardChartPins('user-a', storage)).toEqual([trend, expiry]);
    expect(loadDashboardChartPins('user-b', storage)).toEqual([]);
    expect(removeDashboardChartPin('user-a', 'sales-trend', storage)).toBe(true);
    expect(loadDashboardChartPins('user-a', storage)).toEqual([expiry]);
    expect(loadDashboardCards('user-a', storage)).toEqual(['sync']);
  });

  it('replaces a chart of the same type and ignores corrupt settings independently', () => {
    const storage = memoryStorage();
    saveDashboardChartPin('user-a', trend, storage);
    const updated = { ...trend, metric: 'completed-transactions' } as const;
    saveDashboardChartPin('user-a', updated, storage);
    saveDashboardChartPin('user-a', expiry, storage);
    expect(loadDashboardChartPins('user-a', storage)).toEqual([updated, expiry]);
    storage.setItem('dawa.dashboard.chart.v1.user-a.sales-trend', '{"id":"sales-trend"}');
    expect(loadDashboardChartPins('user-a', storage)).toEqual([expiry]);
  });
});

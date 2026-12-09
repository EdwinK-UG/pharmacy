import type { SalesChannelFilter } from '@dawa/core';
import type { TrendStyle } from '../reports/chart-model.js';

export const DASHBOARD_CHARTS = [
  { id: 'sales-trend', label: 'Sales trend' },
  { id: 'near-expiry', label: 'Near-expiry batches' },
] as const;

export type DashboardChartId = (typeof DASHBOARD_CHARTS)[number]['id'];

export type DashboardChartPin =
  | {
      id: 'sales-trend';
      metric: 'net-sales' | 'completed-transactions';
      fromDay: string;
      toDay: string;
      channel: SalesChannelFilter;
      style: TrendStyle;
    }
  | { id: 'near-expiry'; metric: 'expiry-batches'; day: string; horizonMonths: number };

type ChartStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const keyFor = (userId: string, id: DashboardChartId) => `dawa.dashboard.chart.v1.${userId}.${id}`;

function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function readPin(value: unknown, id: DashboardChartId): DashboardChartPin | null {
  if (!value || typeof value !== 'object') return null;
  const pin = value as Record<string, unknown>;
  if (pin.id !== id) return null;
  if (id === 'sales-trend') {
    const { metric, fromDay, toDay, channel, style } = pin;
    if (
      (metric === 'net-sales' || metric === 'completed-transactions') &&
      isDay(fromDay) &&
      isDay(toDay) &&
      fromDay <= toDay &&
      (channel === 'all' || channel === 'retail' || channel === 'wholesale') &&
      (style === 'line' || style === 'columns')
    ) {
      return { id, metric, fromDay, toDay, channel, style };
    }
  } else {
    const { day, horizonMonths } = pin;
    if (
      pin.metric === 'expiry-batches' &&
      isDay(day) &&
      typeof horizonMonths === 'number' &&
      [6, 12, 18, 24].includes(horizonMonths)
    ) {
      return { id, metric: pin.metric, day, horizonMonths };
    }
  }
  return null;
}

export function loadDashboardChartPins(
  userId: string,
  storage?: ChartStorage,
): DashboardChartPin[] {
  return DASHBOARD_CHARTS.flatMap(({ id }) => {
    try {
      const raw = (storage ?? localStorage).getItem(keyFor(userId, id));
      const pin = raw === null ? null : readPin(JSON.parse(raw), id);
      return pin === null ? [] : [pin];
    } catch {
      return [];
    }
  });
}

export function saveDashboardChartPin(
  userId: string,
  pin: DashboardChartPin,
  storage?: ChartStorage,
): boolean {
  try {
    (storage ?? localStorage).setItem(keyFor(userId, pin.id), JSON.stringify(pin));
    return true;
  } catch {
    return false;
  }
}

export function removeDashboardChartPin(
  userId: string,
  id: DashboardChartId,
  storage?: ChartStorage,
): boolean {
  try {
    (storage ?? localStorage).removeItem(keyFor(userId, id));
    return true;
  } catch {
    return false;
  }
}

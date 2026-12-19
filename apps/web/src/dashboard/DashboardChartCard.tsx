import { toKampalaIsoDate } from '@dawa/core';
import { useEffect, useState } from 'react';
import type { AppLedgerHandle } from '../db/client.js';
import type { ReportChart } from '../reports/chart-model.js';
import { runReportChart } from '../reports/chart-runner.js';
import { formatDay } from '../reports/format.js';
import { ReportChartView } from '../reports/ReportChartView.js';
import type { DashboardChartPin } from './chart-pins.js';

export function DashboardChartCard({
  pin,
  db,
  userId,
}: {
  pin: DashboardChartPin;
  db: AppLedgerHandle['db'];
  userId: string;
}) {
  const [result, setResult] = useState<{ chart: ReportChart; loadedAt: number } | null>();
  useEffect(() => {
    let cancelled = false;
    const now = Date.now();
    const today = toKampalaIsoDate(now);
    // Reports can project today's stock forward, but cannot reconstruct past stock snapshots.
    const asOf = pin.id === 'near-expiry' && pin.day > today ? pin.day : today;
    const params =
      pin.id === 'sales-trend'
        ? {
            fromDay: pin.fromDay,
            toDay: pin.toDay,
            channel: pin.channel,
            day: today,
            horizonMonths: 12,
          }
        : {
            fromDay: today,
            toDay: today,
            channel: 'all' as const,
            day: asOf,
            horizonMonths: pin.horizonMonths,
          };

    void runReportChart(db, pin.metric, params, userId, now)
      .then((chart) => {
        if (cancelled) return;
        if (pin.id === 'near-expiry') {
          chart = {
            ...chart,
            context: `${chart.context} · ${pin.horizonMonths} months from ${formatDay(asOf)}`,
          };
        }
        setResult({ chart, loadedAt: now });
      })
      .catch(() => {
        if (!cancelled) setResult(null);
      });
    return () => {
      cancelled = true;
    };
  }, [db, pin, userId]);

  if (result === undefined) return <p role="status">Loading chart…</p>;
  if (result === null) return <p role="alert">Could not load this chart.</p>;
  return (
    <ReportChartView
      chart={result.chart}
      style={pin.id === 'sales-trend' ? pin.style : 'line'}
      loadedAt={result.loadedAt}
    />
  );
}

import { useId, useState } from 'react';
import {
  CHART_METRICS,
  type ChartPoint,
  type ReportChart,
  type TrendStyle,
} from './chart-model.js';
import { formatBps, formatStamp, groupDigits } from './format.js';

const compact = new Intl.NumberFormat('en-UG', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

type ChartUnit = (typeof CHART_METRICS)[keyof typeof CHART_METRICS]['unit'];

function amount(value: number, unit: ChartUnit): string {
  const digits = groupDigits(value);
  if (unit === 'UGX') return `UGX ${digits}`;
  const singular = unit === 'batches' ? 'batch' : 'transaction';
  return `${digits} ${value === 1 ? singular : unit}`;
}

function bounds(points: readonly ChartPoint[]) {
  const values = points.map((p) => p.value);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  return { min, max, span: max - min || 1 };
}

function Bars({ points, unit }: { points: ChartPoint[]; unit: ChartUnit }) {
  const { min, max, span } = bounds(points);
  const zero = (-min / span) * 100;
  return (
    <ul className="divide-y divide-slate-200">
      {points.map(({ key, label, value }) => (
        <li key={key} className="space-y-1.5 py-2.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
            <span className="min-w-0 break-words text-slate-800">{label}</span>
            <span className="shrink-0 font-medium tabular-nums text-slate-900">
              {amount(value, unit)}
            </span>
          </div>
          <div aria-hidden="true" className="relative h-2 rounded-sm bg-[var(--hover)]">
            {min < 0 && max > 0 && (
              <span
                className="absolute -top-0.5 h-3 border-l border-fg-3"
                style={{ left: `${zero}%` }}
              />
            )}
            <span
              className="absolute h-full rounded-sm bg-area-reports"
              style={{
                left: `${value < 0 ? zero + (value / span) * 100 : zero}%`,
                width: `${(Math.abs(value) / span) * 100}%`,
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

const PLOT = { width: 900, height: 180, pad: 8 };

function Trend({
  points,
  unit,
  style,
}: {
  points: ChartPoint[];
  unit: ChartUnit;
  style: TrendStyle;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const at = selected === null ? undefined : points[selected];
  const { min, max, span } = bounds(points);
  const cell = PLOT.width / points.length;
  const x = (i: number) => cell * (i + 0.5);
  const y = (v: number) => PLOT.pad + ((max - v) / span) * (PLOT.height - PLOT.pad * 2);
  const zero = y(0);
  const ticks = [...new Set([min, 0, max])];
  const labels = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  return (
    <>
      <p className="mb-1 text-xs font-medium text-slate-600">{unit === 'UGX' ? unit : 'Count'}</p>
      <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-2" aria-hidden="true">
        <div className="relative min-w-7 px-1 text-right text-xs tabular-nums text-slate-600">
          {ticks.map((v) => (
            <div
              key={v}
              className="absolute right-0 -translate-y-1/2"
              style={{ top: `${(y(v) / PLOT.height) * 100}%` }}
            >
              {compact.format(v)}
            </div>
          ))}
          <span className="invisible">
            {ticks.map((v) => compact.format(v)).sort((a, b) => b.length - a.length)[0]}
          </span>
        </div>
        <svg
          viewBox={`0 0 ${PLOT.width} ${PLOT.height}`}
          preserveAspectRatio="none"
          className="h-48 w-full overflow-visible text-area-reports sm:h-56"
        >
          {ticks.map((v) => (
            <line
              key={v}
              x1={0}
              x2={PLOT.width}
              y1={y(v)}
              y2={y(v)}
              stroke="currentColor"
              vectorEffect="non-scaling-stroke"
              className={v === 0 ? 'text-fg-3' : 'text-hairline'}
            />
          ))}
          {style === 'columns' ? (
            points.map((p, i) => (
              <rect
                key={p.key}
                x={x(i) - Math.min(cell * 0.32, 32)}
                y={Math.min(zero, y(p.value))}
                width={Math.min(cell * 0.64, 64)}
                height={Math.abs(y(p.value) - zero)}
                fill="currentColor"
              />
            ))
          ) : (
            <polyline
              points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(' ')}
              fill="none"
              stroke="currentColor"
              strokeWidth={3}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {style === 'line' && points.length === 1 && (
            <line
              x1={x(0)}
              x2={x(0)}
              y1={y(points[0]?.value ?? 0) - 1}
              y2={y(points[0]?.value ?? 0) + 1}
              stroke="currentColor"
              strokeWidth={7}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {at && selected !== null && (
            <line
              x1={x(selected)}
              x2={x(selected)}
              y1={0}
              y2={PLOT.height}
              stroke="currentColor"
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {points.map((p, i) => (
            <rect
              key={p.key}
              x={i * cell}
              y={0}
              width={cell}
              height={PLOT.height}
              fill="transparent"
              onPointerEnter={() => setSelected(i)}
              onClick={() => setSelected(i)}
            >
              <title>{`${p.label} · ${amount(p.value, unit)}`}</title>
            </rect>
          ))}
        </svg>
        <div className="col-start-2 mt-1 flex justify-between gap-1 text-xs tabular-nums text-slate-600">
          {labels.map((i) => {
            const point = points[i];
            return point ? <span key={point.key}>{point.label.slice(0, 5)}</span> : null;
          })}
        </div>
      </div>
      <p data-testid="rpt-chart-point" className="mt-2 min-h-4 text-xs tabular-nums text-slate-700">
        {at && `${at.label} · ${amount(at.value, unit)}`}
      </p>
    </>
  );
}

function TrendValues({ points, unit }: { points: ChartPoint[]; unit: ChartUnit }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium text-teal-700">View chart values</summary>
      <table className="mt-2 w-full tabular-nums">
        <thead>
          <tr className="border-b border-slate-200 text-slate-600">
            <th scope="col" className="py-1 text-left">
              Kampala date
            </th>
            <th scope="col" className="py-1 text-right">
              {unit === 'UGX' ? unit : 'Count'}
            </th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.key} className="border-b border-slate-100">
              <th scope="row" className="py-1 text-left font-normal">
                {p.label}
              </th>
              <td className="py-1 text-right">{groupDigits(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

export function ReportChartView({
  chart,
  style,
  loadedAt,
}: {
  chart: ReportChart;
  style: TrendStyle;
  loadedAt?: number;
}) {
  const headingId = useId();
  const { label, unit, trend } = CHART_METRICS[chart.metric];
  const empty = chart.points.length === 0 || chart.points.every((p) => p.value === 0);
  return (
    <section
      data-testid="rpt-chart"
      aria-labelledby={headingId}
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-4 sm:p-5"
    >
      <header>
        <h3 id={headingId} className="text-lg font-semibold text-slate-900">
          {label}
        </h3>
        <p className="mt-1 text-xs text-slate-600">{chart.context}</p>
        {loadedAt !== undefined && (
          <p className="mt-1 text-xs text-slate-600">
            Refreshed from this device’s ledger {formatStamp(loadedAt)} Kampala time
          </p>
        )}
      </header>
      <div>
        <p className="text-xs font-medium text-slate-600">Filtered total</p>
        <p
          data-testid="rpt-chart-total"
          className="text-2xl font-semibold tabular-nums text-slate-900"
        >
          {amount(chart.total, unit)}
        </p>
        {chart.comparison && (
          <p data-testid="rpt-chart-change" className="text-sm text-slate-700">
            {chart.comparison.changeBps > 0 ? '+' : ''}
            {formatBps(chart.comparison.changeBps)}
            {` vs ${chart.comparison.period} (${amount(chart.comparison.priorTotal, unit)})`}
          </p>
        )}
      </div>
      {empty && (
        <p
          data-testid="rpt-chart-empty"
          className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600"
        >
          {chart.points.length === 0
            ? 'No data for these filters.'
            : 'All values are zero for these filters.'}
        </p>
      )}
      {trend ? (
        <>
          {!empty && <Trend points={chart.points} unit={unit} style={style} />}
          {chart.points.length > 0 && <TrendValues points={chart.points} unit={unit} />}
        </>
      ) : (
        chart.points.length > 0 && <Bars points={chart.points} unit={unit} />
      )}
      {chart.note && <p className="text-xs text-slate-600">{chart.note}</p>}
    </section>
  );
}

import {
  addDaysIso,
  toKampalaIsoDate,
  type SalesChannelFilter,
  type SalesGroupBy,
  type ValuationGroupBy,
} from '@dawa/core';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { saveDashboardChartPin } from '../dashboard/chart-pins.js';
import { getAppLedger } from '../db/client.js';
import { useTenantIdentity } from '../tenant.js';
import {
  CHART_METRICS,
  REPORT_CHART_METRICS,
  SALES_CHART_METRICS,
  type ReportChart,
  type TrendStyle,
} from './chart-model.js';
import { formatCell } from './format.js';
import type { ExportIdentity, ReportKind, ReportTable } from './model.js';
import { describeSaved } from '../files/save-file.js';
import {
  defaultParams,
  defaultRange,
  REPORTS,
  runReport,
  type ReportParams,
  type ReportRun,
} from './runner.js';

const ReportChartView = lazy(() =>
  import('./ReportChartView.js').then((module) => ({ default: module.ReportChartView })),
);

const PAGE_ROWS = 200;
type SalesChartMetric = (typeof SALES_CHART_METRICS)[number];

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function Presets({
  today,
  from,
  to,
  sales,
  onPick,
}: {
  today: string;
  from: string;
  to: string;
  sales: boolean;
  onPick: (from: string, to: string) => void;
}) {
  const month = today.slice(0, 7);
  const monthStart = `${month}-01`;
  const lastMonthEnd = addDaysIso(monthStart, -1);
  const presets: { id: string; label: string; from: string; to: string }[] = [
    { id: 'today', label: 'Today', from: today, to: today },
    { id: 'yesterday', label: 'Yesterday', from: addDaysIso(today, -1), to: addDaysIso(today, -1) },
    { id: '7', label: 'Last 7 days', from: addDaysIso(today, -6), to: today },
    { id: '30', label: 'Last 30 days', from: addDaysIso(today, -29), to: today },
    ...(sales
      ? [{ id: '90', label: 'Last 90 days', from: addDaysIso(today, -89), to: today }]
      : []),
    { id: 'month', label: 'This month', from: monthStart, to: today },
    {
      id: 'lastmonth',
      label: 'Last month',
      from: `${lastMonthEnd.slice(0, 7)}-01`,
      to: lastMonthEnd,
    },
    { id: '365', label: 'Last 12 months', from: addDaysIso(today, -364), to: today },
  ];
  return (
    <div className="flex flex-wrap gap-1">
      {presets.map((p) => (
        <button
          key={p.id}
          type="button"
          data-testid={`rpt-preset-${p.id}`}
          aria-pressed={from === p.from && to === p.to}
          onClick={() => onPick(p.from, p.to)}
          className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 aria-pressed:border-accent aria-pressed:bg-[var(--selected)] aria-pressed:text-accent-ink"
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}

type ReportAnswer =
  | { table: ReportRun; tookMs: number }
  | { chart: ReportChart }
  | { error: string };

function TableView({ table, index }: { table: ReportTable; index: number }) {
  const [all, setAll] = useState(false);
  const rows = all ? table.rows : table.rows.slice(0, PAGE_ROWS);
  return (
    <section className="space-y-1" data-testid={`rpt-table-${String(index)}`}>
      {table.heading && <h4 className="text-sm font-semibold text-slate-800">{table.heading}</h4>}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
              {table.columns.map((c, j) => (
                <th
                  key={j}
                  className={`px-3 py-2 font-medium ${c.kind === 'text' ? 'text-left' : 'text-right'}`}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} data-testid="rpt-row" className="border-b border-slate-100 last:border-0">
                {table.columns.map((c, j) => (
                  <td
                    key={j}
                    className={`px-3 py-1.5 ${c.kind === 'text' ? 'text-left' : 'text-right font-mono'}`}
                  >
                    {formatCell(c.kind, r[j] ?? null)}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={table.columns.length} className="px-3 py-4 text-center text-slate-500">
                  Nothing to show for these dates.
                </td>
              </tr>
            )}
          </tbody>
          {table.totals && (
            <tfoot>
              <tr
                data-testid="rpt-totals"
                className="border-t-2 border-slate-300 bg-slate-50 font-semibold"
              >
                {table.columns.map((c, j) => (
                  <td
                    key={j}
                    className={`px-3 py-2 ${c.kind === 'text' ? 'text-left' : 'text-right font-mono'}`}
                  >
                    {formatCell(c.kind, table.totals?.[j] ?? null)}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {table.rows.length > PAGE_ROWS && !all && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="text-xs text-teal-700 underline"
        >
          Show all {table.rows.length.toLocaleString('en-US')} rows
        </button>
      )}
      {table.note && <p className="text-xs text-slate-500">{table.note}</p>}
    </section>
  );
}

/**
 * Business reports (PLAN §11.4): pick a report and a period, read it on screen, export it to Excel
 * or PDF. Read-only: nothing here writes to the ledger. Cost and profit appear only for people
 * with `costs.view`; the core enforces that, the screen just reflects it.
 */
export function ReportsView() {
  const { user, can } = useAuth();
  const tenant = useTenantIdentity();
  const today = toKampalaIsoDate(Date.now());
  const canCosts = can('costs.view');
  const available = REPORTS.filter((r) => !r.costOnly || canCosts);
  const [kind, setKind] = useState<ReportKind>(available[0]?.kind ?? 'day-close');
  const [params, setParams] = useState<ReportParams>(() => defaultParams(today));
  const [showChart, setShowChart] = useState(false);
  const [salesChartMetric, setSalesChartMetric] = useState<SalesChartMetric | null>(null);
  const [trendStyle, setTrendStyle] = useState<TrendStyle>('line');
  const [exporting, setExporting] = useState<'xlsx' | 'pdf' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pinNotice, setPinNotice] = useState<{
    query: typeof query;
    message: string;
    saved: boolean;
  } | null>(null);
  const [tick, setTick] = useState(0);

  const def = REPORTS.find((r) => r.kind === kind) ?? REPORTS[0];
  const actorId = user?.id ?? null;
  const metrics = REPORT_CHART_METRICS[kind];
  const salesMetric =
    salesChartMetric ?? (params.salesGroupBy === 'product' ? 'top-products' : 'net-sales');
  const metric = kind === 'sales' ? salesMetric : metrics?.[0];
  const chartMetric = showChart ? metric : undefined;
  const query = useMemo(
    () => ({ kind, params, actorId, chartMetric, canCosts, tick }),
    [kind, params, actorId, chartMetric, canCosts, tick],
  );
  const [result, setResult] = useState<{ query: typeof query; answer: ReportAnswer } | null>(null);
  const [exportError, setExportError] = useState<{ query: typeof query; text: string } | null>(
    null,
  );
  const answer = result?.query === query ? result.answer : null;
  const table = answer && 'table' in answer ? answer.table : null;
  const doc = table?.doc;
  const chart = answer && 'chart' in answer ? answer.chart : null;
  const error =
    answer && 'error' in answer
      ? answer.error
      : exportError?.query === query
        ? exportError.text
        : null;

  const pickReport = (k: ReportKind) => {
    setKind(k);
    if (!REPORT_CHART_METRICS[k]) setShowChart(false);
    // Stock valuation, expiry exposure and receivables ageing read the position as it stands now:
    // a day in the past (left over from the day-close report) is moved to today.
    const asOfReport = REPORTS.find((r) => r.kind === k)?.inputs.includes('asOf') ?? false;
    setParams((p) => ({
      ...p,
      ...defaultRange(k, today),
      ...(asOfReport && p.day < today ? { day: today } : {}),
    }));
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let answer: ReportAnswer;
      try {
        const { db } = await getAppLedger();
        if (cancelled) return;
        const t0 = performance.now();
        if (query.chartMetric) {
          const { runReportChart } = await import('./chart-runner.js');
          if (cancelled) return;
          answer = {
            chart: await runReportChart(db, query.chartMetric, query.params, query.actorId),
          };
        } else {
          const run = await runReport(db, query.kind, query.params, query.actorId);
          answer = { table: run, tookMs: Math.round(performance.now() - t0) };
        }
      } catch (e) {
        answer = { error: errorMessage(e) };
      }
      if (!cancelled) setResult({ query, answer });
    })();
    return () => {
      cancelled = true;
    };
  }, [query]);

  const doExport = useCallback(
    async (format: 'xlsx' | 'pdf') => {
      if (!table && !chart) return;
      setExporting(format);
      setNotice(null);
      setExportError(null);
      try {
        const identity: ExportIdentity = {
          tradingName: tenant.tradingName,
          legalName: tenant.legalName,
          address: tenant.address,
          tin: tenant.tin,
        };
        // The writers are loaded only now, on the first export.
        const { exportReport, saveExportedFile } = await import('./export/index.js');
        const run = table ?? (await runReport((await getAppLedger()).db, kind, params, actorId));
        const file = await exportReport(run.doc, format, identity, run.rangeSlug);
        const saved = await saveExportedFile(file);
        setNotice(`Saved ${describeSaved(saved)}`);
      } catch (e) {
        setExportError({ query, text: `Export failed: ${errorMessage(e)}` });
      } finally {
        setExporting(null);
      }
    },
    [table, chart, kind, params, actorId, tenant, query],
  );

  const set = <K extends keyof ReportParams>(key: K, value: ReportParams[K]) =>
    setParams((p) => ({ ...p, [key]: value }));
  const uses = (i: (typeof REPORTS)[number]['inputs'][number]) => def?.inputs.includes(i) ?? false;
  function pinChart() {
    if (!actorId || !can('reports.view')) return;
    if (chartMetric === 'net-sales' || chartMetric === 'completed-transactions') {
      const { fromDay, toDay, channel } = params;
      const saved = saveDashboardChartPin(actorId, {
        id: 'sales-trend',
        metric: chartMetric,
        fromDay,
        toDay,
        channel,
        style: trendStyle,
      });
      setPinNotice({ query, saved, message: 'Sales trend pinned to Dashboard.' });
    } else if (chartMetric === 'expiry-batches') {
      const { day, horizonMonths } = params;
      const saved = saveDashboardChartPin(actorId, {
        id: 'near-expiry',
        metric: chartMetric,
        day,
        horizonMonths,
      });
      setPinNotice({ query, saved, message: 'Near-expiry batches pinned to Dashboard.' });
    }
  }

  const dateInput = 'rounded border border-slate-300 px-2 py-1 text-sm';

  return (
    <div className="space-y-4" data-testid="reports-view">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-bold text-slate-900">Reports</h2>
        {!canCosts && (
          <p data-testid="rpt-costs-note" className="text-xs text-slate-500">
            Costs and profit are shown only to people with the &ldquo;See costs and profit&rdquo;
            permission.
          </p>
        )}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="Reports" className="space-y-1">
          {available.map((r) => (
            <button
              key={r.kind}
              type="button"
              data-testid={`rpt-pick-${r.kind}`}
              onClick={() => pickReport(r.kind)}
              className={`block w-full rounded-lg border px-3 py-2 text-left text-sm ${
                kind === r.kind
                  ? 'border-teal-700 bg-teal-50 font-semibold text-teal-900'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {r.label}
            </button>
          ))}
        </nav>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-slate-600">{def?.blurb}</p>
            {metrics && (
              <div
                aria-label="Report view"
                role="group"
                className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 text-sm"
              >
                <button
                  type="button"
                  aria-pressed={!showChart}
                  onClick={() => setShowChart(false)}
                  className="rounded-md px-3 py-1 aria-pressed:bg-[var(--selected)] aria-pressed:font-semibold aria-pressed:text-accent-ink"
                >
                  Table
                </button>
                <button
                  type="button"
                  aria-pressed={showChart}
                  onClick={() => setShowChart(true)}
                  className="rounded-md px-3 py-1 aria-pressed:bg-[var(--selected)] aria-pressed:font-semibold aria-pressed:text-accent-ink"
                >
                  Chart
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-white p-3">
            {chartMetric && kind === 'sales' && (
              <label className="text-xs text-slate-600">
                Metric
                <select
                  className={`${dateInput} block max-w-full`}
                  value={salesMetric}
                  onChange={(e) => setSalesChartMetric(e.target.value as SalesChartMetric)}
                >
                  {SALES_CHART_METRICS.map((option) => (
                    <option key={option} value={option}>
                      {CHART_METRICS[option].label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {chartMetric && CHART_METRICS[chartMetric].trend && (
              <label className="text-xs text-slate-600">
                Chart type
                <select
                  className={`${dateInput} block`}
                  value={trendStyle}
                  onChange={(e) => setTrendStyle(e.target.value as TrendStyle)}
                >
                  <option value="line">Line</option>
                  <option value="columns">Columns</option>
                </select>
              </label>
            )}
            {uses('range') && (
              <>
                <label className="text-xs text-slate-600">
                  From
                  <input
                    type="date"
                    data-testid="rpt-from"
                    className={`${dateInput} block`}
                    value={params.fromDay}
                    max={params.toDay}
                    onChange={(e) => e.target.value && set('fromDay', e.target.value)}
                  />
                </label>
                <label className="text-xs text-slate-600">
                  To
                  <input
                    type="date"
                    data-testid="rpt-to"
                    className={`${dateInput} block`}
                    value={params.toDay}
                    min={params.fromDay}
                    onChange={(e) => e.target.value && set('toDay', e.target.value)}
                  />
                </label>
                <Presets
                  today={today}
                  from={params.fromDay}
                  to={params.toDay}
                  sales={kind === 'sales'}
                  onPick={(from, to) => setParams((p) => ({ ...p, fromDay: from, toDay: to }))}
                />
              </>
            )}
            {(uses('day') || uses('asOf')) && (
              <label className="text-xs text-slate-600">
                {uses('day') ? 'Day' : 'As at'}
                <input
                  type="date"
                  data-testid="rpt-day"
                  className={`${dateInput} block`}
                  value={params.day}
                  min={uses('asOf') ? today : undefined}
                  onChange={(e) => e.target.value && set('day', e.target.value)}
                />
                {uses('asOf') && (
                  <span
                    data-testid="rpt-asof-note"
                    className="mt-0.5 block max-w-56 text-[11px] text-slate-500"
                  >
                    Shows the position as it stands now. A later date projects it forward; past
                    dates are not kept.
                  </span>
                )}
              </label>
            )}
            {uses('groupBy') && !chartMetric && (
              <label className="text-xs text-slate-600">
                Group by
                <select
                  data-testid="rpt-groupby"
                  className={`${dateInput} block`}
                  value={params.salesGroupBy}
                  onChange={(e) => set('salesGroupBy', e.target.value as SalesGroupBy)}
                >
                  <option value="day">Day</option>
                  <option value="product">Product</option>
                  <option value="category">Category</option>
                  <option value="staff">Staff member</option>
                  <option value="channel">Channel</option>
                </select>
              </label>
            )}
            {uses('channel') && (
              <label className="text-xs text-slate-600">
                Channel
                <select
                  data-testid="rpt-channel"
                  className={`${dateInput} block`}
                  value={params.channel}
                  onChange={(e) => set('channel', e.target.value as SalesChannelFilter)}
                >
                  <option value="all">Retail and wholesale</option>
                  <option value="retail">Retail only</option>
                  <option value="wholesale">Wholesale only</option>
                </select>
              </label>
            )}
            {uses('valuationGroup') && (
              <label className="text-xs text-slate-600">
                Group by
                <select
                  data-testid="rpt-valuation-group"
                  className={`${dateInput} block`}
                  value={params.valuationGroupBy}
                  onChange={(e) => set('valuationGroupBy', e.target.value as ValuationGroupBy)}
                >
                  <option value="category">Category</option>
                  <option value="product">Product</option>
                </select>
              </label>
            )}
            {uses('horizon') && (
              <label className="text-xs text-slate-600">
                Look ahead
                <select
                  data-testid="rpt-horizon"
                  className={`${dateInput} block`}
                  value={params.horizonMonths}
                  onChange={(e) => set('horizonMonths', Number(e.target.value))}
                >
                  {[6, 12, 18, 24].map((m) => (
                    <option key={m} value={m}>
                      {m} months
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="ml-auto flex flex-wrap gap-2">
              {(chartMetric === 'net-sales' ||
                chartMetric === 'completed-transactions' ||
                chartMetric === 'expiry-batches') && (
                <button
                  type="button"
                  disabled={!chart}
                  onClick={pinChart}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-50"
                >
                  Pin to Dashboard
                </button>
              )}
              <button
                type="button"
                data-testid="rpt-refresh"
                onClick={() => setTick((t) => t + 1)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              >
                Refresh
              </button>
              <button
                type="button"
                data-testid="rpt-export-xlsx"
                disabled={(!doc && !chart) || exporting !== null}
                onClick={() => void doExport('xlsx')}
                className="rounded-lg border border-teal-700 px-3 py-1.5 text-sm font-medium text-teal-800 disabled:opacity-50"
              >
                {exporting === 'xlsx' ? 'Preparing…' : 'Excel'}
              </button>
              <button
                type="button"
                data-testid="rpt-export-pdf"
                disabled={(!doc && !chart) || exporting !== null}
                onClick={() => void doExport('pdf')}
                className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
              >
                {exporting === 'pdf' ? 'Preparing…' : 'PDF'}
              </button>
            </div>
          </div>

          {error && (
            <div
              data-testid="rpt-error"
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
            >
              {error}
            </div>
          )}
          {pinNotice?.query === query && (
            <p role={pinNotice.saved ? 'status' : 'alert'} className="text-sm">
              {pinNotice.saved ? pinNotice.message : 'Could not pin the chart.'}
            </p>
          )}
          {notice && (
            <div
              data-testid="rpt-notice"
              className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-900"
            >
              {notice}
            </div>
          )}

          {doc && (
            <article data-testid="rpt-doc" data-kind={doc.kind} className="space-y-3">
              <header>
                <h3 className="text-lg font-semibold text-slate-900">{doc.title}</h3>
                <p className="text-sm text-slate-600">{doc.subtitle}</p>
              </header>
              {doc.tables.map((t, i) => (
                <TableView key={`${doc.kind}-${String(i)}`} table={t} index={i} />
              ))}
              <ul
                data-testid="rpt-notes"
                className="list-disc space-y-1 pl-5 text-xs text-slate-500"
              >
                {doc.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
              {answer && 'tookMs' in answer && (
                <p className="text-xs text-slate-400">Calculated in {answer.tookMs} ms.</p>
              )}
            </article>
          )}
          {chart && (
            <Suspense
              fallback={
                <p role="status" className="text-sm text-slate-500">
                  Drawing chart…
                </p>
              }
            >
              <ReportChartView key={chart.metric} chart={chart} style={trendStyle} />
            </Suspense>
          )}
          {!answer && (
            <p role="status" className="text-sm text-slate-500">
              Working it out…
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

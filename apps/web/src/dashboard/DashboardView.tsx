import {
  addDaysIso,
  dailySalesSummary,
  kampalaDayStartIso,
  readDashboardAccess,
  toKampalaIsoDate,
  type DailySalesSummary,
  type DashboardAccess,
} from '@dawa/core';
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { useBackupStatus } from '../backup/status.js';
import { getAppLedger, type AppLedgerHandle } from '../db/client.js';
import { formatDay, formatStamp, groupDigits } from '../reports/format.js';
import { describeSyncStatus, useSyncStatus } from '../sync/service.js';
import { Button, GlassPanel } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import {
  DASHBOARD_CHARTS,
  loadDashboardChartPins,
  removeDashboardChartPin,
  type DashboardChartId,
} from './chart-pins.js';
import {
  DASHBOARD_CARDS,
  loadDashboardCards,
  saveDashboardCards,
  type DashboardCardId,
} from './preferences.js';

const DashboardChartCard = lazy(() =>
  import('./DashboardChartCard.js').then((module) => ({ default: module.DashboardChartCard })),
);

const STAFF_LIMIT = 6;
const noAccessSubscription = () => () => {};
const initialAccessVersion = () => 0;

type Destination = 'reports' | 'audit' | 'devices' | 'backup';

function SyncCard({ onOpen }: { onOpen: () => void }) {
  const sync = useSyncStatus();
  const { label } = describeSyncStatus(sync, Date.now());
  return (
    <GlassPanel as="section" area="reports" className="space-y-2 p-4" aria-label="Device sync">
      <h3 className="text-sm font-semibold">Cloud sync on this device</h3>
      <p className="text-sm text-fg-2">{label}</p>
      {sync.lastSyncedAt !== null && (
        <p className="text-sm text-fg-2">Last successful round: {formatStamp(sync.lastSyncedAt)}</p>
      )}
      <Button variant="ghost" size="sm" onClick={onOpen}>
        Devices &amp; sync
      </Button>
    </GlassPanel>
  );
}

function BackupCard({
  lastBackup,
  onOpen,
}: {
  lastBackup: Extract<DashboardAccess, { canView: true }>['lastBackup'];
  onOpen: () => void;
}) {
  const timestamp = lastBackup && Date.parse(lastBackup.last_at);

  return (
    <GlassPanel as="section" area="reports" className="space-y-2 p-4" aria-label="Last backup">
      <h3 className="text-sm font-semibold">Last backup in this ledger</h3>
      {lastBackup && timestamp !== undefined && Number.isFinite(timestamp) ? (
        <p className="text-sm text-fg-2">
          {formatStamp(timestamp)} · {lastBackup.destination === 'gdrive' ? 'Google Drive' : 'File'}
        </p>
      ) : (
        <p className="text-sm text-fg-2">
          {lastBackup ? 'Backup date unavailable' : 'No backup recorded yet'}
        </p>
      )}
      <Button variant="ghost" size="sm" onClick={onOpen}>
        Backups
      </Button>
    </GlassPanel>
  );
}

type Snapshot = { request: string; summary: DailySalesSummary | null; loadedAt: number };

export function DashboardView({
  userId,
  stockVersion,
  onOpen,
}: {
  userId: string;
  stockVersion: number;
  onOpen: (destination: Destination) => void;
}) {
  const [ledger, setLedger] = useState<AppLedgerHandle | null>();
  const [cards, setCards] = useState(() => loadDashboardCards(userId));
  const [pins, setPins] = useState(() => loadDashboardChartPins(userId));
  const [pinError, setPinError] = useState(false);
  const [chartRefresh, setChartRefresh] = useState(0);
  const [period, setPeriod] = useState<'today' | 'yesterday'>('today');
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [checkedAccess, setCheckedAccess] = useState<{
    request: string;
    access: DashboardAccess | null;
  } | null>(null);
  const { changed: backupVersion } = useBackupStatus();
  const accessVersion = useSyncExternalStore(
    ledger?.bus.subscribeAccessChanges ?? noAccessSubscription,
    ledger?.bus.getAccessVersion ?? initialAccessVersion,
    initialAccessVersion,
  );
  const accessRequest = `${userId}:${stockVersion}:${backupVersion}:${accessVersion}`;
  const access = checkedAccess?.request === accessRequest ? checkedAccess.access : null;
  const showSales = cards.includes('net-sales');
  const showCount = cards.includes('sales-count');
  const showStaff = cards.includes('staff');
  const showSync = cards.includes('sync');
  const showBackup = access?.canView === true && access.canManageBackup && cards.includes('backup');
  const showSummary = access?.canView === true && (showSales || showCount || showStaff);
  const [today, setToday] = useState(() => toKampalaIsoDate(Date.now()));
  const day = period === 'today' ? today : addDaysIso(today, -1);
  const request = `${day}:${stockVersion}:${refresh}:${accessVersion}:${String(showStaff)}`;
  const summary = snapshot?.request === request ? snapshot.summary : null;
  const isLoading = showSummary && snapshot?.request !== request;

  useEffect(() => {
    let cancelled = false;
    void getAppLedger().then(
      (handle) => {
        if (!cancelled) setLedger(handle);
      },
      () => {
        if (!cancelled) setLedger(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!ledger) return;
    let cancelled = false;
    void readDashboardAccess(ledger.db, userId)
      .then((result) => {
        if (!cancelled) setCheckedAccess({ request: accessRequest, access: result });
      })
      .catch(() => {
        if (!cancelled) setCheckedAccess({ request: accessRequest, access: null });
      });
    return () => {
      cancelled = true;
    };
  }, [accessRequest, ledger, userId]);

  useEffect(() => {
    if (!showSummary) return;
    const updateDay = () => setToday(toKampalaIsoDate(Date.now()));
    updateDay();
    const nextDay = Date.parse(kampalaDayStartIso(addDaysIso(today, 1)));
    const timer = window.setTimeout(updateDay, Math.max(1, nextDay - Date.now()));
    document.addEventListener('visibilitychange', updateDay);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', updateDay);
    };
  }, [showSummary, today]);

  useEffect(() => {
    if (!showSummary || !ledger) return;
    let cancelled = false;
    void dailySalesSummary(ledger.db, { day, actorUserId: userId, includeStaff: showStaff })
      .then((result) => {
        if (!cancelled) setSnapshot({ request, summary: result, loadedAt: Date.now() });
      })
      .catch(() => {
        if (!cancelled) setSnapshot({ request, summary: null, loadedAt: Date.now() });
      });
    return () => {
      cancelled = true;
    };
  }, [day, ledger, request, showStaff, showSummary, userId]);

  function toggleCard(id: DashboardCardId) {
    const next = cards.includes(id) ? cards.filter((card) => card !== id) : [...cards, id];
    setCards(next);
    saveDashboardCards(userId, next);
  }

  function removePin(id: DashboardChartId) {
    if (removeDashboardChartPin(userId, id)) {
      setPins((current) => current.filter((pin) => pin.id !== id));
      setPinError(false);
    } else {
      setPinError(true);
    }
  }

  if (access?.canView !== true) {
    let message = 'Loading dashboard…';
    if (ledger === null || checkedAccess?.request === accessRequest) {
      message =
        access === null
          ? 'Could not open the dashboard.'
          : 'You are not allowed to open the dashboard.';
    }
    return (
      <p role="status" className="text-sm text-fg-2">
        {message}
      </p>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5" data-testid="dashboard-view">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold">Dashboard</h2>
          <p className="mt-1 text-sm text-fg-2">
            Activity recorded on this device, including changes it has received from other tills.
          </p>
        </div>
        <details className="ds-glass px-3 py-2" data-level="1">
          <summary className="cursor-pointer text-sm font-semibold">Choose cards</summary>
          <fieldset className="mt-3 space-y-2">
            <legend className="sr-only">Dashboard cards on this device</legend>
            {DASHBOARD_CARDS.filter(({ id }) => id !== 'backup' || access.canManageBackup).map(
              ({ id, label }) => (
                <label key={id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={cards.includes(id)}
                    onChange={() => toggleCard(id)}
                  />
                  {label}
                </label>
              ),
            )}
            {DASHBOARD_CHARTS.filter(({ id }) => pins.some((pin) => pin.id === id)).map(
              ({ id, label }) => (
                <label key={id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked onChange={() => removePin(id)} />
                  {label}
                </label>
              ),
            )}
          </fieldset>
          {pinError && (
            <p role="alert" className="mt-2 text-sm">
              Could not remove the pinned chart.
            </p>
          )}
        </details>
      </header>

      <nav aria-label="Business records" className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => onOpen('reports')}>
          <Icon name="chart" size={16} /> Reports
        </Button>
        {access.canViewAudit && (
          <Button variant="secondary" size="sm" onClick={() => onOpen('audit')}>
            <Icon name="doc" size={16} /> Audit log
          </Button>
        )}
      </nav>

      {showSummary && (
        <section aria-label="Sales activity" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={period === 'today' ? 'tonal' : 'secondary'}
              aria-pressed={period === 'today'}
              onClick={() => setPeriod('today')}
            >
              Today
            </Button>
            <Button
              size="sm"
              variant={period === 'yesterday' ? 'tonal' : 'secondary'}
              aria-pressed={period === 'yesterday'}
              onClick={() => setPeriod('yesterday')}
            >
              Yesterday
            </Button>
            <span className="text-sm text-fg-2">{formatDay(day)} · Kampala</span>
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              disabled={isLoading}
              onClick={() => setRefresh((value) => value + 1)}
            >
              Refresh figures
            </Button>
          </div>

          {isLoading ? (
            <p role="status" className="text-sm text-fg-2">
              Loading sales activity…
            </p>
          ) : summary === null ? (
            <p role="alert" className="text-sm text-fg-2">
              Could not load sales activity. Try refreshing the figures.
            </p>
          ) : (
            <>
              {(showSales || showCount) && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {showSales && (
                    <GlassPanel
                      as="section"
                      area="reports"
                      className="space-y-2 p-5"
                      aria-label="Net sales"
                    >
                      <h3 className="text-sm font-semibold">Net sales</h3>
                      <p className="text-2xl font-bold tabular-nums">
                        UGX {groupDigits(summary.revenueUgx)}
                      </p>
                      <p className="text-sm text-fg-2">
                        After discounts and returns, before tax and rounding
                      </p>
                    </GlassPanel>
                  )}
                  {showCount && (
                    <GlassPanel
                      as="section"
                      area="reports"
                      className="space-y-2 p-5"
                      aria-label="Completed sales"
                    >
                      <h3 className="text-sm font-semibold">Completed sales</h3>
                      <p className="text-2xl font-bold tabular-nums">
                        {groupDigits(summary.salesCount)}
                      </p>
                      <p className="text-sm text-fg-2">Retail sales and wholesale invoices</p>
                    </GlassPanel>
                  )}
                </div>
              )}
              {showStaff && (
                <GlassPanel
                  as="section"
                  area="reports"
                  className="space-y-2 p-4"
                  aria-label="Sales by staff"
                >
                  <h3 className="text-sm font-semibold">Sales by staff</h3>
                  {summary.staff.length === 0 ? (
                    <p className="text-sm text-fg-2">No sales activity for this day.</p>
                  ) : (
                    <table className="w-full text-sm">
                      <thead className="text-fg-2">
                        <tr>
                          <th scope="col" className="py-2 text-left font-medium">
                            Staff
                          </th>
                          <th scope="col" className="px-2 py-2 text-right font-medium">
                            Sales
                          </th>
                          <th scope="col" className="py-2 text-right font-medium">
                            Net sales (UGX)
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.staff.slice(0, STAFF_LIMIT).map((staff) => (
                          <tr key={staff.id}>
                            <th
                              scope="row"
                              className="py-1.5 text-left font-medium [overflow-wrap:anywhere]"
                            >
                              {staff.name}
                            </th>
                            <td className="px-2 py-1.5 text-right tabular-nums">
                              {groupDigits(staff.salesCount)}
                            </td>
                            <td className="py-1.5 text-right tabular-nums">
                              {groupDigits(staff.revenueUgx)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {summary.staff.length > STAFF_LIMIT && (
                    <Button variant="ghost" size="sm" onClick={() => onOpen('reports')}>
                      Open Reports for all staff
                    </Button>
                  )}
                </GlassPanel>
              )}
              {snapshot && (
                <p className="text-xs text-fg-2">
                  Figures refreshed {formatStamp(snapshot.loadedAt)} Kampala time
                </p>
              )}
            </>
          )}
        </section>
      )}

      {(showSync || showBackup) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {showSync && <SyncCard onOpen={() => onOpen('devices')} />}
          {showBackup && (
            <BackupCard lastBackup={access.lastBackup} onOpen={() => onOpen('backup')} />
          )}
        </div>
      )}
      {ledger && pins.length > 0 && (
        <section
          aria-label="Pinned charts"
          className="space-y-3"
          data-testid="dashboard-pinned-charts"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-lg font-semibold">Pinned charts</h3>
            <Button size="sm" variant="ghost" onClick={() => setChartRefresh((value) => value + 1)}>
              Refresh charts
            </Button>
          </div>
          <Suspense fallback={<p role="status">Loading charts…</p>}>
            {pins.map((pin) => (
              <DashboardChartCard
                key={`${pin.id}:${accessRequest}:${chartRefresh}`}
                pin={pin}
                db={ledger.db}
                userId={userId}
              />
            ))}
          </Suspense>
        </section>
      )}
      {!showSummary && !showSync && !showBackup && pins.length === 0 && (
        <p className="text-sm text-fg-2">Use Choose cards to add something to your dashboard.</p>
      )}
    </div>
  );
}

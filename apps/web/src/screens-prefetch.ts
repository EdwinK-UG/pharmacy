/**
 * Warms the screens that load on first use (PERF1), a few seconds after start-up and one at a time
 * when the browser is idle, so the first click on Receive, Products, Reports ... opens at once
 * instead of fetching and compiling its code at that moment. The same module specifiers as the lazy
 * imports in `App.tsx`, so the bundler shares one chunk each. Best effort: a failure is ignored
 * (the click then loads the screen as it would have anyway).
 */
const SCREENS: ReadonlyArray<() => Promise<unknown>> = [
  () => import('./products/ProductsView.js'),
  () => import('./patients/PatientsView.js'),
  () => import('./receiving/ReceivingView.js'),
  () => import('./components/QuickAddProductModal.js'),
  () => import('./wholesale/WholesaleDesk.js'),
  () => import('./reports/ReportsView.js'),
  () => import('./alerts/AlertsView.js'),
  () => import('./auth/UsersView.js'),
  () => import('./auth/AuditView.js'),
  () => import('./backup/BackupView.js'),
  () => import('./licence/LicencePanel.js'),
];

/** The Add product form is the one most likely to be opened early (Alt+N): warm it first, soon. */
export function prefetchQuickAddSoon(delayMs = 1_500): () => void {
  const t = window.setTimeout(() => {
    void import('./components/QuickAddProductModal.js').catch(() => undefined);
  }, delayMs);
  return () => window.clearTimeout(t);
}

/** Starts the warm-up after `delayMs`; returns a cancel function. */
export function prefetchScreensLater(delayMs = 6_000): () => void {
  let cancelled = false;
  let timer: number | undefined;
  const w = window as unknown as {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
  };
  const next = (i: number) => {
    if (cancelled || i >= SCREENS.length) return;
    const load = SCREENS[i];
    if (!load) return;
    void load().then(
      () => schedule(i + 1),
      () => schedule(i + 1),
    );
  };
  const schedule = (i: number) => {
    if (cancelled) return;
    if (typeof w.requestIdleCallback === 'function') {
      w.requestIdleCallback(() => next(i), { timeout: 3_000 });
    } else {
      timer = window.setTimeout(() => next(i), 200);
    }
  };
  timer = window.setTimeout(() => schedule(0), delayMs);
  return () => {
    cancelled = true;
    if (timer !== undefined) window.clearTimeout(timer);
  };
}

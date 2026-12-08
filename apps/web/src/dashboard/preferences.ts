export const DASHBOARD_CARDS = [
  { id: 'net-sales', label: 'Net sales' },
  { id: 'sales-count', label: 'Completed sales' },
  { id: 'staff', label: 'Sales by staff' },
  { id: 'sync', label: 'Device sync' },
  { id: 'backup', label: 'Last backup' },
] as const;

export type DashboardCardId = (typeof DASHBOARD_CARDS)[number]['id'];
type DashboardStorage = Pick<Storage, 'getItem' | 'setItem'>;
const keyFor = (userId: string) => `dawa.dashboard.v1.${userId}`;

export function loadDashboardCards(userId: string, storage?: DashboardStorage): DashboardCardId[] {
  try {
    const raw = (storage ?? localStorage).getItem(keyFor(userId));
    const saved: unknown = raw === null ? null : JSON.parse(raw);
    if (Array.isArray(saved)) {
      return DASHBOARD_CARDS.filter(({ id }) => saved.includes(id)).map(({ id }) => id);
    }
  } catch {
    // Unavailable storage or an unreadable preference: use the defaults for this visit.
  }
  return DASHBOARD_CARDS.map(({ id }) => id);
}

export function saveDashboardCards(
  userId: string,
  cards: DashboardCardId[],
  storage?: DashboardStorage,
): void {
  try {
    (storage ?? localStorage).setItem(keyFor(userId), JSON.stringify(cards));
  } catch {
    // Keep the current selection on screen when this device cannot save it.
  }
}

import { kampalaParts } from '@dawa/notify';

/** `dd/mm/yyyy HH:mm` in Africa/Kampala (HANDOFF §8: dates display as dd/mm/yyyy). */
export function formatKampala(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const p = kampalaParts(ms);
  const hh = String(Math.floor(p.minutes / 60)).padStart(2, '0');
  const mm = String(p.minutes % 60).padStart(2, '0');
  return `${p.date.slice(8, 10)}/${p.date.slice(5, 7)}/${p.date.slice(0, 4)} ${hh}:${mm}`;
}

/**
 * `HH:mm` (24 h) in Africa/Kampala, for "Last checked". The browser's own clock zone and locale
 * are not used: a PC set to another zone or to 12-hour time showed another time (T61).
 */
export function formatKampalaTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const p = kampalaParts(ms);
  const hh = String(Math.floor(p.minutes / 60)).padStart(2, '0');
  const mm = String(p.minutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export const SEVERITY_STYLE: Record<string, string> = {
  critical: 'bg-red-100 text-red-800 border-red-200',
  warning: 'bg-amber-100 text-amber-800 border-amber-200',
  info: 'bg-sky-100 text-sky-800 border-sky-200',
};

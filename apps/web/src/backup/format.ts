import { kampalaParts } from '@dawa/notify';

/** `dd/mm/yyyy HH:mm` in Africa/Kampala (HANDOFF §8). */
export function formatWhen(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const p = kampalaParts(ms);
  const hh = String(Math.floor(p.minutes / 60)).padStart(2, '0');
  const mm = String(p.minutes % 60).padStart(2, '0');
  return `${p.date.slice(8, 10)}/${p.date.slice(5, 7)}/${p.date.slice(0, 4)} ${hh}:${mm}`;
}

export function ago(iso: string, nowMs: number = Date.now()): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const mins = Math.max(0, Math.floor((nowMs - ms) / 60_000));
  if (mins < 2) return 'just now';
  if (mins < 120) return `${String(mins)} minutes ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${String(hours)} hours ago`;
  return `${String(Math.floor(hours / 24))} days ago`;
}

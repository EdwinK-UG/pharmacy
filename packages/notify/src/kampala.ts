/**
 * Africa/Kampala wall-clock helpers. East Africa Time is UTC+3 all year (no daylight saving),
 * so a fixed offset is exact. Quiet hours and digest times are always in Kampala time.
 */
export const KAMPALA_OFFSET_MINUTES = 180;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

export interface KampalaParts {
  /** `YYYY-MM-DD` in Kampala. */
  date: string;
  /** Minutes since local midnight (0–1439). */
  minutes: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
}

export function kampalaParts(ms: number): KampalaParts {
  const local = new Date(ms + KAMPALA_OFFSET_MINUTES * MS_PER_MINUTE);
  const date = local.toISOString().slice(0, 10);
  return {
    date,
    minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
    weekday: local.getUTCDay(),
  };
}

/** Parses `HH:MM` (24 h) into minutes since midnight. Throws on anything else. */
export function parseHm(value: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!m) throw new RangeError(`Invalid time "${value}", expected HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** The instant (epoch ms) of `minutes` after local midnight on Kampala date `dateIso`. */
export function kampalaInstant(dateIso: string, minutes: number): number {
  const [y, mo, d] = dateIso.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, mo - 1, d) + minutes * MS_PER_MINUTE - KAMPALA_OFFSET_MINUTES * MS_PER_MINUTE;
}

export function addDaysToIsoDate(dateIso: string, days: number): string {
  const [y, mo, d] = dateIso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

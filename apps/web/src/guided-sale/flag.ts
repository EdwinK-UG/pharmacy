/**
 * Experimental guided sale (docs/design/guided-sale/PLAN.md): the small, always-loaded part.
 *
 * Everything else (the counter panel, the owner screen, the recorder) is loaded on demand, only
 * when the owner has switched the feature on. This file stays tiny so the till pays nothing for it.
 */
import { resolveGuidedSaleMode, type GuidedSaleMode, type GuidedSaleSettings } from '@dawa/core';

/** Today's date in Kampala (UTC+3, no daylight saving), as YYYY-MM-DD. */
export function kampalaToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + 3 * 3_600_000).toISOString().slice(0, 10);
}

/** Which guide this person sees at the counter today: full, light or none. */
export function guideModeFor(
  settings: GuidedSaleSettings | undefined,
  userId: string | null | undefined,
  todayIso: string = kampalaToday(),
): GuidedSaleMode {
  if (!settings?.enabled || !userId) return 'off';
  return resolveGuidedSaleMode(settings, userId, todayIso);
}

const EXPERIMENTS_KEY = 'dawa.experiments';
export const GUIDED_SALE_EXPERIMENT = 'guided-sale';

/**
 * Shows the owner screen on this device before the feature is switched on, so an owner can try
 * it: open the app once with `?experiments=guided-sale` (remembered on this device), or
 * `?experiments=` to forget it. Nothing here changes what the till does.
 */
export function guidedSaleExperimentOn(): boolean {
  try {
    const param = new URLSearchParams(window.location.search).get('experiments');
    if (param !== null) {
      if (param.split(',').includes(GUIDED_SALE_EXPERIMENT)) {
        window.localStorage.setItem(EXPERIMENTS_KEY, GUIDED_SALE_EXPERIMENT);
      } else {
        window.localStorage.removeItem(EXPERIMENTS_KEY);
      }
    }
    return (window.localStorage.getItem(EXPERIMENTS_KEY) ?? '')
      .split(',')
      .includes(GUIDED_SALE_EXPERIMENT);
  } catch {
    return false;
  }
}

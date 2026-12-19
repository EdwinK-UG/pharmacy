/**
 * Experimental guided sale (docs/design/guided-sale/PLAN.md): the small, always-loaded part.
 *
 * Everything else (the counter panel, the owner screen, the recorder) is loaded on demand, only
 * when the owner has switched the feature on. This file stays tiny so the till pays nothing for it.
 */
import { isTauriRuntime } from '../pwa.js';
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

const BROWSER_WHISPER = 'whisper-browser';

// This owner test lasts only for the URL that requested it, even on a shared till.
export function browserWhisperOn(role?: string | null) {
  return (
    role === 'owner' &&
    !isTauriRuntime() &&
    typeof window !== 'undefined' &&
    parseExperimentList(new URLSearchParams(window.location.search).get('experiments')).includes(
      BROWSER_WHISPER,
    )
  );
}

const EXPERIMENTS_KEY = 'dawa.experiments';
export const GUIDED_SALE_EXPERIMENT = 'guided-sale';
export const VOICE_SALE_EXPERIMENT = 'voice-sale';

function parseExperimentList(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Syncs `?experiments=...` from the URL into `localStorage["dawa.experiments"]`, supporting
 * multiple comma-separated experiments at once (`?experiments=guided-sale,voice-sale`, or turning
 * on one after another without dropping earlier ones). `?experiments=` (empty) clears all.
 */
export function experimentOn(name: string): boolean {
  try {
    const param = new URLSearchParams(window.location.search).get('experiments');
    if (param !== null) {
      const incoming = parseExperimentList(param);
      if (incoming.length === 0) {
        window.localStorage.removeItem(EXPERIMENTS_KEY);
      } else if (incoming.some((item) => item !== BROWSER_WHISPER)) {
        const merged = new Set([
          ...parseExperimentList(window.localStorage.getItem(EXPERIMENTS_KEY)),
          ...incoming.filter((item) => item !== BROWSER_WHISPER),
        ]);
        window.localStorage.setItem(EXPERIMENTS_KEY, [...merged].join(','));
      }
    }
    return parseExperimentList(window.localStorage.getItem(EXPERIMENTS_KEY)).includes(name);
  } catch {
    return false;
  }
}

/**
 * Shows the guided-sale owner screen on this device before the feature is switched on:
 * `?experiments=guided-sale` (remembered on this device), or `?experiments=` to clear all.
 */
export function guidedSaleExperimentOn(): boolean {
  return experimentOn(GUIDED_SALE_EXPERIMENT);
}

/**
 * Shows the voice-sale owner screen on this device before the feature is switched on:
 * `?experiments=voice-sale` (remembered on this device), or `?experiments=` to clear all.
 */
export function voiceSaleExperimentOn(): boolean {
  return experimentOn(VOICE_SALE_EXPERIMENT);
}

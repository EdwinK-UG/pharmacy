import { useSyncExternalStore } from 'react';

/**
 * Appearance: colour theme and "Reduce effects" (performance mode).
 *
 * Reduce effects replaces backdrop blur with solid, slightly translucent fills and switches off
 * non-essential animation (see "2. REDUCED EFFECTS" in ds.css). It exists so the till stays fast on
 * a low-end PC or tablet: the counter must never get slower because of the look.
 *
 *   pref 'auto' (default): on when the device looks low-end or the OS asks for less
 *     - navigator.deviceMemory <= 4 (GB)
 *     - navigator.hardwareConcurrency <= 4
 *     - a measured frame time that is slow (median > 24 ms over ~30 frames, taken once and kept)
 *     - prefers-reduced-motion, prefers-reduced-transparency or prefers-contrast: more
 *   pref 'on' / 'off': the owner's choice wins.
 *
 * The choice is kept on this device only (localStorage); nothing leaves the device.
 */

export type ThemePref = 'system' | 'light' | 'dark';
export type EffectsPref = 'auto' | 'on' | 'off';

export interface AppearancePrefs {
  theme: ThemePref;
  effects: EffectsPref;
}

/** What the device told us. `frameMs` is null until a measurement exists. */
export interface DeviceSignals {
  deviceMemoryGb: number | null;
  cores: number | null;
  reducedMotion: boolean;
  reducedTransparency: boolean;
  moreContrast: boolean;
  frameMs: number | null;
}

export interface EffectsDecision {
  reduced: boolean;
  /** Plain-language reason, shown in the Appearance menu. */
  reason: string;
}

export interface AppearanceState {
  prefs: AppearancePrefs;
  signals: DeviceSignals;
  decision: EffectsDecision;
}

const STORAGE_KEY = 'dawa.appearance.v1';
const FRAME_KEY = 'dawa.frameMs.v1';
const FRAME_TTL_MS = 7 * 86_400_000;
export const SLOW_FRAME_MS = 24;
export const LOW_MEMORY_GB = 4;
export const LOW_CORES = 4;

export const DEFAULT_PREFS: AppearancePrefs = { theme: 'system', effects: 'auto' };

/** Pure: should effects be reduced, and why? */
export function decideEffects(pref: EffectsPref, s: DeviceSignals): EffectsDecision {
  if (pref === 'on') return { reduced: true, reason: 'Turned on by you.' };
  if (pref === 'off') return { reduced: false, reason: 'Turned off by you.' };
  if (s.reducedMotion) {
    return { reduced: true, reason: 'Your system asks for reduced motion.' };
  }
  if (s.reducedTransparency) {
    return { reduced: true, reason: 'Your system asks for reduced transparency.' };
  }
  if (s.moreContrast) {
    return { reduced: true, reason: 'Your system asks for higher contrast.' };
  }
  if (s.deviceMemoryGb !== null && s.deviceMemoryGb <= LOW_MEMORY_GB) {
    return {
      reduced: true,
      reason: `This device reports ${String(s.deviceMemoryGb)} GB of memory or less.`,
    };
  }
  if (s.cores !== null && s.cores <= LOW_CORES) {
    return {
      reduced: true,
      reason: `This device has ${String(s.cores)} processor cores or fewer.`,
    };
  }
  if (s.frameMs !== null && s.frameMs > SLOW_FRAME_MS) {
    return {
      reduced: true,
      reason: `Screen updates were slow when measured (${String(Math.round(s.frameMs))} ms per frame).`,
    };
  }
  return { reduced: false, reason: 'This device looks fast enough for the full look.' };
}

function readStoredPrefs(): AppearancePrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const o = JSON.parse(raw) as Partial<AppearancePrefs>;
    return {
      theme: o.theme === 'light' || o.theme === 'dark' ? o.theme : 'system',
      effects: o.effects === 'on' || o.effects === 'off' ? o.effects : 'auto',
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function readStoredFrameMs(): number | null {
  try {
    const raw = localStorage.getItem(FRAME_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as { ms?: number; at?: number };
    if (typeof o.ms !== 'number' || typeof o.at !== 'number') return null;
    return Date.now() - o.at < FRAME_TTL_MS ? o.ms : null;
  } catch {
    return null;
  }
}

function media(query: string): boolean {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function readSignals(frameMs: number | null): DeviceSignals {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const mem = (nav as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory;
  const cores = nav?.hardwareConcurrency;
  return {
    deviceMemoryGb: typeof mem === 'number' ? mem : null,
    cores: typeof cores === 'number' && cores > 0 ? cores : null,
    reducedMotion: media('(prefers-reduced-motion: reduce)'),
    reducedTransparency: media('(prefers-reduced-transparency: reduce)'),
    moreContrast: media('(prefers-contrast: more)'),
    frameMs,
  };
}

/** Median frame interval over `frames` animation frames (ms). Resolves null if the tab is hidden. */
export function measureFrameMs(frames = 30, timeoutMs = 2500): Promise<number | null> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function' || document.hidden) {
      resolve(null);
      return;
    }
    const deltas: number[] = [];
    let last = 0;
    const started = performance.now();
    const tick = (t: number) => {
      if (last > 0) deltas.push(t - last);
      last = t;
      if (document.hidden || performance.now() - started > timeoutMs) {
        resolve(deltas.length >= 10 ? medianOf(deltas) : null);
        return;
      }
      if (deltas.length >= frames) resolve(medianOf(deltas));
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function medianOf(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

/* ---- a tiny external store ---- */

let state: AppearanceState = initialState();
const listeners = new Set<() => void>();
let measuring = false;

function initialState(): AppearanceState {
  const prefs = typeof localStorage === 'undefined' ? DEFAULT_PREFS : readStoredPrefs();
  const signals = readSignals(typeof localStorage === 'undefined' ? null : readStoredFrameMs());
  return { prefs, signals, decision: decideEffects(prefs.effects, signals) };
}

function applyToDocument(s: AppearanceState): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (s.prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', s.prefs.theme);
  root.setAttribute('data-effects', s.decision.reduced ? 'reduced' : 'full');
}

function commit(next: AppearanceState): void {
  state = next;
  applyToDocument(state);
  for (const l of listeners) l();
}

function recompute(prefs: AppearancePrefs, signals: DeviceSignals): void {
  commit({ prefs, signals, decision: decideEffects(prefs.effects, signals) });
}

export function setAppearance(patch: Partial<AppearancePrefs>): void {
  const prefs = { ...state.prefs, ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Private mode or storage blocked: the choice lasts until the page is closed.
  }
  recompute(prefs, state.signals);
}

/**
 * Applies the stored choice to <html> right away (call before the first render, so there is no flash)
 * and keeps it in step with the OS preferences. Returns a cleanup function.
 */
export function initAppearance(): () => void {
  state = initialState();
  applyToDocument(state);
  const queries = [
    '(prefers-reduced-motion: reduce)',
    '(prefers-reduced-transparency: reduce)',
    '(prefers-contrast: more)',
  ].map((q) => (typeof window.matchMedia === 'function' ? window.matchMedia(q) : null));
  const onChange = () => recompute(state.prefs, readSignals(state.signals.frameMs));
  for (const q of queries) q?.addEventListener?.('change', onChange);
  return () => {
    for (const q of queries) q?.removeEventListener?.('change', onChange);
  };
}

/**
 * Takes the one-off frame-time measurement (auto mode only, and only when the other signals did not
 * already decide). It runs once the app is idle, never during a sale, and its result is kept for a
 * week. Returns true if the measurement switched reduced effects on.
 */
export async function measureDeviceOnce(): Promise<boolean> {
  if (measuring || state.prefs.effects !== 'auto' || state.signals.frameMs !== null) return false;
  if (state.decision.reduced) return false;
  measuring = true;
  try {
    const ms = await measureFrameMs();
    if (ms === null) return false;
    try {
      localStorage.setItem(FRAME_KEY, JSON.stringify({ ms, at: Date.now() }));
    } catch {
      // Not kept; measured again next start.
    }
    const before = state.decision.reduced;
    recompute(state.prefs, { ...state.signals, frameMs: ms });
    return !before && state.decision.reduced;
  } finally {
    measuring = false;
  }
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAppearance(): AppearanceState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

/** Test hook: read the current decision without React. */
export function currentAppearance(): AppearanceState {
  return state;
}

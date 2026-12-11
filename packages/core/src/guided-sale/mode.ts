import { z } from 'zod';
import { diffDaysIso } from '../reports/dates.js';
import {
  GuidedSaleUserModeSchema,
  type GuidedSaleSettings,
  type GuidedSaleUserMode,
} from '../settings.js';

/**
 * Which guide a person sees today (PLAN §4). Pure: the settings come from the read the app already
 * does at sign-in, so working this out costs no database query.
 *
 * - `full`: the panel is open with every step.
 * - `light`: a one-line strip that opens on tap and nudges skipped steps.
 * - `off`: nothing renders and nothing is recorded.
 *
 * `taper` is full for `taperDays` from the day the owner chose it for that person, then light. It
 * never switches itself off (the conversation: "all the time" vs "they become dependent").
 */
export type GuidedSaleMode = 'full' | 'light' | 'off';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const GuidedSaleUserEntrySchema = z.object({
  mode: GuidedSaleUserModeSchema,
  /** Kampala day the owner set this mode; the taper counts from it. */
  since: z.string().regex(DAY_RE).nullable(),
});
export type GuidedSaleUserEntry = z.infer<typeof GuidedSaleUserEntrySchema>;

export const GuidedSaleUserModesSchema = z.record(
  z.string().min(1).max(80),
  GuidedSaleUserEntrySchema,
);
export type GuidedSaleUserModes = z.infer<typeof GuidedSaleUserModesSchema>;

/** Never throws: a damaged or empty value reads as "no one has their own mode". */
export function parseGuidedSaleUserModes(json: string): GuidedSaleUserModes {
  if (!json.trim()) return {};
  try {
    const parsed = GuidedSaleUserModesSchema.safeParse(JSON.parse(json) as unknown);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The JSON text to save; throws when an entry is invalid (the owner screen shows the message). */
export function serializeGuidedSaleUserModes(modes: GuidedSaleUserModes): string {
  return JSON.stringify(GuidedSaleUserModesSchema.parse(modes));
}

/**
 * Not a person: the entry under this key keeps the day the owner chose the default mode, so a
 * default of `taper` counts its days from then. (A person given Taper on their own counts from
 * their own day.)
 */
export const GUIDED_DEFAULT_ENTRY_KEY = '*';

export function userEntryFor(
  settings: GuidedSaleSettings,
  userId: string,
  modes: GuidedSaleUserModes = parseGuidedSaleUserModes(settings.userModesJson),
): GuidedSaleUserEntry {
  const own = userId === GUIDED_DEFAULT_ENTRY_KEY ? undefined : modes[userId];
  if (own) return own;
  const stamp = modes[GUIDED_DEFAULT_ENTRY_KEY];
  return {
    mode: settings.defaultMode,
    since: stamp?.mode === settings.defaultMode ? stamp.since : null,
  };
}

/** Days of full guide left for a person on `taper` (0 once light), or null for other modes. */
export function taperDaysLeft(
  entry: GuidedSaleUserEntry,
  taperDays: number,
  todayIso: string,
): number | null {
  if (entry.mode !== 'taper') return null;
  if (!entry.since) return taperDays;
  let used: number;
  try {
    used = diffDaysIso(entry.since, todayIso);
  } catch {
    return taperDays;
  }
  return Math.max(0, taperDays - Math.max(0, used));
}

function modeOf(entry: GuidedSaleUserEntry, taperDays: number, todayIso: string): GuidedSaleMode {
  const m: GuidedSaleUserMode = entry.mode;
  switch (m) {
    case 'always':
      return 'full';
    case 'light':
      return 'light';
    case 'off':
      return 'off';
    case 'taper':
      return (taperDaysLeft(entry, taperDays, todayIso) ?? 0) > 0 ? 'full' : 'light';
  }
}

export function resolveGuidedSaleMode(
  settings: GuidedSaleSettings,
  userId: string | null | undefined,
  todayIso: string,
): GuidedSaleMode {
  if (!settings.enabled || !userId) return 'off';
  return modeOf(userEntryFor(settings, userId), settings.taperDays, todayIso);
}

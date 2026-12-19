import type { LicenceContextValue } from './context.js';

/** What the gate shows. Only 'app' renders the pharmacy (sign-in, setup, the till). */
export type GateView =
  | 'load-error'
  | 'opening'
  | 'recovery'
  | 'activation'
  | 'free-reader'
  | 'eula'
  | 'app';

/**
 * Whether the free Invoice Reader may be offered: only on the desktop app, only on a brand-new
 * copy that still needs a licence (no users yet). A pharmacy that already has users recovers its
 * licence through the owner first, as before.
 */
export function freeReaderOffered(view: GateView, desktop: boolean): boolean {
  return desktop && view === 'activation';
}

export function gateView(
  licence: Pick<LicenceContextValue, 'status' | 'eulaAccepted' | 'hasUsers' | 'loadError'>,
  freeReaderOpen: boolean,
  desktop: boolean,
): GateView {
  const { status, eulaAccepted, hasUsers, loadError } = licence;
  if (loadError) return 'load-error';
  if (!status) return 'opening';
  const needsLicence =
    status.state === 'unlicensed' ||
    status.state === 'unactivated' ||
    // A brand-new copy needs a working licence before anyone can even be created.
    ((status.state === 'invalid' || status.state === 'read_only') && !hasUsers);
  if (needsLicence) {
    // A brand-new copy activates openly. A pharmacy that already has users must sign in first:
    // the core refuses a bootstrap identity once any user exists, so recovery is owner-only.
    if (hasUsers) return 'recovery';
    return freeReaderOpen && freeReaderOffered('activation', desktop)
      ? 'free-reader'
      : 'activation';
  }
  if (!eulaAccepted && !hasUsers) return 'eula';
  return 'app';
}

import type { TenantIdentity } from '@dawa/licensing';

/**
 * Single source of truth for the active pharmacy's legal/trading identity in the UI.
 *
 * Temporary M01–M10 stand-in: reads from build-time `brand/<name>.json`.
 * In M11, this module will be swapped to read exclusively from the Ed25519-verified licence
 * file so no UI component imports build-time identity directly (PLAN §14.2, HANDOFF §4).
 */
export function getActiveTenantIdentity(): TenantIdentity {
  return __DAWA_BRAND__.tenant;
}

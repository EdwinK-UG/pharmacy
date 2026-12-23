/**
 * Where the sync relay comes from (ADR-025 §4). The cloud relay (ADR-025) registers itself here;
 * until it is registered (or in a build without it) sync stays off and the app works as one device.
 * Tests register `MemoryRelay`.
 */
import { claimsTestLicence, type Licence } from '@dawa/licensing';
import type { LiveRelay } from './service.js';

export interface RelayContext {
  deviceId: string;
  licence: Licence;
  licenceJson: string;
  /** The pharmacy's 32-byte sync key. */
  syncKey: Uint8Array;
  /** Devices of earlier licence revisions (removed since), whose old batches must still verify. */
  formerDevices?: readonly import('@dawa/licensing').LicenceDevice[];
  /** Key ids this device moved away from (ADR-026, key handoff): it never goes back to one. */
  retiredKids?: readonly string[];
  historyReset?: import('@dawa/licensing').PharmacyHistoryReset | undefined;
  /** The sync key changed (this device rekeyed, or followed a handoff): keep the new one. */
  onRekey?: (newSyncKey: Uint8Array, retiredKids: string[]) => void | Promise<void>;
  /** Joined by QR: the removals the pairing device knew the current key keeps out (#131 S4). */
  inheritedRemovals?: readonly string[];
}

export type RelayFactory = (ctx: RelayContext) => Promise<LiveRelay>;

let factory: RelayFactory | null = null;

export function setRelayFactory(f: RelayFactory | null): void {
  factory = f;
}

export function getRelayFactory(): RelayFactory | null {
  return factory;
}

/** The licence feature that includes cloud sync; the staging test licence has it implicitly. */
export const CLOUD_SYNC_FEATURE = 'cloud-sync';

export function licenceIncludesSync(licence: Licence): boolean {
  return licence.features.includes(CLOUD_SYNC_FEATURE) || claimsTestLicence(licence);
}

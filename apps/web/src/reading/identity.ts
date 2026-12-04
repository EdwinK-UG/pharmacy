import { loadSettings, readStoredLicence, type ReadingMode } from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { getDeviceKeys } from '../licence/device.js';
import { getLicenceStatus } from '../licence/store.js';
import type { CloudIdentity } from './cloud-client.js';
import { getSessionChoice } from './choice.js';
import { effectiveReadingMode, getDeviceReadingOverride } from './mode.js';

/** The reading mode this device uses right now: its own override, else the shop setting. */
export async function currentReadingMode(): Promise<ReadingMode> {
  try {
    const { db } = await getAppLedger();
    const shop = (await loadSettings(db)).reading.mode;
    return getSessionChoice() ?? effectiveReadingMode(shop, getDeviceReadingOverride());
  } catch {
    // The ledger is unreadable: the device's own choice, else the default (cloud).
    return getSessionChoice() ?? effectiveReadingMode('cloud', getDeviceReadingOverride());
  }
}

/**
 * The licence file, device id and device key the cloud reader checks. Null when no licence is
 * installed: the caller then reads on this computer. The device secret key is used only to sign a
 * short proof here; it is never sent.
 */
export async function loadCloudIdentity(): Promise<CloudIdentity | null> {
  const status = getLicenceStatus();
  if (!status?.licenceId) return null;
  const { db, deviceId } = await getAppLedger();
  const stored = await readStoredLicence(db);
  if (!stored) return null;
  return {
    licenceJson: stored.rawJson,
    licenceId: status.licenceId,
    deviceId,
    deviceSecretKeyHex: getDeviceKeys().secretKeyHex,
  };
}

import type { ReadingMode } from '@dawa/core';

/**
 * Per-device reading choices (ADR-022). The shop-wide choice is the ledger setting `reading.mode`
 * (owner/admin only, default cloud). A device may override it for itself; that override and the
 * "photos go to the cloud reader" notice live in this device's own storage, never in the ledger.
 */
export const READING_DEVICE_KEY = 'dawa.reading.device';
export const READING_NOTICE_KEY = 'dawa.reading.noticeSeen.v1';

function store(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function getDeviceReadingOverride(): ReadingMode | null {
  try {
    const v = store()?.getItem(READING_DEVICE_KEY);
    return v === 'cloud' || v === 'offline' ? v : null;
  } catch {
    return null;
  }
}

export function setDeviceReadingOverride(mode: ReadingMode | null): void {
  try {
    if (mode === null) store()?.removeItem(READING_DEVICE_KEY);
    else store()?.setItem(READING_DEVICE_KEY, mode);
  } catch {
    // Storage unavailable: the choice lasts for this page only (the caller keeps its own state).
  }
}

/** The device's choice wins; otherwise the shop's. */
export function effectiveReadingMode(shop: ReadingMode, device: ReadingMode | null): ReadingMode {
  return device ?? shop;
}

export function readingNoticeSeen(): boolean {
  try {
    return store()?.getItem(READING_NOTICE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markReadingNoticeSeen(): void {
  try {
    store()?.setItem(READING_NOTICE_KEY, '1');
  } catch {
    // Without storage the notice shows again next time, which is harmless.
  }
}

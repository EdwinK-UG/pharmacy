import type { CloudReaderProvider } from '@dawa/cloud-reading';
import type { ReadingMode } from '@dawa/core';

/**
 * Per-device reading choices (ADR-022). The shop-wide choice is the ledger setting `reading.mode`
 * (owner/admin only, default cloud). A device may override it for itself; that override and the
 * "photos go to the cloud reader" notice live in this device's own storage, never in the ledger.
 */
export const READING_DEVICE_KEY = 'dawa.reading.device';
/** v2: the notice now names Google and DeepSeek, so every computer sees it once more. */
export const READING_NOTICE_KEY = 'dawa.reading.noticeSeen.v2';
/** This computer's pick of cloud reader (only used when the server allows a choice). */
export const READING_PROVIDER_KEY = 'dawa.reading.provider';
/** "1" when this computer reads invoices with cloud reading Max (ADR-040); off by default. */
export const READING_MAX_KEY = 'dawa.reading.max';
/** Whether the reader server last said it offers cloud reading Max ("1" on, "0" off). */
export const READING_MAX_AVAILABLE_KEY = 'dawa.reading.maxAvailable';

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

/** This computer's pick of cloud reader, or null to let DawaTill choose. */
export function getDeviceCloudProvider(): CloudReaderProvider | null {
  try {
    const v = store()?.getItem(READING_PROVIDER_KEY);
    return v === 'gemini' || v === 'deepseek' ? v : null;
  } catch {
    return null;
  }
}

export function setDeviceCloudProvider(provider: CloudReaderProvider | null): void {
  try {
    if (provider === null) store()?.removeItem(READING_PROVIDER_KEY);
    else store()?.setItem(READING_PROVIDER_KEY, provider);
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
}

/** Whether this computer reads invoices with cloud reading Max (read, check, product match). */
export function getDeviceCloudMax(): boolean {
  try {
    return store()?.getItem(READING_MAX_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDeviceCloudMax(on: boolean): void {
  try {
    if (on) store()?.setItem(READING_MAX_KEY, '1');
    else store()?.removeItem(READING_MAX_KEY);
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
}

/**
 * Whether the reader server offers cloud reading Max, as it last said (on /health or with an
 * invoice read). False until it has said so, so the option shows only where it works.
 */
export function getCloudMaxAvailable(): boolean {
  try {
    return store()?.getItem(READING_MAX_AVAILABLE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setCloudMaxAvailable(on: boolean): void {
  try {
    store()?.setItem(READING_MAX_AVAILABLE_KEY, on ? '1' : '0');
  } catch {
    // Storage unavailable: asked again next time.
  }
}

/** Read invoices with Max: this computer ticked it, and the reader server offers it. */
export function cloudMaxWanted(): boolean {
  return getDeviceCloudMax() && getCloudMaxAvailable();
}

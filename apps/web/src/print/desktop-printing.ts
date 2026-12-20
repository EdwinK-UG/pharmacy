import { getTauriInvoke } from '../db/client.js';
import { isAndroidShell } from '../android-shell.js';
import { isTauriRuntime } from '../pwa.js';

/**
 * Direct (raw) printing in the desktop app: the Rust shell writes ESC/POS or TSPL bytes to a named
 * Windows printer through the print spooler (`print_raw`). In a browser there is no such thing, and
 * the print dialog is used instead. Nothing here is a ledger record: the printer belongs to this
 * counter (see `print-settings.ts`).
 */

export function directPrintingAvailable(): boolean {
  // The Android phone app has no Windows print spooler: receipts show on screen instead.
  return isTauriRuntime() && !isAndroidShell() && getTauriInvoke() !== null;
}

/** Installed printers by Windows name; empty in a browser or when the shell cannot list them. */
export async function listInstalledPrinters(): Promise<string[]> {
  const invoke = getTauriInvoke();
  if (!invoke || !isTauriRuntime()) return [];
  try {
    const names = await invoke<string[]>('print_list_printers');
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

/** Sends bytes to the printer. Rejects with the shell's readable message (printer not found ...). */
export async function printRawBytes(
  printer: string,
  docName: string,
  bytes: Uint8Array,
): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke || !isTauriRuntime()) {
    throw new Error('Direct printing works in the desktop app only');
  }
  try {
    await invoke('print_raw', { printer, docName, bytes: Array.from(bytes) });
  } catch (err) {
    throw new Error(
      typeof err === 'string' ? err : err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * The last time direct printing failed and the print dialog took over, for the Print setup panel
 * ("printed through the dialog instead: Printer ... was not found"). Cleared on the next success.
 */
let lastFallback: { at: number; kind: 'receipt' | 'label'; message: string } | null = null;
const listeners = new Set<() => void>();

export function recordDirectPrintFallback(kind: 'receipt' | 'label', err: unknown): void {
  lastFallback = {
    at: Date.now(),
    kind,
    message: err instanceof Error ? err.message : String(err),
  };
  for (const l of listeners) l();
}

export function clearDirectPrintFallback(): void {
  if (lastFallback === null) return;
  lastFallback = null;
  for (const l of listeners) l();
}

export function getDirectPrintFallback(): typeof lastFallback {
  return lastFallback;
}

export function subscribeDirectPrintFallback(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

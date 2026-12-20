/**
 * True inside the Android phone app: the same Tauri shell as the desktop app, built for Android.
 * It keeps the ledger in the shell like the desktop app, but has none of the Windows parts: no
 * print spooler, no local-network hub, no in-app updater and no voice sale. Those screens check
 * this and hide; receipts show on screen instead of printing.
 *
 * Its own module (no PWA import), so code that runs under the unit tests can use it.
 */
export function isAndroidShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window &&
    typeof navigator !== 'undefined' &&
    /Android/i.test(navigator.userAgent)
  );
}

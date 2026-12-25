import { isAndroidShell } from './is-android-shell.js';

/**
 * A phone whose Android System WebView is older than 97 does not know the content rule that lets the
 * readers (WebAssembly) run, so it refuses every one. The smallest valid module shows it at once,
 * without loading a reader. Null when they can run. `untilThen` is what works without them.
 */
export function oldPhoneProblem(cannot: string, untilThen: string): string | null {
  if (!isAndroidShell()) return null;
  try {
    new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    return null;
  } catch {
    // Android 7 to 9 use Chrome for this, later ones Android System WebView.
    return `This phone cannot ${cannot} yet. Update Android System WebView and Chrome in the Play Store, then open the app again. Until then, ${untilThen}.`;
  }
}

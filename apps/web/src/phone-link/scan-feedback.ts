/** The same barcode seen again within this time is the same scan (the pack is still in view). */
export const REPEAT_WINDOW_MS = 2500;

/** Decides whether a read is a new scan: the same text again soon is ignored. */
export function createRepeatFilter(windowMs = REPEAT_WINDOW_MS) {
  let last = '';
  let at = 0;
  return (text: string, now: number): boolean => {
    if (text === last && now - at < windowMs) {
      at = now;
      return false;
    }
    last = text;
    at = now;
    return true;
  };
}

/** A short beep and a buzz, so the person knows without looking at the screen. */
export function beep(): void {
  try {
    navigator.vibrate?.(60);
  } catch {
    // No vibration here.
  }
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1100;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => void ctx.close();
  } catch {
    // No sound here.
  }
}

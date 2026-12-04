/**
 * Is the till free? A projection replay holds the database for seconds (ADR-025 §Consequences), so
 * sync runs one only when nobody is in the middle of something: no open cart, no input for a while.
 */
let cartOpen = false;
let joining = false;
let lastInputMs = Date.now();
let listening = false;

/** The till (or the wholesale desk) has goods in a cart that is not paid yet. */
export function setCartOpen(open: boolean): void {
  cartOpen = open;
  lastInputMs = Date.now();
}

function onInput(): void {
  lastInputMs = Date.now();
}

/** Starts watching keyboard and pointer input (once per page). */
export function watchActivity(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  for (const ev of ['keydown', 'pointerdown', 'touchstart'] as const) {
    window.addEventListener(ev, onInput, { passive: true, capture: true });
  }
}

export const IDLE_MS = 30_000;

/** A device still downloading the pharmacy has no till to protect: its replays run at once. */
export function setJoiningActivity(on: boolean): void {
  joining = on;
}

export function tillIsIdle(nowMs: number = Date.now()): boolean {
  if (joining) return true;
  return !cartOpen && nowMs - lastInputMs >= IDLE_MS;
}

/** A person asked for this now (Sync now): only an open cart holds the replay back. */
export function cartIsOpen(): boolean {
  return cartOpen && !joining;
}

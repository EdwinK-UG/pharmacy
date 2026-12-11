/**
 * Is the till free? A projection replay holds the database for seconds (ADR-025 §Consequences), so
 * sync runs one only when nobody is in the middle of something: no open cart, no input for a while.
 */
let cartOpen = false;
/** Either desk (the till or the wholesale desk) has a sale in progress (App's `posActive`). */
let deskActive = false;
let joining = false;
let lastInputMs = Date.now();
let listening = false;

/** The till (or the wholesale desk) has goods in a cart that is not paid yet. */
export function setCartOpen(open: boolean): void {
  cartOpen = open;
  lastInputMs = Date.now();
}

/** The till or the wholesale desk has a sale in progress (#88: the wholesale desk too). */
export function setDeskActive(active: boolean): void {
  deskActive = active;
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

/** This device is still downloading the pharmacy (joining). */
export function isJoining(): boolean {
  return joining;
}

export function tillIsIdle(nowMs: number = Date.now()): boolean {
  if (joining) return true;
  return !cartOpen && !deskActive && nowMs - lastInputMs >= IDLE_MS;
}

/**
 * How long nobody has used this device (ms): 0 while a cart or a desk sale is open or a join is
 * downloading. Background sync asks the relay less often once it is long (R2-P7).
 */
export function quietForMs(nowMs: number = Date.now()): number {
  if (joining || cartOpen || deskActive) return 0;
  return Math.max(0, nowMs - lastInputMs);
}

/** A person asked for this now (Sync now): only an open cart holds the replay back. */
export function cartIsOpen(): boolean {
  return (cartOpen || deskActive) && !joining;
}

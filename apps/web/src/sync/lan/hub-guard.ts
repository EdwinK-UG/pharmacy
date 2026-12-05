/**
 * What keeps the hub PC's page serving while the hub is on (ADR-027 §2a), beside the shell's own
 * part (the system kept awake, WebView2 never throttling the window): the page holds a Web Lock,
 * which Chromium takes as "do not freeze", and the hub turns itself off when the PC joins another
 * network than the one it was turned on for.
 */
import type { DesktopHub } from './desktop-hub.js';

export const LAN_MOVED =
  'This computer joined another network, so the local network was turned off. If this is the shop’s network, turn it on again.';

/**
 * Holds a Web Lock until the returned function is called. Where the browser has none, nothing
 * happens (the shell's switches still apply).
 */
export function holdPageAwake(name = 'dawa-lan-hub'): () => void {
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => (release = r));
  try {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    void locks?.request(name, () => held).catch(() => undefined);
  } catch {
    // No Web Locks here.
  }
  return () => release();
}

/**
 * The PC's network now against the one the hub keeps (ADR-027 §2a): `moved` when it is another;
 * `keep` is what to keep from now on. An unknown on either side never moves: what is not known at
 * the start is recorded once it is (review S5), and so is the gateway's hardware address, which is
 * then compared from there on. Another gateway address is another network; the hardware address
 * counts only when both sides know it (a hotspot hiding it never turns the hub off by itself).
 */
export function compareNetwork(
  kept: string | null | undefined,
  now: string | null,
): { moved: boolean; keep: string | null } {
  const a = kept ? parseIdentity(kept) : null;
  const b = now ? parseIdentity(now) : null;
  if (!b) return { moved: false, keep: kept ?? null };
  if (!a) return { moved: false, keep: now };
  if (a.gw !== b.gw) return { moved: true, keep: kept ?? null };
  if (a.mac !== null && b.mac !== null) {
    return { moved: a.mac !== b.mac, keep: kept ?? null };
  }
  // Same gateway; its hardware address learned now: kept, and compared from now on.
  return { moved: false, keep: a.mac === null && b.mac !== null ? now : (kept ?? null) };
}

/** Reads the PC's network now and compares it (`compareNetwork`); unknown when it cannot. */
export async function checkNetwork(
  shell: Pick<DesktopHub, 'networkIdentity'>,
  kept: string | null | undefined,
): Promise<{ moved: boolean; keep: string | null }> {
  const now = shell.networkIdentity ? await shell.networkIdentity().catch(() => null) : null;
  return compareNetwork(kept, now);
}

/** Resolves after the next paint: a line shown before Windows' prompt is on screen first. */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const after = () => setTimeout(resolve, 30);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => after());
    else after();
  });
}

/** `gw <IPv4> [<mac>]`, as the shell gives it; null for anything else. */
function parseIdentity(id: string): { gw: string; mac: string | null } | null {
  const m = /^gw (\d{1,3}(?:\.\d{1,3}){3})(?: ([0-9a-f]{2}(?::[0-9a-f]{2}){1,31}))?$/.exec(id);
  return m ? { gw: m[1] as string, mac: m[2] ?? null } : null;
}

/**
 * What keeps the hub PC's page serving while the hub is on (ADR-027 §2a), beside the shell's own
 * part (the system kept awake, WebView2 never throttling the window): the page holds a Web Lock,
 * which Chromium takes as "do not freeze", and the hub turns itself off when the PC joins another
 * network than the one it was turned on for.
 */
import type { DesktopHub, HubInfo } from './desktop-hub.js';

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
 * Whether the PC is now on another network than the hub was started on. Unknown on either side
 * (no default gateway, or a shell that cannot tell) is never "moved": the hub is not turned off on
 * a guess, and a new address on the same network keeps it on (only the gateway counts).
 */
export async function movedNetwork(
  shell: Pick<DesktopHub, 'networkIdentity'>,
  startedOn: HubInfo['network'],
): Promise<boolean> {
  if (!startedOn || !shell.networkIdentity) return false;
  const now = await shell.networkIdentity().catch(() => null);
  return now !== null && now !== startedOn;
}

/**
 * The way to the cloud through the pharmacy's hub PC (ADR-027 §5, LAN5), for this device's cloud
 * sync: set by the LAN service of a device that uses a hub (not the hub PC itself) while it is in
 * step with it, cleared when it stops. The cloud sync reads it when the internet is down here.
 */
import type { LanConnection } from '@dawa/sync';

export interface HubRoute {
  hubDeviceId: string;
  connection: Pick<LanConnection, 'fetch'>;
}

let current: (() => HubRoute | null) | null = null;

/** Sets the route's source; returns the function that clears it (only if still this one). */
export function setHubRoute(source: () => HubRoute | null): () => void {
  current = source;
  return () => {
    if (current === source) current = null;
  };
}

/** The hub to go through now, or null (no hub used, not in step, or this is the hub PC). */
export function hubRoute(): HubRoute | null {
  return current?.() ?? null;
}

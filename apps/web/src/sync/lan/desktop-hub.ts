/**
 * The desktop shell's local-network hub (ADR-027 §1), as the page drives it: start and stop the
 * WebRTC side, wait for tills' events, send them answers, and the hub's own file of sealed batches.
 * Only the desktop app has it (`lan_*` commands); elsewhere `desktopHub()` is null.
 */
import type { KvBackend, PeerEvent } from '@dawa/sync';
import { fromB64url } from '../sync-key.js';

type RawInvoke = (
  cmd: string,
  args?: unknown,
  options?: { headers?: Record<string, string> },
) => Promise<unknown>;

export interface HubInfo {
  port: number;
  addrs: string[];
  ufrag: string;
  pwd: string;
  fingerprint: string;
  connected: number;
  /** The network the hub was started on (its default gateway), when the shell knows it. */
  network?: string | null;
}

export type FirewallStatus = 'allowed' | 'missing' | 'blocked' | 'unknown';

export interface DesktopHub {
  /**
   * `maxSessionsPerIp`: tills that may share one address (default 2; more behind a double NAT).
   * `scope`: the pharmacy and sync key the hub serves; another one gets a new hub identity (a new
   * code to scan, review N4).
   */
  start(opts?: { maxSessionsPerIp?: number; scope?: string }): Promise<HubInfo>;
  stop(): Promise<void>;
  info(): Promise<HubInfo | null>;
  /** The next events (waits up to `waitMs` for the first). */
  next(waitMs: number): Promise<PeerEvent[]>;
  send(peer: number, data: Uint8Array): void;
  close(peer: number): void;
  store: KvBackend;
  /** Which network the PC is on now (its default gateway), or null when unknown (ADR-027 §2a). */
  networkIdentity?(): Promise<string | null>;
  /**
   * What Windows Firewall does for the hub (ADR-027 §2a): our rule is there, missing, or a rule
   * blocks the program (`blocked`); `unknown` where it cannot be told.
   */
  firewallStatus?(): Promise<FirewallStatus>;
  /**
   * Adds the firewall rule through one Windows permission prompt: `allowed`, `declined`, or
   * `asking` (a prompt from an earlier request is still open). Rejects when it could not be added.
   */
  allowFirewall?(): Promise<'allowed' | 'declined' | 'asking'>;
}

function tauriInvoke(): RawInvoke | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: RawInvoke };
    __DAWA_TEST_LAN_SHELL__?: { invoke?: RawInvoke };
  };
  if (typeof w.__TAURI_INTERNALS__?.invoke === 'function') return w.__TAURI_INTERNALS__.invoke;
  // E2E builds only (spikes on, never in production): the browser E2E stands in for the desktop
  // shell's hub commands (the real Rust WebRTC hub behind them), without making the rest of the
  // app think it is the desktop app.
  if (__DAWA_ENABLE_SPIKES__ && typeof w.__DAWA_TEST_LAN_SHELL__?.invoke === 'function') {
    return w.__DAWA_TEST_LAN_SHELL__.invoke;
  }
  return null;
}

function b64ToBytes(b64: string): Uint8Array {
  // The shell sends standard base64; the app's decoder takes base64url.
  return fromB64url(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
}

export function desktopHub(): DesktopHub | null {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  return {
    start: (opts) =>
      invoke('lan_hub_start', {
        maxSessionsPerIp: opts?.maxSessionsPerIp ?? null,
        scope: opts?.scope ?? null,
      }) as Promise<HubInfo>,
    stop: async () => {
      await invoke('lan_hub_stop');
    },
    info: () => invoke('lan_hub_info') as Promise<HubInfo | null>,
    next: async (waitMs) => {
      const raw = (await invoke('lan_hub_next', { waitMs })) as Array<{
        kind: PeerEvent['kind'];
        peer: number;
        data?: string | null;
      }>;
      return raw.map((e) => ({
        kind: e.kind,
        peer: e.peer,
        ...(e.data ? { data: b64ToBytes(e.data) } : {}),
      }));
    },
    send: (peer, data) => {
      void invoke('lan_hub_send', data, { headers: { 'x-peer': String(peer) } }).catch(
        () => undefined,
      );
    },
    close: (peer) => {
      void invoke('lan_hub_close_peer', { peer }).catch(() => undefined);
    },
    networkIdentity: () =>
      (invoke('lan_network_identity') as Promise<string | null>).catch(() => null),
    firewallStatus: () =>
      (invoke('lan_firewall_status') as Promise<FirewallStatus>).catch(() => 'unknown' as const),
    allowFirewall: () => invoke('lan_firewall_allow') as Promise<'allowed' | 'declined' | 'asking'>,
    store: {
      get: (key) => invoke('lan_store_get', { key }) as Promise<string | null>,
      list: (q) =>
        invoke('lan_store_list', {
          prefix: q.prefix,
          start: q.start ?? null,
          end: q.end ?? null,
          reverse: q.reverse ?? false,
          limit: q.limit ?? null,
        }) as Promise<Array<[string, string]>>,
      commit: async (puts, deletes) => {
        await invoke('lan_store_commit', { puts, deletes });
      },
    },
  };
}

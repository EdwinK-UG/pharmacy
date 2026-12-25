/**
 * The desktop shell's local-network hub (ADR-027 §1), as the page drives it: start and stop the
 * WebRTC side, wait for tills' events, send them answers, and the hub's own file of sealed batches.
 * Only the desktop app has it (`lan_*` commands); elsewhere `desktopHub()` is null. The Android
 * phone app has the same shell but does not host: it is a till that joins a PC's hub, like a phone
 * in Chrome (a phone that sleeps or leaves the shop's Wi-Fi is no place for the hub).
 */
import type { KvBackend, PeerEvent } from '@dawa/sync';
import { isAndroidShell } from '../../android-shell.js';
import { fromB64url } from '../sync-key.js';

export type RawInvoke = (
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

/**
 * One message's frames as ONE body for `lan_hub_send`: each frame a 4-byte big-endian length and
 * its bytes (the shell's `unpack_frames`).
 */
export function packFrames(frames: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(frames.reduce((n, f) => n + 4 + f.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const f of frames) {
    view.setUint32(at, f.length);
    out.set(f, at + 4);
    at += 4 + f.length;
  }
  return out;
}

/**
 * Sends to tills through the shell with their frames in order (R6-S1). The channel sends a
 * message as several frames, one `send` each, and they must arrive in that order. The shell runs
 * every call as its own task, so one call per frame could let two frames swap places on the way to
 * the hub. Here everything sent to a till in the same task is packed into ONE call, and a till's
 * calls go one after another (each waits for the one before). Calls to different tills still run
 * side by side.
 */
/** What the page hands the shell for each till, in order. */
export interface FrameSender {
  send: (peer: number, data: Uint8Array) => void;
  /**
   * Ends a till's channel, after what was already queued for it (an answer said just before the
   * close, such as a refusal, still goes first).
   */
  close: (peer: number) => void;
}

export function frameSender(invoke: RawInvoke): FrameSender {
  const waiting = new Map<number, Uint8Array[]>();
  const sending = new Map<number, Promise<void>>();
  let scheduled = false;
  // One till's calls run one after another; a failed one does not stop the next (a till that has
  // gone, or a hub that stopped: the till's request fails and is retried).
  const chain = (peer: number, step: () => Promise<unknown>) => {
    const call = (sending.get(peer) ?? Promise.resolve()).then(step).then(
      () => undefined,
      () => undefined,
    );
    sending.set(peer, call);
    void call.then(() => {
      if (sending.get(peer) === call) sending.delete(peer);
    });
  };
  const flushPeer = (peer: number) => {
    const frames = waiting.get(peer);
    if (!frames) return;
    waiting.delete(peer);
    const body = packFrames(frames);
    chain(peer, () => invoke('lan_hub_send', body, { headers: { 'x-peer': String(peer) } }));
  };
  const flush = () => {
    scheduled = false;
    for (const peer of [...waiting.keys()]) flushPeer(peer);
  };
  return {
    send: (peer, data) => {
      const frames = waiting.get(peer);
      if (frames) frames.push(data);
      else waiting.set(peer, [data]);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    close: (peer) => {
      flushPeer(peer);
      chain(peer, () => invoke('lan_hub_close_peer', { peer }));
    },
  };
}

function b64ToBytes(b64: string): Uint8Array {
  // The shell sends standard base64; the app's decoder takes base64url.
  return fromB64url(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
}

export function desktopHub(): DesktopHub | null {
  const invoke = tauriInvoke();
  if (!invoke || isAndroidShell()) return null;
  const frames = frameSender(invoke);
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
    send: frames.send,
    close: frames.close,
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

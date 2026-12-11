/**
 * The desktop shell's local-network hub for browser tests (ADR-027), TEST tool: the page that plays
 * the hub PC runs the app's own hub (`LanSyncService`, `LanHub` in the page, as in the desktop
 * app's webview), and its `lan_*` commands reach the real Rust WebRTC hub (the `bridge` example of
 * apps/desktop/lan-hub, on standard input and output) through Node instead of Tauri. The phones
 * connect to that hub over real WebRTC, with the signed code the hub page shows. Build it first:
 *
 *   cargo build --manifest-path apps/desktop/lan-hub/Cargo.toml --example bridge
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserContext } from '@playwright/test';
import { memoryKvBackend } from '../packages/sync/src/lan/kv-store.js';

export const LAN_BRIDGE =
  process.env['DAWA_LAN_BRIDGE'] ??
  join(process.cwd(), 'apps/desktop/lan-hub/target/debug/examples/bridge');

export function lanBridgeBuilt(): boolean {
  return existsSync(LAN_BRIDGE);
}

/**
 * This machine's first non-loopback IPv4 address: browsers gather no loopback ICE candidates, so a
 * hub on 127.0.0.1 is unreachable over WebRTC (as on a real network, the hub has a LAN address).
 */
function lanIp(): string {
  const all: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) all.push(a.address);
  }
  // A code lists only private (or carrier-grade NAT) addresses, as a real hub PC has on a LAN.
  const lan = all.find((ip) =>
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip),
  );
  if (lan) return lan;
  throw new Error(`No private IPv4 address on this machine (it has: ${all.join(', ') || 'none'})`);
}

interface WireEvent {
  kind: 'connected' | 'message' | 'closed';
  peer: number;
  data?: string;
}

export interface LanShell {
  /** Tills connected to the Rust hub now. */
  connected(): number;
  stop(): void;
}

/**
 * Gives `context`'s pages the desktop shell's hub commands (TEST builds read
 * `window.__DAWA_TEST_LAN_SHELL__`), backed by the Rust bridge and an in-memory hub file.
 */
export async function attachLanShell(
  context: BrowserContext,
  port = 47870,
  debug = !!process.env['DEBUG_LAN'],
): Promise<LanShell> {
  // At once, so a machine with no private address fails here with that reason, not later inside
  // the page's "turn on" with a vaguer one.
  const ip = lanIp();
  let child: ChildProcess | null = null;
  let info: Record<string, unknown> | null = null;
  const peers = new Set<number>();
  const events: WireEvent[] = [];
  let wake: (() => void) | null = null;
  const store = memoryKvBackend();

  const start = async () => {
    if (info) return { ...info, connected: peers.size };
    const proc = spawn(LAN_BRIDGE, ['--bind', ip, '--port', String(port)], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    child = proc;
    info = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const lines = createInterface({ input: proc.stdout as NodeJS.ReadableStream });
      let ready = false;
      lines.on('line', (line) => {
        let msg: { info?: { addrs: string[] } } & Partial<WireEvent>;
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          return;
        }
        if (!ready && msg.info) {
          ready = true;
          const addrs = msg.info.addrs;
          resolve({ ...msg.info, port: Number(addrs[0]?.split(':')[1] ?? port) });
          return;
        }
        if (!msg.kind || typeof msg.peer !== 'number') return;
        if (debug) console.log('LAN event', msg.kind, msg.peer, msg.data?.length ?? 0);
        if (msg.kind === 'connected') peers.add(msg.peer);
        if (msg.kind === 'closed') peers.delete(msg.peer);
        events.push(msg as WireEvent);
        wake?.();
      });
      proc.on('exit', (code) => {
        if (!ready) reject(new Error(`The LAN bridge exited (${String(code)})`));
      });
    });
    return { ...info, connected: peers.size };
  };
  const write = (o: unknown) => child?.stdin?.write(`${JSON.stringify(o)}\n`);

  await context.exposeFunction(
    '__dawaLanInvoke',
    async (cmd: string, args: Record<string, unknown> | null, headers: Record<string, string>) => {
      switch (cmd) {
        case 'lan_hub_start':
          return start();
        case 'lan_hub_stop':
          return null; // stays up for the test; `stop()` ends it
        case 'lan_hub_info':
          return info ? { ...info, connected: peers.size } : null;
        case 'lan_hub_next': {
          if (events.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
              setTimeout(r, Math.min(Number(args?.['waitMs'] ?? 1000), 2_000));
            });
            wake = null;
          }
          return events.splice(0, 512);
        }
        case 'lan_hub_send': {
          // One message's frames in one call (length-prefixed, as the desktop shell unpacks
          // them), written to the bridge one by one, in order.
          const peer = Number(headers['x-peer']);
          const body = Buffer.from(String(args?.['__b64'] ?? ''), 'base64');
          for (let at = 0; at + 4 <= body.length; ) {
            const len = body.readUInt32BE(at);
            write({ send: peer, data: body.subarray(at + 4, at + 4 + len).toString('base64') });
            at += 4 + len;
          }
          return null;
        }
        case 'lan_hub_close_peer':
          write({ close: Number(args?.['peer']) });
          return null;
        case 'lan_store_get':
          return store.get(String(args?.['key']));
        case 'lan_store_list':
          return store.list({
            prefix: String(args?.['prefix'] ?? ''),
            ...(args?.['start'] != null ? { start: String(args['start']) } : {}),
            ...(args?.['end'] != null ? { end: String(args['end']) } : {}),
            reverse: args?.['reverse'] === true,
            ...(args?.['limit'] != null ? { limit: Number(args['limit']) } : {}),
          });
        case 'lan_store_commit':
          await store.commit(
            (args?.['puts'] ?? []) as Array<[string, string]>,
            (args?.['deletes'] ?? []) as string[],
          );
          return null;
        default:
          throw new Error(`Unknown shell command ${cmd}`);
      }
    },
  );
  await context.addInitScript(() => {
    const w = window as unknown as {
      __dawaLanInvoke: (c: string, a: unknown, h: unknown) => Promise<unknown>;
      __DAWA_TEST_LAN_SHELL__?: unknown;
    };
    const toB64 = (bytes: Uint8Array) => {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(s);
    };
    w.__DAWA_TEST_LAN_SHELL__ = {
      invoke: (cmd: string, args?: unknown, opts?: { headers?: Record<string, string> }) =>
        w.__dawaLanInvoke(
          cmd,
          args instanceof Uint8Array ? { __b64: toB64(args) } : (args ?? null),
          opts?.headers ?? {},
        ),
    };
  });
  return {
    connected: () => peers.size,
    stop: () => {
      child?.kill();
      child = null;
    },
  };
}

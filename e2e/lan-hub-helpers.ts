/**
 * The pharmacy's local hub for browser tests (ADR-027): the real Rust WebRTC hub (the `bridge`
 * example of apps/desktop/lan-hub, on standard input and output) in front of the real relay rules
 * (`LanHub`), as the desktop app runs them. Build it first:
 *
 *   cargo build --manifest-path apps/desktop/lan-hub/Cargo.toml --example bridge
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { deriveSyncKeys } from '../packages/sync/src/cloud/crypto.js';
import { fromB64u } from '../packages/sync/src/cloud/protocol.js';
import { LanHub, memoryHubStore } from '../packages/sync/src/lan/hub.js';
import { servePeers, type PeerEvent } from '../packages/sync/src/lan/peers.js';
import { lanLink } from '../packages/sync/src/lan/webrtc.js';

export const LAN_BRIDGE =
  process.env['DAWA_LAN_BRIDGE'] ??
  join(process.cwd(), 'apps/desktop/lan-hub/target/debug/examples/bridge');

/**
 * This machine's first non-loopback IPv4 address: browsers gather no loopback ICE candidates, so a
 * hub on 127.0.0.1 is unreachable over WebRTC (as on a real network, the hub has a LAN address).
 */
function lanIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  throw new Error('No non-loopback IPv4 address on this machine');
}

export function lanBridgeBuilt(): boolean {
  return existsSync(LAN_BRIDGE);
}

export interface RunningLanHub {
  hub: LanHub;
  /** The QR code's link, as a path for `page.goto`. */
  path: string;
  /** Tills connected now. */
  connected(): number;
  stop(): void;
}

export async function startLanHub(input: {
  licenceId: string;
  /** The pharmacy's sync key, base64url (the join link's `k`). */
  syncKeyB64u: string;
  trustedKeys: string[];
  port?: number;
}): Promise<RunningLanHub> {
  const { kid } = await deriveSyncKeys(fromB64u(input.syncKeyB64u), input.licenceId);
  const child: ChildProcess = spawn(
    LAN_BRIDGE,
    ['--bind', lanIp(), '--port', String(input.port ?? 47870)],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  let frames = 0;
  const write = (o: unknown) => child.stdin?.write(`${JSON.stringify(o)}\n`);
  const hub = new LanHub({
    store: memoryHubStore(),
    licenceId: input.licenceId,
    kid,
    trustedKeys: input.trustedKeys,
    allowTestLicence: false,
    onHead: (head) => peers.notifyHead(head),
  });
  const peers = servePeers(
    async (r) => {
      const res = await hub.handle(r);
      if (process.env['DEBUG_LAN'])
        console.log(
          'LAN',
          r.method,
          new URL(r.url).pathname,
          res.status,
          res.status >= 400 ? await res.clone().text() : '',
        );
      return res;
    },
    {
      send: (peer, data) => write({ send: peer, data: Buffer.from(data).toString('base64') }),
      close: (peer) => write({ close: peer }),
    },
  );
  const info = await new Promise<{
    addrs: string[];
    ufrag: string;
    pwd: string;
    fingerprint: string;
  }>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    let ready = false;
    lines.on('line', (line) => {
      let msg: { info?: unknown; kind?: PeerEvent['kind']; peer?: number; data?: string };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (!ready && msg.info) {
        ready = true;
        resolve(msg.info as never);
        return;
      }
      if (process.env['DEBUG_LAN']) {
        if (msg.kind !== 'message') console.log('LAN event', line);
        else console.log('LAN frame', ++frames, line.length);
      }
      if (msg.kind && typeof msg.peer === 'number') {
        peers.onEvent({
          kind: msg.kind,
          peer: msg.peer,
          ...(msg.data ? { data: new Uint8Array(Buffer.from(msg.data, 'base64')) } : {}),
        });
      }
    });
    child.on('exit', (code) => {
      if (!ready) reject(new Error(`The LAN bridge exited (${String(code)})`));
    });
  });
  const link = lanLink('https://app.invalid', {
    v: 1,
    licenceId: input.licenceId,
    kid,
    hubDeviceId: 'hub-e2e',
    addrs: info.addrs,
    ufrag: info.ufrag,
    pwd: info.pwd,
    fingerprint: info.fingerprint,
  });
  return {
    hub,
    path: link.replace('https://app.invalid', ''),
    connected: () => peers.count(),
    stop: () => {
      peers.closeAll();
      child.kill();
    },
  };
}

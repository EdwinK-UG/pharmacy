/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * `LanHub` on the hub's real file: the Rust `Store` (apps/desktop/lan-hub), driven through the
 * `bridge` example's store commands as the desktop app drives it through Tauri (ADR-027 §1). The
 * hub's own key shapes must work there: a bound drops the batches past it, `held` finds a range,
 * an erasure purges (review M-2: a NUL in range keys once made every prefix query miss).
 *
 * Needs the bridge built (`cargo build --manifest-path apps/desktop/lan-hub/Cargo.toml --example
 * bridge`); skipped without it, unless DAWA_REQUIRE_RUST_STORE is set (CI's hub job sets it).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chain } from '../cloud/testkit.js';
import { asOpRelay } from '../cloud/transport.js';
import { bufferedHubStore, type KvBackend } from './kv-store.js';
import {
  lanClient,
  presentTo,
  testHub,
  testNotice,
  testPharmacy,
  type TestDevice,
} from './testkit.js';

const BRIDGE =
  process.env['DAWA_LAN_BRIDGE'] ??
  join(__dirname, '../../../../apps/desktop/lan-hub/target/debug/examples/bridge');
const built = existsSync(BRIDGE);
if (!built && process.env['DAWA_REQUIRE_RUST_STORE']) {
  throw new Error(`The lan-hub bridge is not built at ${BRIDGE}`);
}

let child: ChildProcess | null = null;
let rust: KvBackend;

beforeAll(() => {
  if (!built) return;
  const proc = spawn(BRIDGE, ['--bind', '127.0.0.1', '--port', '0'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child = proc;
  let next = 1;
  const waiting = new Map<number, (v: Record<string, unknown>) => void>();
  createInterface({ input: proc.stdout as NodeJS.ReadableStream }).on('line', (line) => {
    const msg = JSON.parse(line) as { reply?: number };
    if (typeof msg.reply === 'number') waiting.get(msg.reply)?.(msg as Record<string, unknown>);
  });
  const call = (o: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = next++;
      waiting.set(id, (r) => {
        waiting.delete(id);
        if (r['error']) reject(new Error(String(r['error'])));
        else resolve(r);
      });
      proc.stdin?.write(`${JSON.stringify({ ...o, id })}\n`);
    });
  rust = {
    get: async (key) => ((await call({ store: 'get', key }))['value'] as string | null) ?? null,
    list: async (q) => (await call({ store: 'list', ...q }))['rows'] as Array<[string, string]>,
    commit: async (puts, deletes) => {
      await call({ store: 'commit', puts, deletes });
    },
  };
});

afterAll(() => {
  child?.kill();
});

describe.skipIf(!built)('LanHub on the Rust store (the hub file)', () => {
  it('a bound drops the batches past it, held finds ranges, and an erasure purges', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
    const [pc, a, b] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const hub = testHub(ph, { store: bufferedHubStore(rust) });
    const ta = await lanClient(hub, ph, a);
    const aOps = await chain('phone-01', 1, 5);
    await ta.pushOnce(aOps.slice(0, 2));
    await ta.pushOnce(aOps.slice(2, 5));
    await (await lanClient(hub, ph, b)).pushOnce(await chain('phone-02', 1, 2));
    expect((await hub.heads()).devices).toEqual({ 'phone-01': 5, 'phone-02': 2 });

    // `held` (the overlap check): a range query on phone-01's keys.
    const relayA = asOpRelay(await lanClient(hub, ph, a));
    expect(await relayA.push('phone-01', aOps.slice(1, 3))).toMatchObject({ acceptedSeq: 5 });

    // A removal of phone-01 at seq 2: the batch 3–5 is dropped from the file.
    expect(await presentTo(hub, ph, pc, [testNotice(ph, pc, a, 2, aOps[1]!.hash)])).toEqual({
      accepted: 1,
    });
    expect((await hub.heads()).devices['phone-01']).toBe(2);
    const page = await (await lanClient(hub, ph, b)).pullPage(null);
    expect(page.ops.filter((o) => o.deviceId === 'phone-01').map((o) => o.seq)).toEqual([1, 2]);

    // An erasure of phone-02's seq 1: a new epoch without that batch, the file's rows gone.
    await hub.learnErasure([['phone-02', 1, 1]]);
    expect((await hub.heads()).devices).toEqual({ 'phone-01': 2 });
    const rows = await rust.list({ prefix: '' });
    expect(rows.some(([k]) => k.includes('phone-02'))).toBe(false);
  });
});

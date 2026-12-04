/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  SyncBatchError,
  newSyncKey,
  type ChainedSyncOp,
  type CloudSyncTransport,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { TENANT, syncRig } from './test-sync.js';

async function drain(t: CloudSyncTransport): Promise<ChainedSyncOp[]> {
  const ops: ChainedSyncOp[] = [];
  for await (const page of t.pull(await t.savedCursor())) {
    ops.push(...page.ops);
    // The engine would ingestRemoteOps(page.ops) here, then commit.
    await t.commitCursor(page.cursor);
  }
  return ops;
}

/** Waits (polling) until `cond` holds; fails the test after `ms`. */
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('two tills through the Worker, in-process', () => {
  it('exchange encrypted batches, snapshots and notifications', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);

    const opsA = await chain('dev-1', 1, 7);
    const opsB = await chain('dev-2', 1, 3);
    expect(await a.push(opsA.slice(0, 4))).toEqual({ acceptedUpTo: '4', queued: 0 });
    expect(await b.push(opsB)).toEqual({ acceptedUpTo: '3', queued: 0 });
    expect(await a.push(opsA)).toEqual({ acceptedUpTo: '7', queued: 0 });

    expect(await drain(b)).toEqual(opsA);
    expect(await drain(a)).toEqual(opsB);
    // Nothing new: nothing comes again, and the saved cursors are where they stopped.
    expect(await drain(b)).toEqual([]);
    const epoch = ((await a.heads()) as { epoch: string }).epoch;
    const c = (n: number) => `${epoch}:${String(n)}`;
    expect(await b.savedCursor()).toBe(c(3));

    // The server holds ciphertext only.
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const stored = JSON.stringify(
      [...state.map.values()].map((v) => (v instanceof Uint8Array ? [...v] : v)),
    );
    expect(stored).not.toContain('product.updated');
    // Only the chain ends of each batch are in the clear (by design); ids and contents are not.
    const bytes = [...state.map.values()].filter((v): v is Uint8Array => v instanceof Uint8Array);
    const text = bytes.map((x) => new TextDecoder().decode(x)).join('');
    for (const op of opsA) expect(text).not.toContain(op.id);
    expect(text).not.toContain('Paracetamol');
    expect(text).not.toContain(opsA[1]!.hash); // a hash inside a batch

    // A new till bootstraps from a snapshot another one left.
    const snapshot = new TextEncoder().encode(JSON.stringify({ made: 'up', upTo: 3 }));
    await a.putBlob('snapshot/dev-1', snapshot);
    expect(await b.getBlob('snapshot/dev-1')).toEqual(snapshot);

    // Notifications by long-poll: B hears about A's next push.
    const heard: string[] = [];
    const stop = b.subscribe((c) => heard.push(c));
    await until(() => heard.length > 0);
    expect(heard).toEqual([c(3)]); // already past where it started
    const more = await chain('dev-1', 8, 2, opsA[6]!.hash);
    await a.push(more);
    await until(() => heard.length >= 2);
    expect(heard).toEqual([c(3), c(4)]);
    stop();
    expect(await drain(b)).toEqual(more);
  });

  it('a till with another sync key or a garbled batch stops cleanly', async () => {
    const rig = syncRig();
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 2));
    // dev-2 was paired with a different key: the server refuses its batches by key id ...
    const stray = await rig.client('dev-2', newSyncKey());
    await expect(stray.push(await chain('dev-2', 1, 1))).rejects.toMatchObject({
      code: 'wrong_key',
    });
    // ... and it cannot read anyone else's.
    await expect(drain(stray)).rejects.toMatchObject({ reason: { code: 'wrong_key' } });

    // Bytes changed at rest: the reader notices (AES-GCM tag), and the cursor stays before it.
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const chunkKey = [...state.map.keys()].find((k) => k.startsWith('c:'))!;
    const bytes = state.map.get(chunkKey) as Uint8Array;
    bytes[bytes.length - 2] = (bytes[bytes.length - 2] ?? 0) ^ 0xff;
    const b = await rig.client('dev-2', key);
    const err = await drain(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('corrupt');
    expect(await b.savedCursor()).toBeNull();
  });
});

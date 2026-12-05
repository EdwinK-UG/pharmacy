import { describe, expect, it } from 'vitest';
import { chain } from '../cloud/testkit.js';
import { channelFetch, type MessageChannelLike } from './channel.js';
import { LanHub } from './hub.js';
import { bufferedHubStore, memoryKvBackend, servePeers, type PeerServer } from './peers.js';
import { lanClient, testPharmacy } from './testkit.js';

/**
 * A till's end of a peer the shell reports: what the till sends becomes a `message` event at the
 * hub, and what the hub sends to that peer arrives here.
 */
function connect(server: PeerServer, peer: number, toTill: Map<number, MessageChannelLike>) {
  const ch: MessageChannelLike & { isOpen: boolean } = {
    isOpen: true,
    onmessage: null,
    onclose: null,
    get open() {
      return ch.isOpen;
    },
    send: (data) =>
      queueMicrotask(() => server.onEvent({ kind: 'message', peer, data: data.slice() })),
    close: () => {
      ch.isOpen = false;
      server.onEvent({ kind: 'closed', peer });
    },
  };
  toTill.set(peer, ch);
  server.onEvent({ kind: 'connected', peer });
  return ch;
}

describe('the hub PC serving tills the shell reports (ADR-027 §1)', () => {
  it('serves each till on its own channel, over a store that commits each push in one go', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
    const backend = memoryKvBackend();
    const hub = new LanHub({
      store: bufferedHubStore(backend),
      licenceId: ph.licence().licenceId,
      kid: ph.kid,
      trustedKeys: [ph.vendor.publicKeyHex],
      allowTestLicence: false,
    });
    const toTill = new Map<number, MessageChannelLike>();
    const counts: number[] = [];
    const heads: string[] = [];
    const server = servePeers(
      (r) => hub.handle(r),
      {
        send: (peer, data) => {
          const ch = toTill.get(peer);
          queueMicrotask(() => ch?.onmessage?.(data.slice()));
        },
        close: (peer) => {
          const ch = toTill.get(peer) as (MessageChannelLike & { isOpen: boolean }) | undefined;
          if (ch) ch.isOpen = false;
          ch?.onclose?.();
        },
      },
      (n) => counts.push(n),
    );
    const [, a, b] = ph.devices as [never, (typeof ph.devices)[0], (typeof ph.devices)[0]];
    const chA = connect(server, 7, toTill);
    const chB = connect(server, 8, toTill);
    const ta = await lanClient(hub, ph, a, { fetch: channelFetch(chA) });
    const tb = await lanClient(hub, ph, b, {
      fetch: channelFetch(chB, { onHead: (c) => heads.push(c) }),
    });
    expect(server.count()).toBe(2);
    const before = backend.commits;
    expect(await ta.pushOnce(await chain('phone-01', 1, 3))).toEqual({ acceptedSeq: 3 });
    // The batch, its range row and the meta in one commit (plus the revision mark's first time).
    expect(backend.commits - before).toBeLessThanOrEqual(2);
    server.notifyHead((await hub.heads()).head);
    expect((await tb.pullPage(null)).ops.map((o) => o.seq)).toEqual([1, 2, 3]);
    expect(heads).toHaveLength(1);
    // A till leaving is forgotten; switching the hub off closes the rest.
    chA.close();
    expect(server.count()).toBe(1);
    server.closeAll();
    expect(server.count()).toBe(0);
    expect(counts).toEqual([1, 2, 1, 0]);
    await expect(tb.pullPage(null)).rejects.toThrow();
  });

  it('a transaction that fails writes nothing', async () => {
    const backend = memoryKvBackend();
    const store = bufferedHubStore(backend);
    await store.transaction(async (tx) => {
      await tx.put('a', { n: 1 });
      expect(await tx.get('a')).toEqual({ n: 1 });
      expect([...(await tx.list({ prefix: '' })).keys()]).toEqual(['a']);
    });
    await expect(
      store.transaction(async (tx) => {
        await tx.put('b', 2);
        await tx.delete('a');
        throw new Error('power cut');
      }),
    ).rejects.toThrow('power cut');
    expect([...backend.data.keys()]).toEqual(['a']);
  });
});

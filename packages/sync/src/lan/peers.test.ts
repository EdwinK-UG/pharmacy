import { createDeviceProof } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { chain } from '../cloud/testkit.js';
import { Inbox, channelFetch, type MessageChannelLike } from './channel.js';
import { bufferedHubStore, memoryKvBackend } from './kv-store.js';
import { servePeers, type PeerServer } from './peers.js';
import { testHub, testPharmacy, type TestDevice, type TestPharmacy } from './testkit.js';
import { createLanTransport } from './transport.js';
import { lanFetch } from './webrtc.js';

/** A till's transport over one peer channel: the hub's challenge arrives on it first. */
async function tillOver(
  ph: TestPharmacy,
  device: TestDevice,
  ch: MessageChannelLike,
  onHead?: (cursor: string) => void,
) {
  const licence = ph.licence();
  const connection = lanFetch(
    () => Promise.resolve(ch),
    (c) => channelFetch(c, onHead ? { onHead } : {}),
  );
  const t = await createLanTransport({
    hubDeviceId: 'pc-hub01',
    licenceId: licence.licenceId,
    kid: ph.kid,
    connection,
  });
  await t.init({
    syncKey: ph.syncKey,
    licenceJson: JSON.stringify(licence),
    licence,
    deviceId: device.deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: device.deviceId,
          secretKeyHex: device.secretKeyHex,
          licenceId: licence.licenceId,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
  });
  return t;
}

/**
 * A till's end of a peer the shell reports: what the till sends becomes a `message` event at the
 * hub, and what the hub sends to that peer arrives here.
 */
type TillEnd = MessageChannelLike & { isOpen: boolean; inbox: Inbox };

function connect(server: PeerServer, peer: number, toTill: Map<number, TillEnd>) {
  const inbox = new Inbox();
  const ch: TillEnd = {
    isOpen: true,
    inbox,
    // What arrives before the till listens (the hub's challenge) waits, as on a data channel.
    get onmessage() {
      return inbox.onmessage;
    },
    set onmessage(h) {
      inbox.onmessage = h;
    },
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
    const hub = testHub(ph, { store: bufferedHubStore(backend) });
    const toTill = new Map<number, TillEnd>();
    const counts: number[] = [];
    const heads: string[] = [];
    const server = servePeers(
      (r, ctx) => hub.handle(r, ctx),
      () => hub.newChallenge(),
      {
        send: (peer, data) => {
          const ch = toTill.get(peer);
          queueMicrotask(() => ch?.inbox.deliver(data.slice()));
        },
        close: (peer) => {
          const ch = toTill.get(peer);
          if (ch) ch.isOpen = false;
          ch?.onclose?.();
        },
      },
      (n) => counts.push(n),
    );
    const [, a, b] = ph.devices as [never, TestDevice, TestDevice];
    const chA = connect(server, 7, toTill);
    const chB = connect(server, 8, toTill);
    const ta = await tillOver(ph, a, chA);
    const tb = await tillOver(ph, b, chB, (c) => heads.push(c));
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

  it('closes a channel that never proves itself within 12 s, and keeps one that did', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const hub = testHub(ph);
    const toTill = new Map<number, TillEnd>();
    let now = 1_000_000;
    const closed: number[] = [];
    const server = servePeers(
      (r, ctx) => hub.handle(r, ctx),
      () => hub.newChallenge(),
      {
        send: (peer, data) => {
          const ch = toTill.get(peer);
          queueMicrotask(() => ch?.inbox.deliver(data.slice()));
        },
        close: (peer) => {
          closed.push(peer);
          const ch = toTill.get(peer);
          if (ch) ch.isOpen = false;
          ch?.onclose?.();
        },
      },
      undefined,
      { channelState: (c) => hub.channelState(c), now: () => now },
    );
    const [, a] = ph.devices as [never, TestDevice];
    const chA = connect(server, 1, toTill);
    connect(server, 2, toTill); // someone holding only the code: connects, never proves itself
    const ta = await tillOver(ph, a, chA);
    expect((await ta.pullPage(null)).ops).toEqual([]); // an authenticated request
    server.sweep();
    expect(server.count()).toBe(2); // not yet: within 12 s
    now += 13_000;
    server.sweep();
    expect(closed).toEqual([2]);
    expect(server.count()).toBe(1);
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

/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  LINK_PROOF_PURPOSE,
  deriveJoinSecret,
  fromB64u,
  linkCreateBinding,
  newItemId,
  openHello,
  parseLinkAddress,
  sha256Hex,
  sealItem,
  toB64u,
  type LinkItemHeader,
  type LinkPcItem,
} from '@dawa/cloud-reading';
import { generateDeviceKeyPair, verifyDeviceProof } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import type { PhoneItem } from './hub.js';
import { PcLink, type PcLinkDeps, type SocketLike } from './pc-link.js';

const NOW = 1_700_000_000_000;
const EXPIRES = NOW + 12 * 3600_000;
const device = generateDeviceKeyPair();
const identity = {
  licenceJson: '{"licence":"made-up"}',
  licenceId: 'lic_TEST00000001',
  deviceId: 'dev-1',
  deviceSecretKeyHex: device.secretKeyHex,
};

/** A tiny relay: just enough of the Worker's behaviour to drive the PC end. */
function fakeRelay() {
  const r = {
    created: null as { body: string; proof: string } | null,
    items: [] as LinkPcItem[],
    acked: [] as string[],
    ackAttempts: 0,
    failedAcks: 0,
    disconnected: false,
    disconnectFailure: null as 'offline' | 'server' | null,
    disconnects: 0,
    gone: false,
    seq: 0,
    /** The relay's clock: it stamps each item with the time it received it. */
    clock: NOW,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status });
      if (url.endsWith('/v1/link/create')) {
        r.created = {
          body: String(init?.body),
          proof: (init?.headers as Record<string, string>)['x-dawa-device'] as string,
        };
        return json(200, { expiresAt: EXPIRES });
      }
      if (r.gone) return json(410, { error: { code: 'gone', message: 'gone' } });
      if (url.includes('/items')) {
        const after = Number(new URL(url).searchParams.get('after') ?? '0');
        return json(200, {
          items: r.items.filter((i) => i.seq > after).slice(0, 4),
          phones: 1,
          expiresAt: EXPIRES,
        });
      }
      if (url.endsWith('/ack')) {
        r.ackAttempts += 1;
        if (r.ackAttempts <= r.failedAcks) throw new TypeError('Reply interrupted');
        const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
        r.acked.push(...ids);
        r.items = r.items.filter((i) => !ids.includes(i.id));
        return json(200, { removed: ids.length });
      }
      if (url.endsWith('/disconnect')) {
        r.disconnects += 1;
        if (r.disconnectFailure === 'offline') throw new TypeError('Offline');
        if (r.disconnectFailure === 'server') return json(503, { error: { code: 'server' } });
        r.disconnected = true;
        return json(200, { ok: true });
      }
      return json(404, {});
    }) as typeof fetch,
    push(
      sessionId: string,
      key: Uint8Array,
      header: Omit<LinkItemHeader, 'id' | 'at'>,
      photo?: Uint8Array,
      id = newItemId(),
    ) {
      return sealItem(key, sessionId, { ...header, id, at: 1 }, photo).then((env) => {
        r.items.push({ seq: ++r.seq, id, phone: 1, at: r.clock, data: toB64u(env) });
        return id;
      });
    },
  };
  return r;
}

function setup(over: Partial<PcLinkDeps> = {}) {
  const relay = fakeRelay();
  const got: PhoneItem[] = [];
  const store = new Map<string, string>();
  const link = new PcLink({
    fetch: relay.fetch,
    makeSocket: null,
    baseUrl: 'https://reader.test',
    appBase: 'https://app.test',
    now: () => NOW,
    identity: () => Promise.resolve(identity),
    pharmacyName: () => 'Pilot One',
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
    onItem: (i) => void got.push(i),
    pollMs: 10,
    ...over,
  });
  return { relay, got, link, store };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await wait(5);
  expect(fn()).toBe(true);
}

function session(link: PcLink) {
  const s = link.getState();
  if (s.status !== 'active') throw new Error('not active');
  const u = new URL(s.url);
  const parsed = parseLinkAddress(u.search, u.hash)!;
  return { ...parsed, url: s.url };
}

describe('opening a session', () => {
  it('signs the request with the device key, sends the licence and an encrypted greeting, and puts the key only in the fragment', async () => {
    const { relay, link } = setup();
    await link.start();
    const { sessionId, key, url } = session(link);
    expect(new URL(url).origin).toBe('https://app.test');
    expect(new URL(url).search).toBe(`?link=${sessionId}`);

    const sent = JSON.parse(relay.created!.body) as Record<string, string>;
    expect(sent['licence']).toBe(identity.licenceJson);
    expect(sent['sessionId']).toBe(sessionId);
    expect(relay.created!.body).not.toContain(toB64u(key));
    // The proof is for the phone link, for this exact body, from this device.
    const proof = verifyDeviceProof(
      relay.created!.proof,
      {
        licenceId: identity.licenceId,
        devices: [{ deviceId: 'dev-1', pubKey: device.publicKeyHex } as never],
      },
      LINK_PROOF_PURPOSE,
      NOW,
      await linkCreateBinding(relay.created!.body),
    );
    expect(proof.ok).toBe(true);
    // Only the hash of the secret leaves this computer; the greeting opens with the key.
    expect(sent['pcTokenHash']).toMatch(/^[0-9a-f]{64}$/);
    // A phone must present a secret derived from the key; the relay gets only its hash.
    expect(sent['joinHash']).toBe(await sha256Hex(await deriveJoinSecret(key, sessionId)));
    expect(relay.created!.body).not.toContain(await deriveJoinSecret(key, sessionId));
    expect((await openHello(key, sessionId, fromB64u(sent['hello']!))).pharmacy).toBe('Pilot One');
    await link.disconnect();
  });

  it('says so when there is no licence, no connection or the Worker refuses', async () => {
    const none = setup({ identity: () => Promise.resolve(null) });
    await none.link.start();
    expect(none.link.getState()).toMatchObject({
      status: 'error',
      message: expect.stringMatching(/no licence/),
    });

    const offline = setup({ fetch: (() => Promise.reject(new TypeError('x'))) as typeof fetch });
    await offline.link.start();
    expect(offline.link.getState()).toMatchObject({
      status: 'error',
      message: expect.stringMatching(/internet/),
    });

    const refused = setup({
      fetch: (async () =>
        new Response(
          JSON.stringify({ error: { code: 'licence_invalid', message: 'No licence was sent' } }),
          {
            status: 401,
          },
        )) as typeof fetch,
    });
    await refused.link.start();
    expect(refused.link.getState()).toMatchObject({
      status: 'error',
      message: 'No licence was sent',
    });
  });
});

describe('receiving from the phone (polling)', () => {
  it('opens a barcode and a photo, hands them on, and asks the relay to delete them', async () => {
    const { relay, got, link } = setup();
    await link.start();
    const { sessionId, key } = session(link);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const a = await relay.push(sessionId, key, { kind: 'barcode', text: '6001234567890' });
    const b = await relay.push(
      sessionId,
      key,
      { kind: 'invoice', set: 's', page: 2, mime: 'image/jpeg' },
      jpeg,
    );
    await until(() => got.length === 2 && relay.acked.length === 2);
    expect(got[0]).toEqual({ kind: 'barcode', text: '6001234567890' });
    const photo = got[1] as Extract<PhoneItem, { kind: 'invoice' }>;
    expect(photo).toMatchObject({ kind: 'invoice', set: 's', page: 2 });
    expect(new Uint8Array(await photo.file.arrayBuffer())).toEqual(jpeg);
    expect(relay.acked.sort()).toEqual([a, b].sort());
    expect(link.getState()).toMatchObject({ status: 'active', phones: 1, transport: 'poll' });
    await link.disconnect();
  });

  it('retries an interrupted HTTP acknowledgement without delivering the barcode twice', async () => {
    const { relay, link, got } = setup();
    relay.failedAcks = 1;
    await link.start();
    const { sessionId, key } = session(link);
    const id = await relay.push(sessionId, key, { kind: 'barcode', text: '6001234567890' });
    await until(() => relay.acked.includes(id));
    expect(relay.ackAttempts).toBe(2);
    expect(got).toEqual([{ kind: 'barcode', text: '6001234567890' }]);
    expect(relay.items).toHaveLength(0);
    await link.disconnect();
  });

  it('drops (but still deletes) an item that is garbled, from another key, another session, or not a photo', async () => {
    const { relay, got, link } = setup();
    await link.start();
    const { sessionId, key } = session(link);
    const good = await relay.push(sessionId, key, { kind: 'barcode', text: 'GOOD' });
    // Garbled bytes.
    const gid = newItemId();
    const env = fromB64u(relay.items[0]!.data).slice();
    env[env.length - 1] = env[env.length - 1]! ^ 1;
    relay.items.push({ seq: ++relay.seq, id: gid, phone: 1, at: 1, data: toB64u(env) });
    // A key an outsider made up, and a session that is not this one.
    const wrongKey = await relay.push(sessionId, new Uint8Array(32).fill(5), {
      kind: 'barcode',
      text: 'EVIL',
    });
    const wrongSession = await relay.push('B'.repeat(22), key, { kind: 'barcode', text: 'EVIL2' });
    // A "photo" that is not a JPEG.
    const notJpeg = await relay.push(
      sessionId,
      key,
      { kind: 'pack' },
      new Uint8Array([1, 2, 3, 4, 5]),
    );
    // An item whose sealed id differs from the id the relay shows (a swap).
    const real = await relay.push(sessionId, key, { kind: 'barcode', text: 'SWAP' });
    relay.items.find((i) => i.id === real)!.id = newItemId();
    await until(() => relay.acked.length === 6);
    expect(got).toEqual([{ kind: 'barcode', text: 'GOOD' }]);
    expect(link.rejected).toBe(5);
    expect(relay.acked).toEqual(
      expect.arrayContaining([good, gid, wrongKey, wrongSession, notJpeg]),
    );
    await link.disconnect();
  });

  it('ignores an item it has already used (a replay or a retry)', async () => {
    const { relay, got, link } = setup();
    await link.start();
    const { sessionId, key } = session(link);
    const id = await relay.push(sessionId, key, { kind: 'barcode', text: 'ONCE' });
    await until(() => got.length === 1);
    const again = relay.items.length
      ? relay.items[0]!
      : { seq: ++relay.seq, id, phone: 1, at: 1, data: '' };
    // Offer the same sealed item again under a new sequence number.
    const sealed = await sealItem(key, sessionId, { id, kind: 'barcode', at: 1, text: 'ONCE' });
    relay.items.push({ ...again, seq: ++relay.seq, id, data: toB64u(sealed) });
    await wait(80);
    expect(got).toHaveLength(1);
    await link.disconnect();
  });

  it('ends the link when the relay says it is gone', async () => {
    const { relay, link } = setup();
    await link.start();
    relay.gone = true;
    await until(() => link.getState().status === 'ended');
    expect(link.getState()).toMatchObject({ status: 'ended' });
  });
});

describe('old barcodes are not typed in (review R4-S3)', () => {
  it('a barcode that waited over a minute on the relay is deleted but never handed on; a photo still is', async () => {
    const { relay, got, link } = setup();
    const told: number[] = [];
    link.onStaleBarcodes((n) => told.push(n));
    await link.start();
    const { sessionId, key } = session(link);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]);
    relay.clock = NOW - 120_000; // two minutes ago, while the PC was asleep
    const old1 = await relay.push(sessionId, key, { kind: 'barcode', text: 'OLD-1' });
    const old2 = await relay.push(sessionId, key, { kind: 'barcode', text: 'OLD-2' });
    const photo = await relay.push(sessionId, key, { kind: 'pack', mime: 'image/jpeg' }, jpeg);
    relay.clock = NOW - 2_000; // a scan from just now
    const fresh = await relay.push(sessionId, key, { kind: 'barcode', text: 'NOW' });
    await until(() => relay.acked.length === 4);
    expect(relay.acked.sort()).toEqual([old1, old2, photo, fresh].sort());
    expect(got.map((g) => (g.kind === 'barcode' ? g.text : g.kind))).toEqual(['pack', 'NOW']);
    expect(link.staleBarcodes).toBe(2);
    await until(() => told.length === 1);
    expect(told).toEqual([2]); // one message for the burst
    await link.disconnect();
  });

  it('a PC clock set ten minutes wrong either way does not make a fresh scan look old', async () => {
    for (const offset of [10 * 60_000, -10 * 60_000]) {
      const { relay, got, link } = setup({ now: () => NOW + offset });
      await link.start();
      const { sessionId, key } = session(link);
      await relay.push(sessionId, key, { kind: 'barcode', text: 'LIVE' });
      await until(() => relay.acked.length === 1);
      expect(got).toEqual([{ kind: 'barcode', text: 'LIVE' }]);
      expect(link.staleBarcodes).toBe(0);
      await link.disconnect();
    }
  });

  it('after a reload, scans queued while the page was closed are not typed in', async () => {
    const first = setup();
    await first.link.start();
    const { sessionId, key } = session(first.link);
    const reloadedAt = NOW + 5 * 60_000;
    const second = setup({
      now: () => reloadedAt,
      storage: {
        getItem: (k) => first.store.get(k) ?? null,
        setItem: (k, v) => void first.store.set(k, v),
        removeItem: () => undefined,
      },
    });
    second.relay.clock = NOW + 30_000; // scanned 4.5 minutes before the page came back
    await second.relay.push(sessionId, key, { kind: 'barcode', text: 'QUEUED' });
    second.relay.clock = reloadedAt - 1_000;
    await second.relay.push(sessionId, key, { kind: 'barcode', text: 'JUST-NOW' });
    first.link['stopReceiving'](); // the first page is gone
    second.link.resume();
    await until(() => second.relay.acked.length === 2);
    expect(second.got).toEqual([{ kind: 'barcode', text: 'JUST-NOW' }]);
    await second.link.disconnect();
  });
});

describe('the socket', () => {
  function socketRig() {
    const sockets: (SocketLike & {
      sent: string[];
      open(): void;
      say(m: unknown): void;
      drop(): void;
    })[] = [];
    const makeSocket = (url: string) => {
      const s = {
        url,
        sent: [] as string[],
        onopen: null as (() => void) | null,
        onmessage: null as ((e: { data: unknown }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        send: (d: string) => void s.sent.push(d),
        close: () => undefined,
        open: () => s.onopen?.(),
        say: (m: unknown) => s.onmessage?.({ data: JSON.stringify(m) }),
        drop: () => s.onclose?.(),
      };
      sockets.push(s);
      return s;
    };
    return { sockets, makeSocket };
  }

  it('authenticates first, takes pushed items and acknowledges over the socket', async () => {
    const { sockets, makeSocket } = socketRig();
    const { relay, got, link } = setup({ makeSocket });
    await link.start();
    const { sessionId, key } = session(link);
    const ws = sockets[0]!;
    ws.open();
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ op: 'auth', after: 0 });
    expect(link.getState()).toMatchObject({ status: 'active', phones: null });
    ws.say({ op: 'ready', phones: 0, expiresAt: EXPIRES });
    expect(link.getState()).toMatchObject({ status: 'active', transport: 'ws', phones: 0 });
    const id = await relay.push(sessionId, key, { kind: 'barcode', text: 'LIVE' });
    ws.say({ op: 'item', ...relay.items[0]! });
    await until(() => got.length === 1);
    expect(JSON.parse(ws.sent[1]!)).toEqual({ op: 'ack', ids: [id] });
    ws.say({ op: 'phones', phones: 2 });
    expect(link.getState()).toMatchObject({ phones: 2 });
    ws.say({ op: 'gone' });
    expect(link.getState()).toMatchObject({ status: 'ended' });
  });

  it('falls back to polling when the socket cannot open', async () => {
    const { sockets, makeSocket } = socketRig();
    const { relay, got, link } = setup({ makeSocket });
    await link.start();
    const { sessionId, key } = session(link);
    sockets[0]!.drop(); // never opened
    await until(() => sockets.length === 2, 3000);
    sockets[1]!.drop();
    await relay.push(sessionId, key, { kind: 'barcode', text: 'VIA-POLL' });
    await until(() => got.length === 1, 3000);
    expect(link.getState()).toMatchObject({ transport: 'poll' });
    await link.disconnect();
  });
});

describe('disconnect and resume', () => {
  it('tells the relay, forgets the session and stops listening', async () => {
    const { relay, link, store } = setup();
    await link.start();
    expect(store.size).toBe(1);
    await link.disconnect();
    expect(relay.disconnected).toBe(true);
    expect(store.size).toBe(0);
    expect(link.getState()).toEqual({ status: 'ended', reason: 'The phone scan link has ended.' });
  });

  it.each(['offline', 'server'] as const)(
    'stops receiving and restores only the pending end after a %s failure',
    async (failure) => {
      const first = setup();
      await first.link.start();
      first.relay.disconnectFailure = failure;

      const attempt = first.link.disconnect();
      expect(first.link.getState()).toEqual({ status: 'ending', expiresAt: EXPIRES });
      await attempt;
      expect(first.link.getState()).toEqual({ status: 'end-pending', expiresAt: EXPIRES });
      expect(first.relay.disconnected).toBe(false);
      expect(JSON.parse(first.store.get('dawa-phone-link-v1')!)).not.toHaveProperty('key');

      const second = setup({
        storage: {
          getItem: (k) => first.store.get(k) ?? null,
          setItem: (k, v) => void first.store.set(k, v),
          removeItem: (k) => void first.store.delete(k),
        },
      });
      second.link.resume();
      expect(second.link.getState()).toEqual({ status: 'end-pending', expiresAt: EXPIRES });
      expect(second.relay.disconnects).toBe(0);
      await second.link.disconnect();
      expect(second.relay.disconnected).toBe(true);
      expect(second.link.getState()).toEqual({
        status: 'ended',
        reason: 'The phone scan link has ended.',
      });
      expect(first.store.size).toBe(0);
    },
  );

  it('does not retry ending a link past its expiry', async () => {
    let time = NOW;
    const { relay, link, store } = setup({ now: () => time });
    await link.start();
    relay.disconnectFailure = 'offline';
    await link.disconnect();
    time = EXPIRES + 1;
    await link.disconnect();
    expect(relay.disconnects).toBe(1);
    expect(link.getState()).toEqual({
      status: 'ended',
      reason: 'The phone scan link has expired.',
    });
    expect(store.size).toBe(0);
  });

  it('a reloaded page carries on with the same session (same address, same key)', async () => {
    const first = setup();
    await first.link.start();
    const before = session(first.link);
    const second = setup({
      storage: {
        getItem: (k) => first.store.get(k) ?? null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    });
    second.link.resume();
    const after = session(second.link);
    expect(after.url).toBe(before.url);
    await first.link.disconnect();
    await second.link.disconnect();
  });

  it('after a reload an item the relay replays is not used a second time', async () => {
    const first = setup();
    await first.link.start();
    const { sessionId, key } = session(first.link);
    await first.relay.push(sessionId, key, { kind: 'barcode', text: 'ONCE' });
    await until(() => first.got.length === 1);
    const sealedAgain = first.relay.items.length
      ? first.relay.items[0]!
      : { seq: 9, id: '', phone: 1, at: 1, data: '' };
    const id = JSON.parse(first.store.get('dawa-phone-link-v1')!).seen[0] as string;
    const second = setup({
      storage: {
        getItem: (k) => first.store.get(k) ?? null,
        setItem: (k, v) => void first.store.set(k, v),
        removeItem: () => undefined,
      },
    });
    second.link.resume();
    second.relay.items.push({
      ...sealedAgain,
      seq: 5,
      id,
      data: toB64u(await sealItem(key, sessionId, { id, kind: 'barcode', at: 1, text: 'ONCE' })),
    });
    await wait(100);
    expect(second.got).toHaveLength(0);
    await first.link.disconnect();
    await second.link.disconnect();
  });

  it('does not resume an expired session', async () => {
    const first = setup();
    await first.link.start();
    const second = setup({
      now: () => EXPIRES + 1,
      storage: {
        getItem: (k) => first.store.get(k) ?? null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    });
    second.link.resume();
    expect(second.link.getState()).toEqual({ status: 'idle' });
    await first.link.disconnect();
  });
});

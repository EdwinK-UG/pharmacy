import { describe, expect, it } from 'vitest';
import { lanBaseUrl } from './hub.js';
import { testPharmacy, type TestDevice } from './testkit.js';
import {
  checkLanLink,
  hubAnswerSdp,
  lanFetch,
  lanLink,
  parseLanLink,
  signLanLink,
  type LanHubRecord,
} from './webrtc.js';
import {
  ChannelClosedError,
  FRAME_DATA,
  channelFetch,
  channelPair,
  serveChannel,
  type MessageChannelLike,
} from './channel.js';

const URL0 = 'https://lan-hub.dawatill.invalid/v1/sync/push';

const CHALLENGE = '0123456789abcdef0123456789abcdef';

function echoServer(ch: MessageChannelLike) {
  return serveChannel(
    ch,
    async (r, ctx) => {
      expect(ctx.challenge).toBe(CHALLENGE);
      const body = new Uint8Array(await r.arrayBuffer());
      return new Response(body, {
        status: 200,
        headers: { 'x-method': r.method, 'x-proof': r.headers.get('x-dawa-device') ?? '' },
      });
    },
    CHALLENGE,
  );
}

describe('channel framing (ADR-027 §3)', () => {
  it('carries a request and its answer, cut into frames, both ways', async () => {
    const [till, hub] = channelPair();
    const sent: number[] = [];
    const send = till.send.bind(till);
    till.send = (d) => {
      sent.push(d.length);
      send(d);
    };
    echoServer(hub);
    const fetch = channelFetch(till);
    const big = new Uint8Array(1024 * 1024).map((_, i) => i % 251);
    const res = await fetch(
      new Request(URL0, { method: 'POST', body: big, headers: { 'x-dawa-device': 'p' } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-method')).toBe('POST');
    expect(res.headers.get('x-proof')).toBe('p');
    const back = new Uint8Array(await res.arrayBuffer());
    expect(back.length).toBe(big.length);
    expect(back.every((v, i) => v === big[i])).toBe(true);
    expect(Math.max(...sent)).toBeLessThanOrEqual(FRAME_DATA + 6);
    expect(sent.length).toBeGreaterThan(60);
  });

  it('keeps concurrent requests apart', async () => {
    const [till, hub] = channelPair();
    echoServer(hub);
    const fetch = channelFetch(till);
    const bodies = [1, 2, 3, 4].map((n) => new Uint8Array(40_000).fill(n));
    const answers = await Promise.all(
      bodies.map((b) => fetch(new Request(URL0, { method: 'POST', body: b }))),
    );
    for (const [i, a] of answers.entries()) {
      const back = new Uint8Array(await a.arrayBuffer());
      expect(back.length === bodies[i]?.length && back.every((v) => v === i + 1)).toBe(true);
    }
  });

  it('fails waiting requests when the channel closes, and new ones at once', async () => {
    const [till, hub] = channelPair();
    serveChannel(hub, () => new Promise<Response>(() => undefined), CHALLENGE); // never answers
    const fetch = channelFetch(till);
    const pending = fetch(new Request(URL0, { method: 'POST', body: new Uint8Array(1) }));
    hub.close();
    await expect(pending).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(fetch(new Request(URL0))).rejects.toBeInstanceOf(ChannelClosedError);
  });

  it('times out a request the hub never answers', async () => {
    const [till, hub] = channelPair();
    serveChannel(hub, () => new Promise<Response>(() => undefined), CHALLENGE);
    const fetch = channelFetch(till, { timeoutMs: 30 });
    await expect(fetch(new Request(URL0))).rejects.toThrow(/did not answer/);
  });

  it('the hub refuses anything but a sync request, and garbage frames change nothing', async () => {
    const [till, hub] = channelPair();
    let calls = 0;
    serveChannel(
      hub,
      () => {
        calls += 1;
        return Promise.resolve(new Response('{}'));
      },
      CHALLENGE,
    );
    const fetch = channelFetch(till);
    const res = await fetch(new Request('https://lan-hub.dawatill.invalid/admin'));
    expect(res.status).toBe(400);
    till.send(new Uint8Array([9, 9]));
    till.send(new Uint8Array([2, 0, 0, 0, 7, 1, 1, 2, 3])); // an answer to nothing, at the hub
    const ok = await fetch(new Request('https://lan-hub.dawatill.invalid/v1/sync/heads'));
    expect(ok.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('holds at most two unfinished requests and 4 MB across them, then cuts the channel off', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const frame = (id: number, size: number) => {
      const f = new Uint8Array(6 + size);
      f[0] = 1; // a request frame…
      new DataView(f.buffer).setUint32(1, id);
      f[5] = 0; // …never finished
      return f;
    };
    // Three requests started, none finished.
    const [till, hub] = channelPair();
    serveChannel(hub, () => Promise.resolve(new Response('{}')), CHALLENGE);
    till.send(frame(1, 100));
    till.send(frame(2, 100));
    await tick();
    expect(till.open).toBe(true);
    till.send(frame(3, 100));
    await tick();
    expect(till.open).toBe(false);
    // Two requests whose unfinished parts add up past 4 MB.
    const [till2, hub2] = channelPair();
    serveChannel(hub2, () => Promise.resolve(new Response('{}')), CHALLENGE);
    for (let i = 0; i < 128; i++) till2.send(frame(1, 16 * 1024)); // 2 MB
    for (let i = 0; i < 128; i++) till2.send(frame(2, 16 * 1024)); // 4 MB in all
    await tick();
    expect(till2.open).toBe(true);
    till2.send(frame(2, 16 * 1024));
    await tick();
    expect(till2.open).toBe(false);
  });

  it('gives the till the channel’s challenge, once; a later one cannot replace it', async () => {
    const [till, hub] = channelPair();
    const client = channelFetch(till);
    echoServer(hub);
    expect(await client.challenge).toBe(CHALLENGE);
    hub.send(new Uint8Array([4, 0, 0, 0, 0, 1, ...new TextEncoder().encode('f'.repeat(32))]));
    expect(await client.challenge).toBe(CHALLENGE);
    // No challenge in time: the session never starts.
    const [quiet] = channelPair();
    await expect(channelFetch(quiet, { timeoutMs: 20 }).challenge).rejects.toThrow(/did not start/);
  });

  it('passes the hub’s new-head notices to the till', async () => {
    const [till, hub] = channelPair();
    const heads: string[] = [];
    channelFetch(till, { onHead: (c) => heads.push(c) });
    echoServer(hub).notifyHead('0123456789abcdef:7');
    await new Promise((r) => setTimeout(r, 5));
    expect(heads).toEqual(['0123456789abcdef:7']);
  });

  it('sends a request only on the channel whose challenge it was signed for (lanFetch.fetchOn)', async () => {
    const challenges = ['a'.repeat(32), 'b'.repeat(32)];
    let n = 0;
    const ends: MessageChannelLike[] = [];
    const conn = lanFetch(
      () => {
        const [till, hub] = channelPair();
        serveChannel(hub, () => Promise.resolve(new Response('{}')), challenges[n++] ?? 'c');
        ends.push(till);
        return Promise.resolve(till);
      },
      (ch) => channelFetch(ch),
    );
    const signedFor = await conn.challenge();
    expect(signedFor).toBe(challenges[0]);
    // The hub dropped the till; the connection reconnects on the next request, to a new channel.
    ends[0]?.close();
    await expect(
      conn.fetchOn?.(signedFor, new Request('https://lan-hub.dawatill.invalid/v1/sync/heads')),
    ).rejects.toBeInstanceOf(ChannelClosedError);
    // Signed again for the new channel, it goes.
    const again = await conn.challenge();
    expect(again).toBe(challenges[1]);
    const res = await conn.fetchOn?.(
      again,
      new Request('https://lan-hub.dawatill.invalid/v1/sync/heads'),
    );
    expect(res?.status).toBe(200);
  });

  it('reconnects after the channel closes (lanFetch)', async () => {
    let connects = 0;
    let lastHub: MessageChannelLike | null = null;
    const lan = lanFetch(
      () => {
        connects += 1;
        const [till, hub] = channelPair();
        echoServer(hub);
        lastHub = hub;
        return Promise.resolve(till);
      },
      (ch) => channelFetch(ch),
    );
    expect((await lan.fetch(new Request(URL0, { method: 'POST', body: 'a' }))).status).toBe(200);
    expect(lan.connected).toBe(true);
    (lastHub as MessageChannelLike | null)?.close();
    expect(lan.connected).toBe(false);
    expect((await lan.fetch(new Request(URL0, { method: 'POST', body: 'b' }))).status).toBe(200);
    expect(connects).toBe(2);
    // While the hub cannot be reached, requests fail (the engine reports offline).
    const down = lanFetch(
      () => Promise.reject(new Error('no answer')),
      (ch) => channelFetch(ch),
    );
    await expect(down.fetch(new Request(URL0))).rejects.toThrow('no answer');
  });
});

describe('the hub’s QR link', () => {
  const record: LanHubRecord = {
    v: 1,
    licenceId: 'lic_LANTEST0001',
    kid: '0123456789abcdef',
    hubDeviceId: 'pc-hub01',
    addrs: ['192.168.1.20:47820', '10.0.0.5:47820'],
    ufrag: 'AbCd1234',
    pwd: 'abcdefghijklmnopqrstuv+/',
    fingerprint: 'A'.repeat(42) + 'E',
    t: 1_765_000_000_000,
    s: 'pc-hub01.1765000000000.00ff.' + 'a'.repeat(64) + '.sig',
  };

  it('round-trips, keeping everything in the fragment', () => {
    const link = lanLink('https://app.dawatill.app', record);
    const url = new URL(link);
    expect(url.search).toBe('?lan');
    expect(parseLanLink(link)).toEqual(record);
  });

  it('refuses malformed or hostile links', () => {
    const link = lanLink('https://app.dawatill.app', record);
    const bad = (from: string, to: string) => parseLanLink(link.replace(from, to));
    expect(parseLanLink('https://app.dawatill.app/?join#x')).toBeNull();
    expect(bad('192.168.1.20', '999.1.1.1')).toBeNull();
    expect(bad('47820%2C', '0%2C')).toBeNull();
    expect(bad('&u=AbCd1234', '&u=a%0Db')).toBeNull(); // no SDP injection through the ICE fields
    expect(bad('&k=0123456789abcdef', '&k=nothex')).toBeNull();
    expect(bad('v=1', 'v=2')).toBeNull();
    expect(bad('&t=1765000000000', '&t=soon')).toBeNull();
    // Only the hub PC's LAN addresses: private or carrier-grade NAT IPv4, never a public host.
    expect(bad('192.168.1.20', '8.8.8.8')).toBeNull();
    expect(bad('192.168.1.20', '172.32.0.1')).toBeNull();
    expect(bad('192.168.1.20', '100.128.0.1')).toBeNull();
    expect(bad('192.168.1.20', '100.64.3.4')).not.toBeNull();
    expect(bad('192.168.1.20', '172.20.0.9')).not.toBeNull();
  });

  it('is signed by the hub PC: a device accepts only its own pharmacy’s listed, unremoved hub', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
    const [pc, , other] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const licence = ph.licence();
    const unsigned = { ...record, licenceId: licence.licenceId, kid: ph.kid };
    const signed = await signLanLink(unsigned, pc.secretKeyHex);
    const ok = await checkLanLink(signed, { licence, kid: ph.kid });
    expect(ok).toEqual({ ok: true });
    // Anyone can type a link; changing any field breaks the signature.
    const moved = { ...signed, addrs: ['192.168.1.66:47820'] };
    expect((await checkLanLink(moved, { licence, kid: ph.kid })).ok).toBe(false);
    // Signed by another device of the pharmacy, naming the PC.
    const forged = await signLanLink(unsigned, other.secretKeyHex);
    expect((await checkLanLink(forged, { licence, kid: ph.kid })).ok).toBe(false);
    // Another key id.
    expect(await checkLanLink(signed, { licence, kid: 'f'.repeat(16) })).toMatchObject({
      reason: expect.stringContaining('another sync key') as unknown,
    });
    // The hub PC was removed.
    expect(
      await checkLanLink(signed, {
        licence,
        kid: ph.kid,
        notices: [{ deviceId: 'pc-hub01', pubKey: pc.publicKeyHex }],
      }),
    ).toMatchObject({ reason: expect.stringContaining('removed') as unknown });
    // And it survives the trip through a link.
    expect(parseLanLink(lanLink('https://app.dawatill.app', signed))).toEqual(signed);
    // Dated far in the future (it would stay "newest" for ever): refused; a little ahead is fine.
    const now = Date.now();
    const ahead = await signLanLink({ ...unsigned, t: now + 3_600_000 }, pc.secretKeyHex);
    expect(await checkLanLink(ahead, { licence, kid: ph.kid, now })).toMatchObject({
      reason: expect.stringContaining('future') as unknown,
    });
    const slightly = await signLanLink({ ...unsigned, t: now + 60_000 }, pc.secretKeyHex);
    expect(await checkLanLink(slightly, { licence, kid: ph.kid, now })).toEqual({ ok: true });
  });

  it('describes the hub as ICE-lite with the pinned fingerprint and one address', () => {
    const sdp = hubAnswerSdp(record, '192.168.1.20:47820');
    expect(sdp).toContain('a=ice-lite');
    expect(sdp).toContain('a=setup:passive');
    expect(sdp).toContain('a=fingerprint:sha-256 00:00:');
    expect(sdp).toContain('192.168.1.20 47820 typ host');
    expect(sdp.split('\r\n').filter((l) => l.startsWith('a=candidate')).length).toBe(1);
  });

  it('gives each hub its own relay origin (its own cursor)', () => {
    expect(lanBaseUrl('pc-hub01')).toBe('https://lan-pc-hub01.dawatill.invalid');
    expect(lanBaseUrl('PC_x.y')).toBe('https://lan-pc-x-y.dawatill.invalid');
  });
});

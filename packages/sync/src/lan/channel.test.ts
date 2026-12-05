import { describe, expect, it } from 'vitest';
import {
  ChannelClosedError,
  FRAME_DATA,
  channelFetch,
  channelPair,
  serveChannel,
  type MessageChannelLike,
} from './channel.js';
import {
  hubAnswerSdp,
  lanBaseUrl,
  lanFetch,
  lanLink,
  parseLanLink,
  type LanHubRecord,
} from './webrtc.js';

const URL0 = 'https://lan-hub.dawatill.invalid/v1/sync/push';

function echoServer(ch: MessageChannelLike) {
  return serveChannel(ch, async (r) => {
    const body = new Uint8Array(await r.arrayBuffer());
    return new Response(body, {
      status: 200,
      headers: { 'x-method': r.method, 'x-proof': r.headers.get('x-dawa-device') ?? '' },
    });
  });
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
    serveChannel(hub, () => new Promise<Response>(() => undefined)); // never answers
    const fetch = channelFetch(till);
    const pending = fetch(new Request(URL0, { method: 'POST', body: new Uint8Array(1) }));
    hub.close();
    await expect(pending).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(fetch(new Request(URL0))).rejects.toBeInstanceOf(ChannelClosedError);
  });

  it('times out a request the hub never answers', async () => {
    const [till, hub] = channelPair();
    serveChannel(hub, () => new Promise<Response>(() => undefined));
    const fetch = channelFetch(till, { timeoutMs: 30 });
    await expect(fetch(new Request(URL0))).rejects.toThrow(/did not answer/);
  });

  it('the hub refuses anything but a sync request, and garbage frames change nothing', async () => {
    const [till, hub] = channelPair();
    let calls = 0;
    serveChannel(hub, () => {
      calls += 1;
      return Promise.resolve(new Response('{}'));
    });
    const fetch = channelFetch(till);
    const res = await fetch(new Request('https://lan-hub.dawatill.invalid/admin'));
    expect(res.status).toBe(400);
    till.send(new Uint8Array([9, 9]));
    till.send(new Uint8Array([2, 0, 0, 0, 7, 1, 1, 2, 3])); // an answer to nothing, at the hub
    const ok = await fetch(new Request('https://lan-hub.dawatill.invalid/v1/sync/heads'));
    expect(ok.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('passes the hub’s new-head notices to the till', async () => {
    const [till, hub] = channelPair();
    const heads: string[] = [];
    channelFetch(till, { onHead: (c) => heads.push(c) });
    echoServer(hub).notifyHead('0123456789abcdef:7');
    await new Promise((r) => setTimeout(r, 5));
    expect(heads).toEqual(['0123456789abcdef:7']);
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

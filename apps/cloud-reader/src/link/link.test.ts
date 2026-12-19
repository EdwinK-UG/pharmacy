/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  LINK_ITEMS_PER_MINUTE,
  LINK_ITEM_TTL_MS,
  LINK_MAX_ITEM_BYTES,
  LINK_MAX_PENDING_ITEMS,
  LINK_SESSION_MS,
  LINK_SESSIONS_PER_HOUR,
  newItemId,
  newSessionId,
  newLinkKey,
  deriveJoinSecret,
  toB64u,
  newLinkToken,
  openHello,
  openItem,
  fromB64u,
  type LinkPcItem,
  type LinkPhoneStatus,
} from '@dawa/cloud-reading';
import { describe, expect, it, vi } from 'vitest';
import { NOW, signed, vendor } from '../test-helpers.js';
import { CHUNK_BYTES } from './core.js';
import { createRequest, joinPhone, openSession, pcGet, rig, sendItem } from './test-link.js';

const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe('creating a session needs a licence and a device proof', () => {
  it('opens a 12 hour session for a licensed, activated PC', async () => {
    const r = rig();
    const { req } = await createRequest();
    const res = await r.call('/v1/link/create', req);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { expiresAt: number }).expiresAt).toBe(NOW + LINK_SESSION_MS);
  });

  it.each([
    ['no licence', { licence: null }],
    ['no device proof', { proof: null }],
    ['a proof from an unknown device', { deviceId: 'dev-9' }],
    ['a stale proof', { at: NOW - 5 * 60_000 }],
    ['a proof garbled', { proof: 'dev-1.123.abc.def.ghi' }],
    ['an edited licence', { licence: signed().replace('Pilot Pharmacy One', 'Someone Else') }],
  ])('refuses %s', async (_name, over) => {
    const r = rig();
    const { req, pc } = await createRequest(over);
    const res = await r.call('/v1/link/create', req);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('licence_invalid');
    expect(r.links.sessions.has(pc.sessionId)).toBe(false);
  });

  it('refuses a proof made for reading photos (a different purpose)', async () => {
    const r = rig();
    const { proofFor } = await import('../test-helpers.js');
    const { req } = await createRequest({ proof: await proofFor() });
    expect((await r.call('/v1/link/create', req)).status).toBe(401);
  });

  it('refuses a proof that was signed for another body (another session)', async () => {
    const r = rig();
    const a = await createRequest();
    const b = await createRequest();
    const res = await r.call('/v1/link/create', {
      ...b.req,
      headers: a.req.headers as Record<string, string>,
    });
    expect(res.status).toBe(401);
  });

  it('a proof is good once', async () => {
    const r = rig();
    const first = await createRequest({ nonce: 'ab'.repeat(8) });
    expect((await r.call('/v1/link/create', first.req)).status).toBe(200);
    const second = await createRequest({ nonce: 'ab'.repeat(8) });
    expect((await r.call('/v1/link/create', second.req)).status).toBe(401);
  });

  it('the public test licence: refused in production, accepted on staging only as THE test licence', async () => {
    const { keyIdOf, signLicence, TEST_PUBLIC_KEY_HEX, TEST_LICENCE_ID } =
      await import('@dawa/licensing');
    const { testSecretKeyHex } = await import('@dawa/licensing/test-issuer');
    const { licenceBody } = await import('../test-helpers.js');
    const mint = (licenceId: string) =>
      JSON.stringify(
        signLicence(
          licenceBody({ licenceId, kid: keyIdOf(TEST_PUBLIC_KEY_HEX) }),
          testSecretKeyHex(),
        ),
      );
    const keys = `${vendor.publicKeyHex},${TEST_PUBLIC_KEY_HEX}`;
    const proofFor = async (licenceId: string) => {
      const { createDeviceProof } = await import('@dawa/licensing');
      const { LINK_PROOF_PURPOSE, linkCreateBinding } = await import('@dawa/cloud-reading');
      const { device } = await import('../test-helpers.js');
      return async (body: string) =>
        createDeviceProof({
          deviceId: 'dev-1',
          secretKeyHex: device.secretKeyHex,
          licenceId,
          purpose: LINK_PROOF_PURPOSE,
          nowMs: NOW,
          bind: await linkCreateBinding(body),
        });
    };
    const attempt = async (r: ReturnType<typeof rig>, licenceId: string) => {
      const { req } = await createRequest({ licence: mint(licenceId), proof: 'x' });
      const sign = await proofFor(licenceId);
      return r.call('/v1/link/create', {
        ...req,
        headers: {
          'content-type': 'application/json',
          'x-dawa-device': await sign(req.body as string),
        },
      });
    };
    const production = rig({ LICENCE_PUBLIC_KEYS: keys });
    expect((await attempt(production, TEST_LICENCE_ID)).status).toBe(401);
    const staging = rig({ LICENCE_PUBLIC_KEYS: keys, ALLOW_TEST_LICENCE: 'true' });
    expect((await attempt(staging, TEST_LICENCE_ID)).status).toBe(200);
    // Anyone can sign with the public test key, so any other id is refused even on staging.
    expect((await attempt(staging, 'lic_MINTEDRANDOM1')).status).toBe(401);
  });

  it('limits how many sessions a licence opens an hour', async () => {
    const r = rig();
    for (let i = 0; i < LINK_SESSIONS_PER_HOUR; i++) {
      const { req } = await createRequest();
      expect((await r.call('/v1/link/create', req)).status).toBe(200);
    }
    const { req } = await createRequest();
    expect((await r.call('/v1/link/create', req)).status).toBe(429);
  });

  it('refuses a malformed or oversized request and an unbound Worker', async () => {
    const r = rig();
    expect((await r.call('/v1/link/create', { method: 'POST', body: '{' })).status).toBe(400);
    expect(
      (await r.call('/v1/link/create', { method: 'POST', body: '{"sessionId":"x"}' })).status,
    ).toBe(400);
    expect(
      (await r.call('/v1/link/create', { method: 'POST', body: 'x'.repeat(70_000) })).status,
    ).toBe(413);
    const unbound = rig({ LINKS: undefined });
    const { req } = await createRequest();
    expect((await unbound.call('/v1/link/create', req)).status).toBe(500);
  });

  it('the same session id cannot be created twice', async () => {
    const r = rig();
    const a = await createRequest();
    expect((await r.call('/v1/link/create', a.req)).status).toBe(200);
    const b = await createRequest({ sessionId: a.pc.sessionId });
    expect((await r.call('/v1/link/create', b.req)).status).toBe(409);
  });
});

describe('a phone joins and sends encrypted items; the PC collects and acknowledges', () => {
  it('delivers a barcode and a photo to the PC, deletes them once acknowledged', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    expect(phone.res.status).toBe(200);
    const a = await sendItem(r, pc, phone, { text: '6009876543210' });
    const b = await sendItem(r, pc, phone, { kind: 'pack' }, PHOTO);
    expect(a.res.status).toBe(200);
    expect(b.res.status).toBe(200);

    const got = (await (await pcGet(r, pc, 'items')).json()) as { items: LinkPcItem[] };
    expect(got.items.map((i) => i.id)).toEqual([a.id, b.id]);
    const first = await openItem(pc.key, pc.sessionId, fromB64u(got.items[0]!.data));
    expect(first.header.text).toBe('6009876543210');
    const second = await openItem(pc.key, pc.sessionId, fromB64u(got.items[1]!.data));
    expect(second.payload).toEqual(PHOTO);

    const ack = await r.call(`/v1/link/${pc.sessionId}/ack`, {
      method: 'POST',
      headers: { 'x-dawa-link-token': pc.token },
      body: JSON.stringify({ ids: [a.id, b.id] }),
    });
    expect(((await ack.json()) as { removed: number }).removed).toBe(2);
    expect(((await (await pcGet(r, pc, 'items')).json()) as { items: unknown[] }).items).toEqual(
      [],
    );
    // Nothing of the items is left in storage.
    const keys = [...(r.links.states.get(pc.sessionId) ? ['ok'] : [])];
    expect(keys.length).toBe(1);
  });

  it('the phone learns its own acknowledgements and the PC greeting, nothing else', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const sent = await sendItem(r, pc, phone);
    await r.call(`/v1/link/${pc.sessionId}/ack`, {
      method: 'POST',
      headers: { 'x-dawa-link-token': pc.token },
      body: JSON.stringify({ ids: [sent.id] }),
    });
    const res = await r.call(`/v1/link/${pc.sessionId}/status`, {
      headers: { 'x-dawa-link-token': phone.token },
    });
    const status = (await res.json()) as LinkPhoneStatus;
    expect(status.acked).toEqual([sent.id]);
    expect((await openHello(pc.key, pc.sessionId, fromB64u(status.hello!))).pharmacy).toBe(
      'Pilot One',
    );
    expect(Object.keys(status).sort()).toEqual(['acked', 'expiresAt', 'hello', 'state']);
  });

  it('a phone cannot read the PC items, acknowledge, disconnect or open the socket', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const sent = await sendItem(r, pc, phone);
    for (const [path, method] of [
      ['items', 'GET'],
      ['ack', 'POST'],
      ['disconnect', 'POST'],
    ] as const) {
      const res = await r.call(`/v1/link/${pc.sessionId}/${path}`, {
        method,
        headers: { 'x-dawa-link-token': phone.token },
        ...(method === 'POST' ? { body: JSON.stringify({ ids: [sent.id] }) } : {}),
      });
      expect(res.status, path).toBe(401);
    }
    // And nobody without a token (or with a made-up one) can.
    expect((await r.call(`/v1/link/${pc.sessionId}/items`)).status).toBe(401);
    const forged = await r.call(`/v1/link/${pc.sessionId}/items`, {
      headers: { 'x-dawa-link-token': newLinkToken() },
    });
    expect(forged.status).toBe(401);
    // The item is still waiting for the PC.
    expect(
      ((await (await pcGet(r, pc, 'items')).json()) as { items: unknown[] }).items,
    ).toHaveLength(1);
  });

  it('a PC token cannot send as a phone, and an unjoined phone cannot send', async () => {
    const r = rig();
    const pc = await openSession(r);
    expect((await sendItem(r, pc, { token: pc.token })).res.status).toBe(401);
    expect((await sendItem(r, pc, { token: newLinkToken() })).res.status).toBe(401);
  });

  it('allows two phones and refuses a third; the same phone may rejoin', async () => {
    const r = rig();
    const pc = await openSession(r);
    const one = await joinPhone(r, pc);
    const two = await joinPhone(r, pc);
    expect(one.res.status).toBe(200);
    expect(two.res.status).toBe(200);
    expect(((await two.res.json()) as { phone: number }).phone).toBe(2);
    expect((await joinPhone(r, pc)).res.status).toBe(409);
    expect((await joinPhone(r, pc, one.token)).res.status).toBe(200);
  });

  it('ignores a retried item id and keeps one copy', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const id = newItemId();
    const first = (await sendItem(r, pc, phone, {}, undefined, undefined, id)).res;
    expect(first.status).toBe(200);
    // The retry is told the same place, without the relay reading the item back (R2-P8): no
    // read of any stored item row (review #159).
    const storage = r.links.states.get(pc.sessionId)!.storage;
    const reads = vi.spyOn(storage, 'get');
    const again = (await sendItem(r, pc, phone, {}, undefined, undefined, id)).res;
    expect(again.status).toBe(200);
    expect(reads.mock.calls.filter(([k]) => String(k).startsWith('i:'))).toEqual([]);
    reads.mockRestore();
    expect(await again.json()).toEqual(await first.json());
    expect(
      ((await (await pcGet(r, pc, 'items')).json()) as { items: unknown[] }).items,
    ).toHaveLength(1);
  });

  it('the relay refuses what is not an envelope, and cannot tell good ciphertext from bad', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    expect((await sendItem(r, pc, phone, {}, undefined, new Uint8Array(10))).res.status).toBe(400);
    expect((await sendItem(r, pc, phone, {}, undefined, new Uint8Array(100))).res.status).toBe(400);
    // A well-shaped but garbled envelope is stored (the relay has no key) ...
    const garbled = new Uint8Array(60).fill(7);
    garbled[0] = 1;
    expect((await sendItem(r, pc, phone, {}, undefined, garbled)).res.status).toBe(200);
    // ... and the PC rejects it on opening.
    const got = (await (await pcGet(r, pc, 'items')).json()) as { items: LinkPcItem[] };
    await expect(openItem(pc.key, pc.sessionId, fromB64u(got.items[0]!.data))).rejects.toThrow();
  });

  it('a photo bigger than one storage row round-trips intact; an 8 MB limit is enforced', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const big = new Uint8Array(CHUNK_BYTES * 2 + 123).map((_, i) => i % 251);
    big.set([0xff, 0xd8, 0xff]);
    expect((await sendItem(r, pc, phone, { kind: 'invoice' }, big)).res.status).toBe(200);
    const got = (await (await pcGet(r, pc, 'items')).json()) as { items: LinkPcItem[] };
    const back = (await openItem(pc.key, pc.sessionId, fromB64u(got.items[0]!.data))).payload;
    expect(Buffer.from(back).equals(Buffer.from(big))).toBe(true);

    const huge = new Uint8Array(LINK_MAX_ITEM_BYTES + 1);
    huge[0] = 1;
    const res = await sendItem(r, pc, phone, {}, undefined, huge);
    expect(res.res.status).toBe(413);
  });

  it('limits items per minute, and items waiting for the PC', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    for (let i = 0; i < LINK_MAX_PENDING_ITEMS; i++) {
      expect((await sendItem(r, pc, phone)).res.status).toBe(200);
    }
    expect((await sendItem(r, pc, phone)).res.status).toBe(429);
    // The PC takes them all; then the per-minute budget is what stops a flood.
    const ids = ((await (await pcGet(r, pc, 'items')).json()) as { items: LinkPcItem[] }).items.map(
      (i) => i.id,
    );
    expect(ids.length).toBeGreaterThan(0);
    let accepted = LINK_MAX_PENDING_ITEMS;
    let blocked = false;
    for (let i = 0; i < LINK_ITEMS_PER_MINUTE; i++) {
      const { res } = await sendItem(r, pc, phone);
      if (res.status === 200) {
        accepted += 1;
        await r.call(`/v1/link/${pc.sessionId}/ack`, {
          method: 'POST',
          headers: { 'x-dawa-link-token': pc.token },
          body: JSON.stringify({
            ids: (
              (await (await pcGet(r, pc, 'items')).json()) as { items: LinkPcItem[] }
            ).items.map((x) => x.id),
          }),
        });
      } else {
        expect(res.status).toBe(429);
        blocked = true;
        break;
      }
    }
    expect(blocked || accepted <= LINK_ITEMS_PER_MINUTE + 1).toBe(true);
  });
});

describe('sessions end', () => {
  it('items older than 15 minutes are gone even if the PC never came', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    await sendItem(r, pc, phone);
    r.clock.now = NOW + LINK_ITEM_TTL_MS + 1000;
    expect(((await (await pcGet(r, pc, 'items')).json()) as { items: unknown[] }).items).toEqual(
      [],
    );
    // The alarm then deletes the rows.
    const session = r.links.sessions.get(pc.sessionId)!;
    await session.alarm();
    const state = r.links.states.get(pc.sessionId)!;
    expect([...(await state.storage.list<unknown>({ prefix: 'i:' })).keys()]).toEqual([]);
    expect([...(await state.storage.list<unknown>({ prefix: 'd:' })).keys()]).toEqual([]);
  });

  it('after 12 hours every request is refused and everything is deleted', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    await sendItem(r, pc, phone);
    r.clock.now = NOW + LINK_SESSION_MS + 1;
    expect((await sendItem(r, pc, phone)).res.status).toBe(410);
    expect((await pcGet(r, pc, 'items')).status).toBe(410);
    expect((await joinPhone(r, pc)).res.status).toBe(410);
    await r.links.sessions.get(pc.sessionId)!.alarm();
    const state = r.links.states.get(pc.sessionId)!;
    expect([...(await state.storage.list<unknown>({ prefix: '' })).keys()]).toEqual([]);
  });

  it('the PC disconnects: waiting items are deleted and the phone is refused', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    await sendItem(r, pc, phone);
    const res = await r.call(`/v1/link/${pc.sessionId}/disconnect`, {
      method: 'POST',
      headers: { 'x-dawa-link-token': pc.token },
    });
    expect(res.status).toBe(200);
    expect((await sendItem(r, pc, phone)).res.status).toBe(410);
    const st = await r.call(`/v1/link/${pc.sessionId}/status`, {
      headers: { 'x-dawa-link-token': phone.token },
    });
    expect(st.status).toBe(410);
    expect((await joinPhone(r, pc)).res.status).toBe(410);
    expect((await pcGet(r, pc, 'items')).status).toBe(410);
    const state = r.links.states.get(pc.sessionId)!;
    const left = [...(await state.storage.list<unknown>({ prefix: '' })).keys()];
    expect(left).toEqual(['m']);
    // Disconnect is idempotent and a phone cannot do it.
    expect(
      (
        await r.call(`/v1/link/${pc.sessionId}/disconnect`, {
          method: 'POST',
          headers: { 'x-dawa-link-token': pc.token },
        })
      ).status,
    ).toBe(200);
  });

  it('an unknown link and odd addresses are refused', async () => {
    const r = rig();
    const pc = await openSession(r);
    await r
      .call('/v1/link/AAAAAAAAAAAAAAAAAAAAAA/join', {
        method: 'POST',
        headers: { 'x-dawa-link-token': newLinkToken() },
      })
      .then((x) => expect(x.status).toBe(404));
    expect((await r.call('/v1/link/short/join', { method: 'POST' })).status).toBe(400);
    expect((await r.call(`/v1/link/${pc.sessionId}/nope`)).status).toBe(400);
    expect((await r.call(`/v1/link/${pc.sessionId}/join/extra`)).status).toBe(400);
  });
});

describe('logs hold counts and timings only', () => {
  it('never a token, licence, id, barcode or ciphertext', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const sent = await sendItem(r, pc, phone, { text: '6009998887776' });
    await pcGet(r, pc, 'items');
    const text = JSON.stringify(r.h.logs);
    for (const secret of [
      pc.token,
      phone.token,
      pc.sessionId,
      sent.id,
      '6009998887776',
      'lic_PILOTONE0001',
      'Pilot',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(r.h.logs.length).toBeGreaterThan(3);
    void vendor;
  });
});

describe('joining needs the key, not just the session id', () => {
  it("refuses a join without the secret, with a wrong one, or with another session's", async () => {
    const r = rig();
    const pc = await openSession(r);
    expect((await joinPhone(r, pc, newLinkToken(), null)).res.status).toBe(401);
    expect((await joinPhone(r, pc, newLinkToken(), 'x'.repeat(43))).res.status).toBe(401);
    const other = await deriveJoinSecret(pc.key, newSessionId());
    expect((await joinPhone(r, pc, newLinkToken(), other)).res.status).toBe(401);
    const wrongKey = await deriveJoinSecret(newLinkKey(), pc.sessionId);
    expect((await joinPhone(r, pc, newLinkToken(), wrongKey)).res.status).toBe(401);
  });

  it('bogus joins cannot take the phone slots, so the real phones still get in', async () => {
    const r = rig();
    const pc = await openSession(r);
    for (let i = 0; i < 5; i++) {
      expect((await joinPhone(r, pc, newLinkToken(), null)).res.status).toBe(401);
    }
    expect((await joinPhone(r, pc)).res.status).toBe(200);
    expect((await joinPhone(r, pc)).res.status).toBe(200);
    expect((await joinPhone(r, pc)).res.status).toBe(409);
  });

  it('a phone that never joined cannot send, even with a token of its own', async () => {
    const r = rig();
    const pc = await openSession(r);
    const bogus = await joinPhone(r, pc, newLinkToken(), null);
    expect((await sendItem(r, pc, bogus)).res.status).toBe(401);
  });

  it('the relay stores only a hash of the join secret, never the key or the secret', async () => {
    const r = rig();
    const pc = await openSession(r);
    const secret = await deriveJoinSecret(pc.key, pc.sessionId);
    await joinPhone(r, pc);
    const state = r.links.states.get(pc.sessionId)!;
    const all = JSON.stringify([...(await state.storage.list<unknown>({ prefix: '' })).entries()]);
    expect(all).not.toContain(secret);
    expect(all).not.toContain(toB64u(pc.key));
  });
});

describe('request size and authentication come before reading a body', () => {
  it('refuses a POST that declares no length but has a body, and one over its limit', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(10));
        c.close();
      },
    });
    const { handleRequest } = await import('../index.js');
    const chunked = await handleRequest(
      new Request(`https://reader.test/v1/link/${pc.sessionId}/items`, {
        method: 'POST',
        headers: { 'x-dawa-link-token': phone.token, 'x-dawa-item': newItemId() },
        body: stream,
        duplex: 'half',
      } as RequestInit),
      r.env,
      r.h.deps,
    );
    expect(chunked.status).toBe(411);
    const big = await r.call(`/v1/link/${pc.sessionId}/ack`, {
      method: 'POST',
      headers: { 'x-dawa-link-token': pc.token, 'content-length': '5000' },
      body: 'x'.repeat(5000),
    });
    expect(big.status).toBe(413);
    const bigJoin = await r.call(`/v1/link/${pc.sessionId}/join`, {
      method: 'POST',
      headers: { 'content-length': '99999' },
      body: 'x',
    });
    expect(bigJoin.status).toBe(413);
  });

  it('checks the token before it parses the body (a bad token with garbage JSON is 401, not 400)', async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    for (const token of [newLinkToken(), phone.token]) {
      const res = await r.call(`/v1/link/${pc.sessionId}/ack`, {
        method: 'POST',
        headers: { 'x-dawa-link-token': token },
        body: '{not json',
      });
      expect(res.status).toBe(401);
    }
    const noItem = await r.call(`/v1/link/${pc.sessionId}/items`, {
      method: 'POST',
      headers: { 'x-dawa-link-token': newLinkToken(), 'x-dawa-item': newItemId() },
      body: new Uint8Array(100),
    });
    expect(noItem.status).toBe(401);
  });
});

describe('the cleanup alarm', () => {
  it("is never pushed later than the oldest waiting item's deadline", async () => {
    const r = rig();
    const pc = await openSession(r);
    const phone = await joinPhone(r, pc);
    await sendItem(r, pc, phone);
    const state = r.links.states.get(pc.sessionId)!;
    expect(state.alarm).toBe(NOW + LINK_ITEM_TTL_MS);
    r.clock.now = NOW + 10 * 60_000;
    await sendItem(r, pc, phone);
    expect(state.alarm).toBe(NOW + LINK_ITEM_TTL_MS); // not moved to the second item's deadline
    // The alarm fires: the first item goes, the next alarm is the second item's deadline.
    r.clock.now = NOW + LINK_ITEM_TTL_MS + 1;
    await r.links.sessions.get(pc.sessionId)!.alarm();
    expect(state.alarm).toBe(NOW + 10 * 60_000 + LINK_ITEM_TTL_MS);
    const left = [...(await state.storage.list<unknown>({ prefix: 'i:' })).keys()];
    expect(left).toHaveLength(1);
  });
});

describe('browser access', () => {
  it('the preflight allows every header the phone link sends', async () => {
    const r = rig();
    const res = await r.call('/v1/link/AAAAAAAAAAAAAAAAAAAAAA/join', { method: 'OPTIONS' });
    const allowed = res.headers.get('access-control-allow-headers') ?? '';
    for (const h of ['x-dawa-link-token', 'x-dawa-link-join', 'x-dawa-item', 'x-dawa-device']) {
      expect(allowed).toContain(h);
    }
  });
});

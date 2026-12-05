/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import { signRemovalNotice } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { chain } from '../cloud/testkit.js';
import { SyncHttpError, asOpRelay } from '../cloud/transport.js';
import { SYNC_DEVICE_HEADER, SYNC_PATHS } from '../cloud/protocol.js';
import { LanHub, memoryHubStore } from './hub.js';
import { lanClient, testHub, testPharmacy } from './testkit.js';

async function setup(over: Parameters<typeof testHub>[1] = {}) {
  const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
  const hub = testHub(ph, over);
  const [pc, a, b] = ph.devices as [
    (typeof ph.devices)[0],
    (typeof ph.devices)[0],
    (typeof ph.devices)[0],
  ];
  return { ph, hub, pc, a, b };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof SyncHttpError ? e.code : String(e);
  }
};

describe('LanHub: the cloud relay contract on the local network', () => {
  it('carries one device’s ops to another, leaving a device its own ops', async () => {
    const { ph, hub, a, b } = await setup();
    const ta = await lanClient(hub, ph, a);
    const tb = await lanClient(hub, ph, b);
    const ops = await chain('phone-01', 1, 3);
    expect(await ta.pushOnce(ops)).toEqual({ acceptedSeq: 3 });
    const page = await tb.pullPage(null);
    expect(page.ops.map((o) => o.id)).toEqual(ops.map((o) => o.id));
    expect((await ta.pullPage(null)).ops).toEqual([]);
    // A restored device asks for its own ops back.
    expect((await ta.pullPage(null, { includeOwnAfterSeq: 1 })).ops.map((o) => o.seq)).toEqual([
      1, 2, 3,
    ]);
  });

  it('continues a chain only by seq and hash: duplicate, overlap, gap and fork', async () => {
    const { ph, hub, a } = await setup();
    const ta = await lanClient(hub, ph, a);
    const ops = await chain('phone-01', 1, 5);
    await ta.pushOnce(ops.slice(0, 3));
    // The same range again (a lost reply) is a duplicate; a longer re-send continues after it.
    expect(await ta.pushOnce(ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    expect(await ta.pushOnce(ops)).toEqual({ acceptedSeq: 5 });
    // A gap.
    const later = await chain('phone-01', 7, 1, ops[4]!.hash);
    expect(await ta.pushOnce(later)).toEqual({ acceptedSeq: 5, conflict: 'gap' });
    // Another history for seq 6.
    const other = await chain('phone-01', 6, 1, 'f'.repeat(64));
    expect(await ta.pushOnce(other)).toEqual({ acceptedSeq: 5, conflict: 'fork' });
    // A different op at a held position.
    const forked = await chain('phone-01', 1, 6, 'e'.repeat(64));
    expect((await ta.pushOnce(forked)).conflict).toBe('fork');
  });

  it('gives a cursor of another relay `cursor_ahead`, which the relay adapter turns into reset', async () => {
    const { ph, hub, a, b } = await setup();
    await (await lanClient(hub, ph, a)).pushOnce(await chain('phone-01', 1, 2));
    const relay = asOpRelay(await lanClient(hub, ph, b));
    const page = await relay.pull('0123456789abcdef:1', 100);
    expect(page.reset).toBe(true);
    expect(page.ops).toHaveLength(2);
  });

  it('keeps one log across restarts of the hub (the same store), and a new log for a new store', async () => {
    const { ph, a, b } = await setup();
    const store = memoryHubStore();
    const opts = {
      store,
      licenceId: ph.licence().licenceId,
      kid: ph.kid,
      trustedKeys: [ph.vendor.publicKeyHex],
      allowTestLicence: false,
    };
    const first = new LanHub(opts);
    await (await lanClient(first, ph, a)).pushOnce(await chain('phone-01', 1, 2));
    const tb = await lanClient(first, ph, b);
    const cursor = (await tb.pullPage(null)).cursor;
    const again = new LanHub(opts);
    expect((await (await lanClient(again, ph, b)).pullPage(cursor)).ops).toEqual([]);
    const fresh = new LanHub({ ...opts, store: memoryHubStore() });
    expect(await code((await lanClient(fresh, ph, b)).pullPage(cursor))).toBe('cursor_ahead');
  });
});

describe('LanHub: who may use it (offline licence checks)', () => {
  it('refuses a device the licence does not list, and another pharmacy', async () => {
    const { ph, hub, a } = await setup();
    const stranger = (await testPharmacy(['phone-99'])).devices[0]!;
    // Claims to be a listed device, but signs with a key the licence does not list.
    const impostor = await lanClient(hub, ph, { ...a, secretKeyHex: stranger.secretKeyHex });
    expect(await code(impostor.pullPage(null))).toBe('licence_invalid');

    const other = await testPharmacy(['phone-01'], 'lic_OTHERPHARM01');
    // Signed by another vendor key: not trusted.
    expect(await code((await lanClient(hub, other, other.devices[0]!)).pullPage(null))).toBe(
      'licence_invalid',
    );
    // The same vendor, another pharmacy's licence.
    const otherLicence = ph.licence({ licenceId: 'lic_OTHERPHARM01' });
    const t = await lanClient(hub, ph, a, { licence: otherLicence });
    expect(await code(t.pullPage(null))).toBe('wrong_tenant');
  });

  it('refuses a licence without sync, and a push on a lapsed licence (pull still works)', async () => {
    const { ph, hub, a } = await setup();
    const noSync = await lanClient(hub, ph, a, { licence: ph.licence({ features: [] }) });
    expect(await code(noSync.pullPage(null))).toBe('not_entitled');

    // Paid up to 20 days ago: inside the 30-day grace, so still writable…
    const day = 24 * 3600_000;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const grace = await lanClient(hub, ph, a, {
      licence: ph.licence({ validUntil: iso(Date.now() - 20 * day) }),
    });
    expect(await code(grace.pushOnce(await chain('phone-01', 1, 1)))).toBe('ok');
    // …a year ago: read-only. Pull yes, push no.
    const lapsed = await lanClient(hub, ph, a, {
      licence: ph.licence({ validUntil: iso(Date.now() - 365 * day) }),
    });
    expect(await code(lapsed.pullPage(null))).toBe('ok');
    expect(await code(lapsed.pushOnce(await chain('phone-01', 2, 1)))).toBe('licence_invalid');
  });

  it('refuses an older licence revision once it has seen a newer one (a device removed since)', async () => {
    const { ph, hub, pc, a, b } = await setup();
    // The vendor re-issued the licence without phone-02 (revision 2); the PC shows it to the hub.
    const rev2 = ph.licence({ revision: 2, devices: [pc, a] });
    await (await lanClient(hub, ph, pc, { licence: rev2 })).pullPage(null);
    expect(await hub.newestLicence()).toBe(JSON.stringify(rev2));
    // phone-02 still holds revision 1, which lists it: refused.
    const removed = await lanClient(hub, ph, b);
    expect(await code(removed.pushOnce(await chain('phone-02', 1, 1)))).toBe('licence_invalid');
    // A device on revision 1 that IS in revision 2 must load the newer copy too.
    expect(await code((await lanClient(hub, ph, a)).pullPage(null))).toBe('licence_invalid');
    expect(await code((await lanClient(hub, ph, a, { licence: rev2 })).pullPage(null))).toBe('ok');
  });

  it('does not depend on the devices’ clocks (offline clocks drift), but a request works once', async () => {
    const { ph, hub, a } = await setup();
    const hoursOff = await lanClient(hub, ph, a, { clock: () => Date.now() - 5 * 3600_000 });
    expect(await code(hoursOff.pushOnce(await chain('phone-01', 1, 1)))).toBe('ok');

    // Replaying a captured request: refused.
    let captured: Request | null = null;
    const t = await lanClient(hub, ph, a, {
      fetch: (r) => {
        captured = r.clone();
        return hub.handle(r);
      },
    });
    await t.pullPage(null);
    expect(captured).not.toBeNull();
    const replay = await hub.handle(captured!);
    expect(replay.status).toBe(401);
    expect(await replay.text()).toContain('already used');
  });

  it('refuses a request whose proof was made for another request', async () => {
    const { ph, hub, a } = await setup();
    let proof = '';
    const t = await lanClient(hub, ph, a, {
      fetch: (r) => {
        proof = r.headers.get(SYNC_DEVICE_HEADER) ?? '';
        return hub.handle(r);
      },
    });
    await t.pullPage(null);
    const swapped = await hub.handle(
      new Request(`https://lan-hub.dawatill.invalid${SYNC_PATHS.heads}`, {
        headers: { [SYNC_DEVICE_HEADER]: proof.replace(/\.[^.]+$/, '.AAAA') },
      }),
    );
    expect(swapped.status).toBe(401);
  });

  it('refuses a device under another sync key', async () => {
    const { ph, hub, a } = await setup();
    const other = await testPharmacy(['x']);
    const t = await lanClient(hub, ph, a, { syncKey: other.syncKey });
    expect(await code(t.pullPage(null))).toBe('wrong_key');
  });

  it('refuses a key the owner removed, and serves the notice to every till', async () => {
    const { ph, hub: _unused, pc, a, b } = await setup();
    const notice = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'phone-02',
        pubKey: b.publicKeyHex,
        lastSeq: 1,
        lastHash: (await chain('phone-02', 1, 1))[0]!.hash,
        reason: 'lost',
        by: 'pc-hub01',
        at: '2026-12-05T10:00:00Z',
      },
      pc.secretKeyHex,
    );
    const hub = testHub(ph, { removalNotices: () => [notice] });
    const removed = await lanClient(hub, ph, b);
    expect(await code(removed.pullPage(null))).toBe('device_removed');
    // A forged notice (signed by the removed phone about the PC) changes nothing.
    const forged = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'pc-hub01',
        pubKey: pc.publicKeyHex,
        lastSeq: 0,
        lastHash: '',
        reason: 'lost',
        by: 'phone-02',
        at: '2026-12-05T10:00:00Z',
      },
      b.secretKeyHex,
    );
    const hub2 = testHub(ph, { removalNotices: () => [forged] });
    expect(await code((await lanClient(hub2, ph, pc)).pullPage(null))).toBe('ok');
    // The other tills receive the notice with their pulls (they verify it themselves).
    const ta = await lanClient(hub, ph, a);
    const res = await code(ta.pullPage(null));
    expect(res).toBe('ok');
  });
});

describe('LanHub: resource bounds', () => {
  it('limits requests per device per minute', async () => {
    const { ph, a, b } = await setup();
    const hub = testHub(ph, { limits: { perDeviceMinute: 3 } });
    const ta = await lanClient(hub, ph, a);
    for (let i = 0; i < 3; i++) expect(await code(ta.pullPage(null))).toBe('ok');
    expect(await code(ta.pullPage(null))).toBe('rate_limited');
    // Another device still gets through.
    expect(await code((await lanClient(hub, ph, b)).pullPage(null))).toBe('ok');
  });

  it('stops taking batches when its storage cap is reached', async () => {
    const { ph, a } = await setup();
    const hub = testHub(ph, { limits: { maxStoredBytes: 4000 } });
    const ta = await lanClient(hub, ph, a);
    const ops = await chain('phone-01', 1, 20);
    let stopped = '';
    for (let i = 0; i < ops.length && !stopped; i++) {
      const r = await code(ta.pushOnce([ops[i]!]));
      if (r !== 'ok') stopped = r;
    }
    expect(stopped).toBe('quota_exceeded');
    expect((await hub.heads()).usedBytes).toBeLessThanOrEqual(4000);
  });

  it('refuses a body over the batch limit before reading it', async () => {
    const { ph, hub } = await setup();
    const res = await hub.handle(
      new Request(`https://lan-hub.dawatill.invalid${SYNC_PATHS.push}`, {
        method: 'POST',
        headers: { 'content-length': String(2 * 1024 * 1024) },
        body: new Uint8Array(10),
      }),
    );
    expect(res.status).toBe(413);
    expect(ph.kid).toMatch(/^[0-9a-f]{16}$/);
  });
});

/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  createDeviceProof,
  signRemovalNotice,
  type Licence,
  type RemovalNotice,
} from '@dawa/licensing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PATHS, type PullResponse } from '../cloud/protocol.js';
import { FakeSyncServer, chain } from '../cloud/testkit.js';
import { deriveSyncKeys, newSyncKey } from '../cloud/crypto.js';
import {
  SyncHttpError,
  asOpRelay,
  createCloudTransport,
  memoryStateStore,
} from '../cloud/transport.js';
import { lanProxyFetch } from './proxy-client.js';
import { LanHub, memoryHubStore, memoryMarks, type LanHubOptions } from './hub.js';
import { bufferedHubStore, memoryKvBackend } from './kv-store.js';
import { lanClient, testHub, testPharmacy, type TestDevice, type TestPharmacy } from './testkit.js';

async function setup(over: Partial<LanHubOptions> = {}) {
  const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
  const hub = testHub(ph, over);
  const [pc, a, b] = ph.devices as [TestDevice, TestDevice, TestDevice];
  return { ph, hub, pc, a, b };
}

/**
 * The per-minute counters (requests per device and per hub, notices, failed authentications) reset
 * when the hub's clock enters a new minute. A test that counts requests against one of them gives
 * the hub a clock that stands still, so it never depends on where the wall clock is in its minute.
 */
const frozenClock =
  (at = Date.now()) =>
  () =>
    at;

/**
 * A wall clock that enters a new minute on every read: what a run that happens to straddle a
 * minute boundary looks like, made certain. Restored after each test.
 */
function wallClockCrossingAMinuteEachRead(): void {
  const start = Date.now();
  let reads = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => start + 60_000 * reads++);
}
afterEach(() => {
  vi.restoreAllMocks();
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof SyncHttpError ? e.code : String(e);
  }
};

/** A client that records the last pull answer the hub gave (removals, licence). */
async function watching(hub: LanHub, ph: TestPharmacy, d: TestDevice, licence?: Licence) {
  const seen: { pull: (PullResponse & { licence?: string; removalState?: unknown }) | null } = {
    pull: null,
  };
  const t = await lanClient(hub, ph, d, {
    ...(licence ? { licence } : {}),
    fetch: async (r, send) => {
      const res = await send(r);
      if (new URL(r.url).pathname === SYNC_PATHS.pull && res.ok) {
        seen.pull = (await res.clone().json()) as typeof seen.pull;
      }
      return res;
    },
  });
  return { t, seen };
}

function notice(
  ph: TestPharmacy,
  by: TestDevice,
  target: TestDevice,
  lastSeq: number,
  lastHash: string,
): RemovalNotice {
  return signRemovalNotice(
    {
      v: 1,
      licenceId: ph.licence().licenceId,
      deviceId: target.deviceId,
      pubKey: target.publicKeyHex,
      lastSeq,
      lastHash,
      reason: 'lost',
      by: by.deviceId,
      at: '2026-12-05T10:00:00Z',
    },
    by.secretKeyHex,
  );
}

/** Presents notices to the hub, as a till's LAN service does. */
async function present(hub: LanHub, ph: TestPharmacy, d: TestDevice, notices: unknown[]) {
  const t = await lanClient(hub, ph, d);
  // The transport has no notices call: send it through the same signed path.
  return (
    t as unknown as {
      send(m: string, p: string, b?: Uint8Array): Promise<Response>;
    }
  )
    .send('POST', '/v1/sync/notices', new TextEncoder().encode(JSON.stringify({ notices })))
    .then(async (r) => (await r.json()) as { accepted: number });
}

describe('LanHub: the cloud relay contract on the local network', () => {
  it('carries one device’s ops to another, leaving a device its own ops', async () => {
    const { ph, hub, a, b } = await setup();
    const ta = await lanClient(hub, ph, a);
    const tb = await lanClient(hub, ph, b);
    const ops = await chain('phone-01', 1, 3);
    expect(await ta.pushOnce(ops)).toEqual({ acceptedSeq: 3 });
    expect((await tb.pullPage(null)).ops.map((o) => o.id)).toEqual(ops.map((o) => o.id));
    expect((await ta.pullPage(null)).ops).toEqual([]);
    expect((await ta.pullPage(null, { includeOwnAfterSeq: 1 })).ops.map((o) => o.seq)).toEqual([
      1, 2, 3,
    ]);
  });

  it('continues a chain only by seq and hash: duplicate, overlap, gap and fork', async () => {
    const { ph, hub, a } = await setup();
    const ta = await lanClient(hub, ph, a);
    const ops = await chain('phone-01', 1, 5);
    await ta.pushOnce(ops.slice(0, 3));
    expect(await ta.pushOnce(ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    expect(await ta.pushOnce(ops)).toEqual({ acceptedSeq: 5 });
    const later = await chain('phone-01', 7, 1, ops[4]!.hash);
    expect(await ta.pushOnce(later)).toEqual({ acceptedSeq: 5, conflict: 'gap' });
    const other = await chain('phone-01', 6, 1, 'f'.repeat(64));
    expect(await ta.pushOnce(other)).toEqual({ acceptedSeq: 5, conflict: 'fork' });
    const forked = await chain('phone-01', 1, 6, 'e'.repeat(64));
    expect((await ta.pushOnce(forked)).conflict).toBe('fork');
  });

  it('a cursor of another relay is `cursor_ahead`, which the relay adapter turns into reset', async () => {
    const { ph, hub, a, b } = await setup();
    await (await lanClient(hub, ph, a)).pushOnce(await chain('phone-01', 1, 2));
    const relay = asOpRelay(await lanClient(hub, ph, b));
    const page = await relay.pull('0123456789abcdef:1', 100);
    expect(page.reset).toBe(true);
    expect(page.ops).toHaveLength(2);
  });
});

describe('LanHub: who may use it (v2 proofs, offline licence checks)', () => {
  it('a proof works on its own channel only: not another channel, another hub, or v1', async () => {
    const { ph, hub, a } = await setup();
    expect(await code((await lanClient(hub, ph, a)).pullPage(null))).toBe('ok');
    const otherChannel = await lanClient(hub, ph, a, { signChallenge: hub.newChallenge() });
    expect(await code(otherChannel.pullPage(null))).toBe('licence_invalid');
    const otherHub = await lanClient(hub, ph, a, { signRelayId: 'f'.repeat(32) });
    expect(await code(otherHub.pullPage(null))).toBe('licence_invalid');
    const cloudProof = await lanClient(hub, ph, a, { signV1: true });
    expect(await code(cloudProof.pullPage(null))).toBe('licence_invalid');
    // A request captured on one channel and played on another.
    let captured: Request | null = null;
    const t = await lanClient(hub, ph, a, {
      fetch: (r, send) => {
        captured = r.clone();
        return send(r);
      },
    });
    await t.pullPage(null);
    const replay = await hub.handle(captured!, { challenge: hub.newChallenge() });
    expect(replay.status).toBe(401);
  });

  it('a channel whose requests keep failing authentication is refused before the checks', async () => {
    wallClockCrossingAMinuteEachRead();
    const { ph, hub, a } = await setup({
      now: frozenClock(),
      limits: { failedPerChannelMinute: 3 },
    });
    const challenge = hub.newChallenge();
    // Signed for another channel, sent on this one: refused, and counted for this channel.
    const bad = await lanClient(hub, ph, a, {
      signChallenge: hub.newChallenge(),
      fetch: (r) => hub.handle(r, { challenge }),
    });
    expect(hub.channelState(challenge)).toBe('unproven');
    for (let i = 0; i < 3; i++) expect(await code(bad.pullPage(null))).toBe('licence_invalid');
    expect(await code(bad.pullPage(null))).toBe('rate_limited');
    expect(hub.channelState(challenge)).toBe('refused'); // the app closes it
    // A channel that made an authenticated request is proven (kept).
    const good = hub.newChallenge();
    expect(hub.channelState(good)).toBe('unproven');
    const proven = await lanClient(hub, ph, a, {
      signChallenge: good,
      fetch: (r) => hub.handle(r, { challenge: good }),
    });
    expect(await code(proven.pullPage(null))).toBe('ok');
    expect(hub.channelState(good)).toBe('proven');
    // Another channel is not affected.
    expect(await code((await lanClient(hub, ph, a)).pullPage(null))).toBe('ok');
  });

  it('does not depend on the devices’ clocks (offline clocks drift)', async () => {
    const { ph, hub, a } = await setup();
    const hoursOff = await lanClient(hub, ph, a, { clock: () => Date.now() - 5 * 3600_000 });
    expect(await code(hoursOff.pushOnce(await chain('phone-01', 1, 1)))).toBe('ok');
  });

  it('refuses a key the licence does not list, another vendor, and another pharmacy', async () => {
    const { ph, hub, a } = await setup();
    const stranger = (await testPharmacy(['phone-99'])).devices[0]!;
    const impostor = await lanClient(hub, ph, { ...a, secretKeyHex: stranger.secretKeyHex });
    expect(await code(impostor.pullPage(null))).toBe('licence_invalid');
    const other = await testPharmacy(['phone-01'], 'lic_OTHERPHARM01');
    expect(await code((await lanClient(hub, other, other.devices[0]!)).pullPage(null))).toBe(
      'licence_invalid',
    );
    const t = await lanClient(hub, ph, a, {
      licence: ph.licence({ licenceId: 'lic_OTHERPHARM01' }),
    });
    expect(await code(t.pullPage(null))).toBe('wrong_tenant');
  });

  it('refuses a licence without sync, and a push on a lapsed licence (pull still works)', async () => {
    const { ph, hub, a } = await setup();
    const noSync = await lanClient(hub, ph, a, { licence: ph.licence({ features: [] }) });
    expect(await code(noSync.pullPage(null))).toBe('not_entitled');
    const day = 24 * 3600_000;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const lapsed = await lanClient(hub, ph, a, {
      licence: ph.licence({ validUntil: iso(Date.now() - 365 * day) }),
    });
    expect(await code(lapsed.pullPage(null))).toBe('ok');
    expect(await code(lapsed.pushOnce(await chain('phone-01', 1, 1)))).toBe('licence_invalid');
  });

  it('keeps the newest revision outside its file, refuses older ones and a conflicting one', async () => {
    const marks = memoryMarks();
    const { ph, hub, pc, a, b } = await setup({ marks });
    const rev2 = ph.licence({ revision: 2, devices: [pc, a] });
    await (await lanClient(hub, ph, pc, { licence: rev2 })).pullPage(null);
    expect((await hub.newestLicence())?.json).toBe(JSON.stringify(rev2));
    expect(await code((await lanClient(hub, ph, b)).pullPage(null))).toBe('licence_invalid');
    // The hub's file is lost: the mark survives it.
    const fresh = testHub(ph, { marks, store: memoryHubStore() });
    expect(await code((await lanClient(fresh, ph, a)).pullPage(null))).toBe('licence_invalid');
    // Another licence signed with the same revision number.
    const twin = ph.licence({ revision: 2, devices: [pc, a], features: ['cloud-sync', 'pos'] });
    expect(await code((await lanClient(fresh, ph, a, { licence: twin })).pullPage(null))).toBe(
      'revision_conflict',
    );
  });

  it('gives a till on an older revision the newest licence with its refusal; it installs it and goes on (M-4)', async () => {
    const { ph, hub, pc, a } = await setup();
    const rev3 = ph.licence({ revision: 3 });
    await (await lanClient(hub, ph, pc, { licence: rev3 })).pullPage(null);
    // phone-01 missed the new revision while offline: refused, with the newest attached.
    let served: string | undefined;
    const old = await lanClient(hub, ph, a, {
      fetch: async (r, send) => {
        const res = await send(r);
        if (res.status === 401)
          served = ((await res.clone().json()) as { licence?: string }).licence;
        return res;
      },
    });
    expect(await code(old.pullPage(null))).toBe('licence_invalid');
    expect(served).toBe(JSON.stringify(rev3));
    // It verifies (vendor-signed) and installs it, then syncs on the LAN as before.
    const installed = JSON.parse(served ?? '{}') as Licence;
    const again = await lanClient(hub, ph, a, { licence: installed });
    expect((await again.pullPage(null)).ops).toEqual([]);
    // Every pull page carries it too.
    const { t, seen } = await watching(hub, ph, pc, rev3);
    await t.pullPage(null);
    expect(seen.pull?.licence).toBe(JSON.stringify(rev3));
  });

  it('refuses a device under another sync key', async () => {
    const { ph, hub, a } = await setup();
    const other = await testPharmacy(['x']);
    expect(
      await code((await lanClient(hub, ph, a, { syncKey: other.syncKey })).pullPage(null)),
    ).toBe('wrong_key');
  });
});

describe('LanHub: removed devices (M1, M5)', () => {
  it('a notice a till presents bounds the device: refused, held batches past it dropped, no till stuck', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 5);
    const tb = await lanClient(hub, ph, b);
    await tb.pushOnce(ops.slice(0, 2));
    await tb.pushOnce(ops.slice(2, 5));
    // The owner removed phone-02 at seq 2 (the cloud's head of it); a till brings the notice.
    const n = notice(ph, pc, b, 2, ops[1]!.hash);
    expect(await present(hub, ph, pc, [n])).toEqual({ accepted: 1 });
    expect(await code((await lanClient(hub, ph, b)).pullPage(null))).toBe('device_removed');
    // Another till pulls everything, learns the notice, and is not stopped by 3–5 (dropped).
    const { t, seen } = await watching(hub, ph, a);
    const page = await t.pullPage(null);
    expect(page.ops.map((o) => o.seq)).toEqual([1, 2]);
    expect(seen.pull?.removals).toHaveLength(1);
    expect(seen.pull?.removalState).toEqual({ [n.sig]: 'provisional' });
    expect((await hub.heads()).devices['phone-02']).toBe(2);
    // The same notice again is not taken twice.
    expect(await present(hub, ph, pc, [n])).toEqual({ accepted: 0 });
  });

  it('a hostile high-bound notice first does not shut out the real one: the lowest provisional bound holds (M-3)', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 5);
    const tb = await lanClient(hub, ph, b);
    for (const op of ops) await tb.pushOnce([op]);
    // A hostile writable till presents a harmless-looking notice with a huge bound first…
    const hostile = notice(ph, pc, b, 1_000_000, '');
    expect(await present(hub, ph, pc, [hostile])).toEqual({ accepted: 1 });
    expect((await hub.heads()).devices['phone-02']).toBe(5);
    // …then the real removal (the cloud's head of phone-02: seq 2) arrives: it is taken, and its
    // lower bound is the one enforced.
    const real = notice(ph, pc, b, 2, ops[1]!.hash);
    expect(await present(hub, ph, pc, [real])).toEqual({ accepted: 1 });
    expect((await hub.heads()).devices['phone-02']).toBe(2);
    // Every till's LAN sync carries on: a page holds only what the real bound allows, and the
    // enforced notice comes first for the key.
    const { t, seen } = await watching(hub, ph, a);
    expect((await t.pullPage(null)).ops.map((o) => o.seq)).toEqual([1, 2]);
    expect((seen.pull?.removals as RemovalNotice[] | undefined)?.[0]?.sig).toBe(real.sig);
    // The cloud confirms the real one and denies the hostile one: the real one stays enforced.
    await hub.confirmNotice(real, 'final');
    await hub.confirmNotice(hostile, 'denied');
    expect((await hub.heads()).devices['phone-02']).toBe(2);
    expect(await hub.provisionalNotices()).toEqual([]);
  });

  it('four lower hostile notices evict the real one; once they are denied, the real one presented again holds (M-3)', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 6);
    const tb = await lanClient(hub, ph, b);
    for (const op of ops) await tb.pushOnce([op]);
    const real = notice(ph, pc, b, 4, ops[3]!.hash);
    await present(hub, ph, pc, [real]);
    // A hostile till presents four lower bounds (each signed afresh): the hub keeps the four
    // lowest provisional ones per key, so the real one goes.
    const hostile = [1, 2, 3, 3].map((seq, i) =>
      signRemovalNotice(
        {
          v: 1,
          licenceId: ph.licence().licenceId,
          deviceId: b.deviceId,
          pubKey: b.publicKeyHex,
          lastSeq: seq,
          lastHash: ops[seq - 1]!.hash,
          reason: 'lost',
          by: pc.deviceId,
          at: `2026-12-05T10:0${String(i)}:00Z`,
        },
        pc.secretKeyHex,
      ),
    );
    await present(hub, ph, pc, hostile);
    expect((await hub.provisionalNotices()).map((n) => n.sig).sort()).toEqual(
      hostile.map((n) => n.sig).sort(),
    );
    expect((await hub.heads()).devices['phone-02']).toBe(1); // the strictest bound holds
    // The cloud denies all four: nothing bounds phone-02 until the real one comes back…
    for (const n of hostile) await hub.confirmNotice(n, 'denied');
    expect(await hub.provisionalNotices()).toEqual([]);
    // …which a till presents again on its next LAN pull (M9): taken, and enforced.
    expect(await present(hub, ph, pc, [real])).toEqual({ accepted: 1 });
    const { t, seen } = await watching(hub, ph, a);
    await t.pullPage(null);
    expect((seen.pull?.removals as RemovalNotice[] | undefined)?.[0]?.sig).toBe(real.sig);
    // The denied ones are never taken again.
    expect(await present(hub, ph, pc, hostile)).toEqual({ accepted: 0 });
  });

  it('a final notice takes precedence over provisional ones, even a lower one (M-3)', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 4);
    const tb = await lanClient(hub, ph, b);
    for (const op of ops) await tb.pushOnce([op]);
    const low = notice(ph, pc, b, 1, ops[0]!.hash); // a forged low bound (provisional)
    await present(hub, ph, pc, [low]);
    expect((await hub.heads()).devices['phone-02']).toBe(1);
    // The hub PC's cloud engine learns the real one (final, at seq 3).
    const real = notice(ph, pc, b, 3, ops[2]!.hash);
    expect(await hub.addFinalNotice(real)).toBe(true);
    const { t, seen } = await watching(hub, ph, a);
    await t.pullPage(null);
    expect((seen.pull?.removals as RemovalNotice[] | undefined)?.[0]?.sig).toBe(real.sig);
    expect(seen.pull?.removalState).toEqual({ [real.sig]: 'final', [low.sig]: 'provisional' });
  });

  it('a notice the cloud denies is dropped, never taken again, and the device is served again', async () => {
    const { ph, hub, pc, b } = await setup();
    const ops = await chain('phone-02', 1, 3);
    await (await lanClient(hub, ph, b)).pushOnce(ops);
    // A hostile till signs a low bound offline (it joined before phone-02).
    const forged = notice(ph, pc, b, 1, ops[0]!.hash);
    await present(hub, ph, pc, [forged]);
    expect(await hub.provisionalNotices()).toHaveLength(1);
    await hub.confirmNotice(forged, 'denied');
    expect(await hub.provisionalNotices()).toHaveLength(0);
    const tb = await lanClient(hub, ph, b);
    // Served again; it pushes what was dropped.
    expect(await tb.pushOnce(ops)).toEqual({ acceptedSeq: 3 });
    expect(await present(hub, ph, pc, [forged])).toEqual({ accepted: 0 });
  });

  it('a global notice the hub PC learned is final at once and bounds the device (S20)', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 3);
    const tb = await lanClient(hub, ph, b);
    await tb.pushOnce(ops.slice(0, 1));
    await tb.pushOnce(ops.slice(1));
    const n = notice(ph, pc, b, 1, ops[0]!.hash);
    expect(await hub.addFinalNotice(n)).toBe(true);
    expect(await hub.addFinalNotice(n)).toBe(false); // already final
    expect(await hub.provisionalNotices()).toHaveLength(0);
    expect((await hub.heads()).devices['phone-02']).toBe(1);
    const { t, seen } = await watching(hub, ph, a);
    await t.pullPage(null);
    expect(seen.pull?.removalState).toEqual({ [n.sig]: 'final' });
    expect(await hub.addFinalNotice({ junk: true })).toBe(false);
  });

  it('a removal bound in a newer licence is final, and drops what the hub holds past it', async () => {
    const { ph, hub, pc, a, b } = await setup();
    const ops = await chain('phone-02', 1, 4);
    const tb = await lanClient(hub, ph, b);
    await tb.pushOnce(ops.slice(0, 2));
    await tb.pushOnce(ops.slice(2));
    const base = ph.licence({ revision: 2, devices: [pc, a] });
    const { sig: _sig, ...body } = base;
    const { signLicence } = await import('@dawa/licensing');
    const rev2 = signLicence(
      {
        ...body,
        removed: [
          {
            deviceId: 'phone-02',
            pubKey: b.publicKeyHex,
            lastSeq: 2,
            lastHash: ops[1]!.hash,
            removedAt: '2026-12-05T10:00:00Z',
          },
        ],
      },
      ph.vendor.secretKeyHex,
    );
    // The PC shows the hub the new revision (its own pull then refuses phone-02's old batches as
    // from an unlisted device: this test is about the hub, not that till).
    await code((await lanClient(hub, ph, pc, { licence: rev2 })).pullPage(null));
    expect((await hub.heads()).devices['phone-02']).toBe(2);
  });

  it('ignores a rule-breaking notice, and caps notices', async () => {
    wallClockCrossingAMinuteEachRead();
    const { ph, hub, pc, a } = await setup({
      now: frozenClock(),
      limits: { noticesPerMinute: 2 },
    });
    // The younger phone "removes" the PC: not allowed.
    expect(await present(hub, ph, a, [notice(ph, a, pc, 0, '')])).toEqual({ accepted: 0 });
    await present(hub, ph, a, []);
    const third = await lanClient(hub, ph, a);
    const res = await (
      third as unknown as {
        once(m: string, p: string, b?: Uint8Array): Promise<Response>;
      }
    )
      .once('POST', '/v1/sync/notices', new TextEncoder().encode('{"notices":[]}'))
      .catch((e: unknown) => e);
    expect((res as SyncHttpError).code).toBe('rate_limited');
    const many = Array.from({ length: 17 }, () => ({}));
    const hub2 = testHub(ph);
    const t = await lanClient(hub2, ph, pc);
    const tooMany = await (
      t as unknown as {
        once(m: string, p: string, b?: Uint8Array): Promise<Response>;
      }
    )
      .once('POST', '/v1/sync/notices', new TextEncoder().encode(JSON.stringify({ notices: many })))
      .catch((e: unknown) => e);
    expect((tooMany as SyncHttpError).code).toBe('too_large');
  });
});

describe('LanHub: erasure (M2)', () => {
  it('an erasure starts a new epoch without the erased batch; the record survives; unmarked re-push refused', async () => {
    const marks = memoryMarks();
    const { ph, hub, a, b } = await setup({ marks });
    const ta = await lanClient(hub, ph, a);
    const tb = await lanClient(hub, ph, b);
    const aOps = await chain('phone-01', 1, 4);
    const bOps = await chain('phone-02', 1, 2);
    await ta.pushOnce(aOps.slice(0, 2)); // 1–2 (2 is the patient record, erased later)
    await tb.pushOnce(bOps); // the eraser's batch (its erase op)
    await ta.pushOnce(aOps.slice(2)); // 3–4
    const cursor = (await tb.pullPage(null)).cursor;
    // The erased batch's sealed bytes, as the file holds them.
    const store = hub['opts'].store as ReturnType<typeof memoryHubStore>;
    const erasedRow = [...store.data.values()].find(
      (v) => (v as { d?: string; f?: number }).d === 'phone-01' && (v as { f?: number }).f === 1,
    ) as { data: string };
    expect(erasedRow.data.length).toBeGreaterThan(0);
    await hub.learnErasure([['phone-01', 2, 2]]);
    // Gone from the file: no row anywhere holds those bytes.
    expect([...store.data.values()].some((v) => JSON.stringify(v).includes(erasedRow.data))).toBe(
      false,
    );
    // phone-01's chain stops before its first batch covering seq 2; phone-02's survives.
    expect((await hub.heads()).devices).toEqual({ 'phone-02': 2 });
    const relay = asOpRelay(await lanClient(hub, ph, b));
    const again = await relay.pull(cursor, 100);
    expect(again.reset).toBe(true);
    // An honest till that has not ingested the erasure sends the original: refused.
    expect(await code((await lanClient(hub, ph, a)).pushOnce(aOps))).toBe('erased_op');
    // One that has, marks it scrubbed: taken.
    const scrubbing = await lanClient(hub, ph, a, { init: { isScrubbed: (op) => op.seq === 2 } });
    expect(await scrubbing.pushOnce(aOps)).toEqual({ acceptedSeq: 4 });
    // A new file: the record is still there.
    const fresh = testHub(ph, { marks, store: memoryHubStore() });
    expect(await code((await lanClient(fresh, ph, a)).pushOnce(aOps))).toBe('erased_op');
  });

  it('an erasure purges even while the hub is stopped, and right after a full-hub rollover (M8)', async () => {
    let now = Date.UTC(2026, 11, 5, 9);
    const { ph, a, b } = await setup();
    const hub = testHub(ph, {
      now: () => now,
      limits: { maxStoredBytes: 5000, minDeviceShareBytes: 10_000 },
    });
    const fill = async (d: TestDevice) => {
      const t = await lanClient(hub, ph, d);
      for (const op of await chain(d.deviceId, 1, 30)) {
        if ((await code(t.pushOnce([op]))) !== 'ok') return;
      }
    };
    await fill(a); // full: a full-hub rollover
    const afterFull = (await hub.heads()).epoch;
    // Straight after it, an erasure still purges (a new epoch).
    await (await lanClient(hub, ph, b)).pushOnce(await chain('phone-02', 1, 1));
    await hub.learnErasure([['phone-02', 1, 1]]);
    expect((await hub.heads()).epoch).not.toBe(afterFull);
    expect((await hub.heads()).devices['phone-02']).toBeUndefined();
    now += 60_000;
    await fill(a); // full again within the hour: the hub stops
    expect(await hub.isStopped()).toBe(true);
    const stoppedEpoch = (await hub.heads()).epoch;
    await hub.learnErasure([['phone-01', 1, 1]]);
    expect((await hub.heads()).epoch).not.toBe(stoppedEpoch); // purged all the same
    expect(await hub.isStopped()).toBe(true); // and still stopped
  });

  it('two erasures within the hour each purge, and neither counts toward the full-hub guard (M8)', async () => {
    const now = Date.UTC(2026, 11, 5, 9);
    const { ph, hub, a, b } = await setup({ now: () => now });
    const ta = await lanClient(hub, ph, a);
    const tb = await lanClient(hub, ph, b);
    await ta.pushOnce(await chain('phone-01', 1, 3));
    await tb.pushOnce(await chain('phone-02', 1, 3));
    const e0 = (await hub.heads()).epoch;
    await hub.learnErasure([['phone-01', 2, 2]]);
    const e1 = (await hub.heads()).epoch;
    expect(e1).not.toBe(e0);
    expect((await hub.heads()).devices).toEqual({ 'phone-02': 3 });
    await hub.learnErasure([['phone-02', 1, 1]]); // a minute later: still purges
    expect((await hub.heads()).epoch).not.toBe(e1);
    expect((await hub.heads()).devices).toEqual({});
    expect(await hub.isStopped()).toBe(false);
  });
});

describe('LanHub: a purge cut short is finished (review M-3)', () => {
  /**
   * A hub file whose commits can fail from the `failAt`-th on (a stop closing the writes, or a
   * crash), and a hub on it; `restart` is a new hub on the same file and marks.
   */
  async function cutShort(phone02Batches: number) {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
    const [, a, b] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const backend = memoryKvBackend();
    const ctl = { commits: 0, failAt: null as number | null };
    const failing = {
      ...backend,
      commit: (puts: Array<[string, string]>, deletes: string[]) => {
        ctl.commits += 1;
        if (ctl.failAt !== null && ctl.commits >= ctl.failAt) {
          return Promise.reject(new Error('The local network was stopped'));
        }
        return backend.commit(puts, deletes);
      },
    };
    const marks = memoryMarks();
    const hubOn = () => testHub(ph, { store: bufferedHubStore(failing), marks });
    const hub = hubOn();
    const ta = await lanClient(hub, ph, a);
    await ta.pushOnce(await chain('phone-01', 1, 2)); // seq 2: the patient record, erased later
    const tb = await lanClient(hub, ph, b);
    const bOps = await chain('phone-02', 1, phone02Batches);
    for (const op of bOps) await tb.pushOnce([op]); // one batch each: several copy pages
    const erasedData = [...backend.data.entries()].find(
      ([k, v]) => k.startsWith('b:') && (JSON.parse(v) as { d: string }).d === 'phone-01',
    )?.[1];
    const ciphertext = (JSON.parse(erasedData as string) as { data: string }).data;
    return { ph, a, b, backend, ctl, hub, hubOn, ciphertext };
  }

  /** The file after a restart and an upkeep: the erased batch is gone and never served. */
  async function expectPurged(
    t: Awaited<ReturnType<typeof cutShort>>,
    phone02Batches: number,
  ): Promise<void> {
    t.ctl.failAt = null;
    const hub = t.hubOn(); // the next service's hub on the same file
    // A till's first pull (the hub's start) is never served the erased batch.
    const page = await (await lanClient(hub, t.ph, t.b)).pullPage(null, { includeOwnAfterSeq: 0 });
    expect(page.ops.filter((o) => o.deviceId === 'phone-01')).toEqual([]);
    // Up to a page (64 batches) of phone-02's, from the start of its chain.
    expect(page.ops.filter((o) => o.deviceId === 'phone-02').map((o) => o.seq)).toEqual(
      Array.from({ length: Math.min(64, phone02Batches) }, (_, i) => i + 1),
    );
    await hub.heal(); // the upkeep
    const { epoch, devices } = await hub.heads();
    expect(devices).toEqual(phone02Batches ? { 'phone-02': phone02Batches } : {});
    for (const [k, v] of t.backend.data) {
      // No old ciphertext anywhere, and nothing of any other epoch.
      expect(v.includes(t.ciphertext)).toBe(false);
      if (k.startsWith('b:') || k.startsWith('r:')) expect(k.split(':')[1]).toBe(epoch);
    }
  }

  for (const n of [130, 0]) {
    it(`a stop at every write of the purge, then a restart (${n ? 'several copy pages' : 'nothing to copy'})`, async () => {
      // How many writes a whole purge makes.
      const whole = await cutShort(n);
      const before = whole.ctl.commits;
      await whole.hub.learnErasure([['phone-01', 2, 2]]);
      const writes = whole.ctl.commits - before;
      expect(writes).toBeGreaterThanOrEqual(n ? 4 : 2); // copy pages, the switch, the deletes
      for (let k = 1; k <= writes; k++) {
        const t = await cutShort(n);
        t.ctl.failAt = t.ctl.commits + k;
        await expect(t.hub.learnErasure([['phone-01', 2, 2]])).rejects.toThrow(/stopped/);
        await expectPurged(t, n);
      }
    }, 120_000);
  }

  it('a pull never serves a batch covering a recorded erased op, whatever the file holds', async () => {
    const t = await cutShort(2);
    const tb = await lanClient(t.hub, t.ph, t.b);
    expect((await tb.pullPage(null)).ops.some((o) => o.deviceId === 'phone-01')).toBe(true);
    // The record is kept, and a hub on the file serves before any purge has run (its start's
    // purge skipped here, as if it had been cut short).
    await t.hub['opts'].marks.set('lan.erased', JSON.stringify({ 'phone-01': [[2, 2]] }));
    const next = t.hubOn();
    (next as unknown as { started: Promise<void> }).started = Promise.resolve();
    const page = await (await lanClient(next, t.ph, t.b)).pullPage(null, { includeOwnAfterSeq: 0 });
    expect(page.ops.filter((o) => o.deviceId === 'phone-01')).toEqual([]);
    expect(page.more).toBe(false);
  });

  it('the record kept but no write after it: the next erasure call (nothing new) purges', async () => {
    const t = await cutShort(3);
    t.ctl.failAt = t.ctl.commits + 1;
    await expect(t.hub.learnErasure([['phone-01', 2, 2]])).rejects.toThrow();
    t.ctl.failAt = null;
    // The same erasure learned again (its ops were not marked seen): purges now.
    await t.hub.learnErasure([['phone-01', 2, 2]]);
    expect((await t.hub.heads()).devices).toEqual({ 'phone-02': 3 });
    expect([...t.backend.data.values()].some((v) => v.includes(t.ciphertext))).toBe(false);
  });
});

describe('LanHub: every await of a lock holder against a concurrent rollover (review M-4)', () => {
  /**
   * A hub whose file and marks run `hook` (not awaited by the operation) after their `at`-th call,
   * and let it run before the caller resumes: what the caller read may be stale by then.
   */
  async function stepping() {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'phone-02']);
    const [pc, a, b] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const store = memoryHubStore();
    const marks = memoryMarks();
    const ctl = {
      n: 0,
      at: -1,
      hook: null as null | (() => Promise<unknown>),
      fired: [] as Promise<unknown>[],
    };
    const step = async () => {
      ctl.n += 1;
      if (ctl.n === ctl.at && ctl.hook) {
        const fired = ctl.hook().catch((e: unknown) => e);
        ctl.fired.push(fired);
        // Until it is done, or blocked (on a lock this caller holds: it then runs after).
        await Promise.race([fired, new Promise((r) => setTimeout(r, 150))]);
      }
    };
    // The call is done, and the hook runs before its caller resumes: what it read may be stale.
    const after = async <T>(v: T): Promise<T> => {
      await step();
      return v;
    };
    const wrapped: typeof store = {
      ...store,
      get: async (k) => after(await store.get(k)),
      put: async (k, v) => after(await store.put(k, v)),
      delete: async (k) => after(await store.delete(k)),
      list: async (q) => after(await store.list(q)),
      transaction: async (f) => after(await store.transaction(f)),
    };
    const steppedMarks = {
      get: async (k: string) => after(await marks.get(k)),
      set: async (k: string, v: string | null) => after(await marks.set(k, v)),
    };
    // A record to scan against (covering nothing held).
    await marks.set('lan.erased', JSON.stringify({ 'phone-01': [[5, 5]] }));
    // The cloud the hub passes its tills' pushes on to (ADR-027 §5).
    const cloud = new FakeSyncServer();
    const hub = testHub(ph, {
      store: wrapped,
      marks: steppedMarks,
      proxy: { cloudBaseUrl: 'https://cloud.test', fetch: (r) => cloud.fetch(r) },
    });
    const a1 = await chain('phone-01', 1, 2);
    const b1 = await chain('phone-02', 1, 6);
    const ta = await lanClient(hub, ph, a);
    for (const op of a1) await ta.pushOnce([op]);
    const tb = await lanClient(hub, ph, b);
    await tb.pushOnce([b1[0]!]);
    return { ph, pc, a, b, store, hub, ctl, a1, b1, wrapped, steppedMarks, cloud };
  }

  type S = Awaited<ReturnType<typeof stepping>>;

  /** The file agrees with its meta, holds no other epoch, and a pull serves every head. */
  async function consistent(t: S): Promise<void> {
    t.ctl.at = -1;
    await Promise.all(t.ctl.fired);
    await t.hub.heal();
    const m = (await t.store.get('m')) as {
      epoch: string;
      heads: Record<string, number>;
    };
    for (const k of t.store.data.keys()) {
      if (k.startsWith('b:') || k.startsWith('r:')) expect(k.split(':')[1]).toBe(m.epoch);
    }
    const pulled = await (await lanClient(t.hub, t.ph, t.pc)).pullPage(null);
    for (const [d, head] of Object.entries(m.heads)) {
      const seqs = pulled.ops.filter((o) => o.deviceId === d).map((o) => o.seq);
      expect(seqs, `${d} served as its head says`).toEqual(
        Array.from({ length: head }, (_, i) => i + 1),
      );
    }
  }

  /** Runs `op` once to count its steps, then again with `hook` at each step in turn. */
  async function everyStep(
    op: (t: S) => Promise<unknown>,
    hook: (t: S) => Promise<unknown>,
    check: (t: S) => Promise<void> = async () => undefined,
  ): Promise<number> {
    const probe = await stepping();
    const from = probe.ctl.n;
    await op(probe);
    const steps = probe.ctl.n - from;
    for (let k = 1; k <= steps; k++) {
      const t = await stepping();
      t.ctl.at = t.ctl.n + k;
      t.ctl.hook = () => hook(t);
      await op(t);
      await consistent(t);
      await check(t);
    }
    return steps;
  }

  /** The owner starts afresh, and a till pushes 3 batches into the new epoch (the probe). */
  const afreshAndPush = async (t: S) => {
    await t.hub.startAfresh();
    const tb = await lanClient(t.hub, t.ph, t.b);
    for (const op of t.b1.slice(0, 3)) await tb.pushOnce([op]);
  };

  it('heal, with the owner starting afresh and a push at each of its awaits: nothing lost', async () => {
    const steps = await everyStep(
      async (t) => {
        // Not known clean (as after an epoch change): heal reads, deletes and scans again.
        (t.hub as unknown as { healedFor: unknown }).healedFor = null;
        return t.hub.heal();
      },
      afreshAndPush,
      async (t) => {
        expect((await t.hub.heads()).devices['phone-02']).toBe(3);
      },
    );
    expect(steps).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it('learnErasure, with the owner starting afresh and a push at each of its awaits', async () => {
    await everyStep(
      (t) => t.hub.learnErasure([['phone-01', 2, 2]]),
      afreshAndPush,
      async (t) => {
        const devices = (await t.hub.heads()).devices;
        expect(devices['phone-01']).toBeUndefined();
        expect(devices['phone-02']).toBeGreaterThanOrEqual(1);
      },
    );
  }, 120_000);

  it('a push during each await of an erasure rollover is kept or refused, never lost', async () => {
    let accepted: Array<boolean | null> = [];
    await everyStep(
      (t) => t.hub.learnErasure([['phone-01', 2, 2]]),
      async (t) => {
        const tb = await lanClient(t.hub, t.ph, t.b);
        accepted.push(
          await tb.pushOnce([t.b1[1]!]).then(
            () => true,
            () => false,
          ),
        );
      },
      async (t) => {
        const ok = accepted.at(-1);
        const head = (await t.hub.heads()).devices['phone-02'];
        expect(head).toBe(ok ? 2 : 1);
      },
    );
    expect(accepted).toContain(true);
    accepted = [];
  }, 120_000);

  it('the rekey check of a hub started under a new key, with the owner starting afresh and a push at each of its awaits', async () => {
    const syncKey = newSyncKey();
    await everyStep(
      async (t) => {
        // The pharmacy's key changed: the app starts the hub again under it, on the same file.
        const kid = (await deriveSyncKeys(syncKey, t.ph.licence().licenceId)).kid;
        const rekeyed: TestPharmacy = { ...t.ph, syncKey, kid };
        const hub2 = testHub(rekeyed, { store: t.wrapped, marks: t.steppedMarks });
        Object.assign(t, { hub: hub2, ph: rekeyed });
        return hub2.heads();
      },
      afreshAndPush,
      async (t) => {
        // The 3 batches pushed under the new key were not thrown away by a late rekey rollover.
        expect((await t.hub.heads()).devices).toEqual({ 'phone-02': 3 });
      },
    );
  }, 120_000);

  it("a till's push through the hub's proxy during each await of an erasure rollover reaches the cloud (ADR-027 §5)", async () => {
    let sent: Array<boolean> = [];
    await everyStep(
      (t) => t.hub.learnErasure([['phone-01', 2, 2]]),
      async (t) => {
        // A channel that passed its challenge (a LAN request), then phone-02's own cloud push on it.
        const newChallenge = t.hub.newChallenge.bind(t.hub);
        let challenge = '';
        t.hub.newChallenge = () => (challenge = newChallenge());
        await (await lanClient(t.hub, t.ph, t.b)).heads();
        t.hub.newChallenge = newChallenge;
        const licence = t.ph.licence();
        const cloudSide = createCloudTransport({
          baseUrl: 'https://cloud.test',
          state: memoryStateStore(),
          fetch: lanProxyFetch('pc-hub01', { fetch: (r) => t.hub.handle(r, { challenge }) }),
          maxAttempts: 1,
          autoRetry: false,
        });
        await cloudSide.init({
          syncKey: t.ph.syncKey,
          licenceJson: JSON.stringify(licence),
          licence,
          deviceId: 'phone-02',
          signer: (purpose, bind) =>
            Promise.resolve(
              createDeviceProof({
                deviceId: 'phone-02',
                secretKeyHex: t.b.secretKeyHex,
                licenceId: licence.licenceId,
                purpose,
                nowMs: Date.now(),
                bind,
              }),
            ),
        });
        sent.push(
          await cloudSide.pushOnce(t.b1.slice(0, 2)).then(
            (r) => r.acceptedSeq === 2,
            () => false,
          ),
        );
      },
      async (t) => {
        expect(sent.at(-1)).toBe(true);
        expect(t.cloud.heads.get('phone-02')).toBe(2);
      },
    );
    sent = [];
  }, 120_000);

  it('a removal bound during each await of an erasure rollover holds in the new epoch', async () => {
    await everyStep(
      (t) => t.hub.learnErasure([['phone-01', 2, 2]]),
      (t) => t.hub.addFinalNotice(notice(t.ph, t.pc, t.b, 0, '')),
      async (t) => {
        expect((await t.hub.heads()).devices['phone-02']).toBeUndefined();
      },
    );
  }, 120_000);
});

describe('LanHub: resource bounds', () => {
  it('a device past its share is refused; the others are not', async () => {
    const { ph, a, b } = await setup();
    const hub = testHub(ph, { limits: { maxStoredBytes: 6000, minDeviceShareBytes: 3000 } });
    const ta = await lanClient(hub, ph, a);
    const ops = await chain('phone-01', 1, 20);
    let stopped = '';
    for (let i = 0; i < ops.length && !stopped; i++) {
      const r = await code(ta.pushOnce([ops[i]!]));
      if (r !== 'ok') stopped = r;
    }
    expect(stopped).toBe('quota_exceeded');
    expect(await code((await lanClient(hub, ph, b)).pushOnce(await chain('phone-02', 1, 1)))).toBe(
      'ok',
    );
  });

  it('a full hub starts a new epoch; a second within the hour stops it until the owner starts afresh', async () => {
    let now = Date.UTC(2026, 11, 5, 9);
    const { ph, a, b } = await setup();
    const hub = testHub(ph, {
      now: () => now,
      limits: { maxStoredBytes: 5000, minDeviceShareBytes: 10_000 },
    });
    const fill = async (d: TestDevice) => {
      const t = await lanClient(hub, ph, d);
      const ops = await chain(d.deviceId, 1, 12);
      for (const op of ops) {
        const r = await code(t.pushOnce([op]));
        if (r !== 'ok') return r;
      }
      return 'ok';
    };
    const epoch0 = (await hub.heads()).epoch;
    expect(await fill(a)).toBe('server'); // full: the hub rolled over
    expect((await hub.heads()).epoch).not.toBe(epoch0);
    expect((await hub.heads()).usedBytes).toBe(0);
    now += 10 * 60_000;
    expect(await fill(b)).toBe('server'); // full again within the hour…
    expect(await hub.isStopped()).toBe(true); // …so it stops
    expect(await code((await lanClient(hub, ph, b)).pushOnce(await chain('phone-02', 1, 1)))).toBe(
      'quota_exceeded',
    );
    await hub.startAfresh();
    expect(await hub.isStopped()).toBe(false);
    expect(await code((await lanClient(hub, ph, b)).pushOnce(await chain('phone-02', 1, 1)))).toBe(
      'ok',
    );
  });

  it('limits requests per device per minute', async () => {
    wallClockCrossingAMinuteEachRead();
    const { ph, a, b } = await setup();
    const hub = testHub(ph, { now: frozenClock(), limits: { perDeviceMinute: 3 } });
    const ta = await lanClient(hub, ph, a);
    for (let i = 0; i < 3; i++) expect(await code(ta.pullPage(null))).toBe('ok');
    expect(await code(ta.pullPage(null))).toBe('rate_limited');
    expect(await code((await lanClient(hub, ph, b)).pullPage(null))).toBe('ok');
  });

  it('one busy device does not use up the shared minute for the others', async () => {
    wallClockCrossingAMinuteEachRead();
    const { ph, a, b } = await setup();
    const hub = testHub(ph, {
      now: frozenClock(),
      limits: { perDeviceMinute: 3, perHubMinute: 5 },
    });
    const ta = await lanClient(hub, ph, a);
    for (let i = 0; i < 3; i++) expect(await code(ta.pullPage(null))).toBe('ok');
    for (let i = 0; i < 10; i++) expect(await code(ta.pullPage(null))).toBe('rate_limited');
    const tb = await lanClient(hub, ph, b);
    for (let i = 0; i < 2; i++) expect(await code(tb.pullPage(null))).toBe('ok');
    expect(await code(tb.pullPage(null))).toBe('rate_limited');
  });

  it('refuses a body over the batch limit before reading it', async () => {
    const { hub } = await setup();
    const res = await hub.handle(
      new Request(`https://lan-hub.dawatill.invalid${SYNC_PATHS.push}`, {
        method: 'POST',
        headers: { 'content-length': String(2 * 1024 * 1024) },
        body: new Uint8Array(10),
      }),
      { challenge: hub.newChallenge() },
    );
    expect(res.status).toBe(413);
  });
});

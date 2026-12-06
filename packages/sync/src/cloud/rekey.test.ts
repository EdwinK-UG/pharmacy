/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures index arrays they just built */
import {
  createDeviceProof,
  deviceKeyAgreement,
  generateDeviceKeyPair,
  signRemovalNotice,
  type LicenceDevice,
  type RemovalNotice,
} from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { deriveSyncKeys, newSyncKey } from './crypto.js';
import { fromB64u, toB64u } from './protocol.js';
import {
  REKEY_MAX_AGE_MS,
  buildRekey,
  openRekey,
  rekeyRecipients,
  verifyRekey,
  verifyRekeyChain,
  type RekeyMessage,
} from './rekey.js';

/**
 * The key handoff (ADR-026, part c): what a remaining till accepts, and what it refuses whoever
 * sent it. Made-up pharmacy and devices.
 */
const LIC = 'lic_REKEYTEST001';
const NOW = Date.UTC(2026, 11, 5, 10);
const keys = {
  pc: generateDeviceKeyPair(),
  tab: generateDeviceKeyPair(),
  phone: generateDeviceKeyPair(),
  late: generateDeviceKeyPair(),
};
type Name = keyof typeof keys;
const dev = (name: Name, activatedAt: string): LicenceDevice => ({
  deviceId: name,
  pubKey: keys[name].publicKeyHex,
  fingerprintHash: 'a'.repeat(64),
  activatedAt,
});
const devices = [
  dev('pc', '2026-12-01T08:00:00Z'),
  dev('tab', '2026-12-02T08:00:00Z'),
  dev('phone', '2026-12-03T08:00:00Z'),
];
const licence = { licenceId: LIC, devices };

const signerOf =
  (name: Name, nowMs = NOW) =>
  (purpose: string, bind: string) =>
    Promise.resolve(
      createDeviceProof({
        deviceId: name,
        secretKeyHex: keys[name].secretKeyHex,
        licenceId: LIC,
        purpose,
        nowMs,
        bind,
      }),
    );
const agree = (name: Name) => (eph: Uint8Array) =>
  Promise.resolve(deviceKeyAgreement(keys[name].secretKeyHex, eph));

/** The PC's notice removing the phone (lost). */
const phoneGone: RemovalNotice = signRemovalNotice(
  {
    v: 1,
    licenceId: LIC,
    deviceId: 'phone',
    pubKey: keys.phone.publicKeyHex,
    lastSeq: 4,
    lastHash: 'b'.repeat(64),
    reason: 'lost',
    by: 'pc',
    at: '2026-12-05T09:00:00.000Z',
  },
  keys.pc.secretKeyHex,
);

const OLD_KEY = newSyncKey();
let oldKid = '';

async function handoff(
  over: Partial<Parameters<typeof buildRekey>[0]> = {},
): Promise<{ msg: RekeyMessage; newKey: Uint8Array }> {
  oldKid ||= (await deriveSyncKeys(OLD_KEY, LIC)).kid;
  const newKey = over.newKey ?? newSyncKey();
  const msg = await buildRekey({
    licenceId: LIC,
    devices,
    by: 'pc',
    oldKid,
    newKey,
    nowMs: NOW,
    notices: [phoneGone],
    removed: () => false,
    signer: signerOf('pc'),
    ...over,
  });
  return { msg, newKey };
}

const check = (msg: unknown, over: Partial<Parameters<typeof verifyRekey>[1]> = {}) =>
  verifyRekey(msg, {
    licence,
    deviceId: 'tab',
    currentKid: oldKid,
    retiredKids: new Set(),
    nowMs: NOW + 60_000,
    removed: () => false,
    ...over,
  });

const chainCheck = (list: unknown[], over: Partial<Parameters<typeof verifyRekeyChain>[1]> = {}) =>
  verifyRekeyChain(list, {
    licence,
    deviceId: 'tab',
    currentKid: oldKid,
    retiredKids: new Set(),
    nowMs: NOW + 60_000,
    removed: () => false,
    ...over,
  });

/** Re-signs a changed body with a device key (a till that signs what it likes). */
async function resign(msg: RekeyMessage, name: Name, change: Partial<RekeyMessage>) {
  const { sig: _s, ...body } = { ...msg, ...change };
  void _s;
  const { sha256Hex } = await import('./protocol.js');
  const { canonicalJson } = await import('@dawa/licensing');
  const bind = await sha256Hex(`dawa-sync-rekey-v1\n${canonicalJson(body)}`);
  return { ...body, sig: await signerOf(name)('dawa-sync-rekey-v1', bind) } as RekeyMessage;
}

describe('key handoff: the honest path', () => {
  it('gives the new key to every remaining till, and never to the removed one', async () => {
    const { msg, newKey } = await handoff();
    expect(msg.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    expect(msg.notices).toEqual([phoneGone]);
    const v = await check(msg);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const opened = await openRekey(v.message, devices[1]!, agree('tab'));
    expect(toB64u(opened)).toBe(toB64u(newKey));
    // The PC (the sender) can open its own entry too.
    expect(toB64u(await openRekey(msg, devices[0]!, agree('pc')))).toBe(toB64u(newKey));
    // The removed phone is no recipient: it is refused, and cannot open any entry with its key.
    expect(await check(msg, { deviceId: 'phone' })).toEqual({ ok: false, reason: 'not_recipient' });
    await expect(openRekey(msg, devices[2]!, agree('phone'))).rejects.toThrow(/not among/);
    for (const r of msg.to) {
      await expect(
        openRekey(msg, { deviceId: r.d, pubKey: r.k }, agree('phone')),
      ).rejects.toThrow();
    }
  });

  it('leaves out a device the vendor added after the message (paired by QR)', async () => {
    const withLate = [...devices, dev('late', '2026-12-06T08:00:00Z')];
    const { msg } = await handoff({ devices: withLate });
    expect(msg.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    expect((await check(msg, { licence: { licenceId: LIC, devices: withLate } })).ok).toBe(true);
    expect(
      await check(msg, { licence: { licenceId: LIC, devices: withLate }, deviceId: 'late' }),
    ).toEqual({ ok: false, reason: 'not_recipient' });
    expect(rekeyRecipients(withLate, () => false, NOW).map((d) => d.deviceId)).toEqual([
      'pc',
      'tab',
      'phone',
    ]);
  });
});

describe('key handoff: a lying relay', () => {
  it('cannot change a single field of the message', async () => {
    const { msg } = await handoff();
    const other = await handoff();
    const tampered: [string, unknown][] = [
      ['to dropped', { ...msg, to: msg.to.slice(0, 1) }],
      ['to swapped', { ...msg, to: [msg.to[1], msg.to[0]] }],
      ['wrapped key from another message', { ...msg, to: [msg.to[0], other.msg.to[1]] }],
      ['newKid', { ...msg, newKid: other.msg.newKid }],
      ['eph', { ...msg, eph: other.msg.eph }],
      ['at', { ...msg, at: new Date(NOW - 1000).toISOString() }],
      ['notices dropped', { ...msg, notices: [] }],
      ['by', { ...msg, by: 'tab' }],
    ];
    for (const [what, m] of tampered) {
      const v = await check(m);
      expect(v.ok, what).toBe(false);
    }
  });

  it('cannot make a message up: no listed key signed it', async () => {
    const { msg } = await handoff();
    const stranger = generateDeviceKeyPair();
    const forged = await resign(msg, 'pc', {});
    expect((await check(forged)).ok).toBe(true);
    // One character in the middle of the signature (the last one may only hold padding bits).
    const at = forged.sig.length - 20;
    const bySomeone = {
      ...forged,
      sig:
        forged.sig.slice(0, at) + (forged.sig[at] === 'A' ? 'B' : 'A') + forged.sig.slice(at + 1),
    };
    expect(await check(bySomeone)).toEqual({ ok: false, reason: 'bad_signature' });
    const fromStranger = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid,
      newKey: newSyncKey(),
      nowMs: NOW,
      notices: [phoneGone],
      removed: () => false,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: 'pc',
            secretKeyHex: stranger.secretKeyHex,
            licenceId: LIC,
            purpose,
            nowMs: NOW,
            bind,
          }),
        ),
    });
    expect(await check(fromStranger)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await check({ ...msg, by: 'nobody' })).toEqual({
      ok: false,
      reason: 'signer_not_listed',
    });
    expect(await check({ ...msg, licenceId: 'lic_OTHERONE0001' })).toEqual({
      ok: false,
      reason: 'wrong_licence',
    });
    expect(await check({ ...msg, extra: 1 })).toEqual({ ok: false, reason: 'malformed' });
    expect(await check(null)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('replays nothing: an old message, or one back to a key id this till left, is refused', async () => {
    const { msg } = await handoff();
    // The till already moved on from oldKid: this message is for an earlier key.
    expect(await check(msg, { currentKid: msg.newKid })).toEqual({ ok: false, reason: 'replay' });
    expect(await check(msg, { retiredKids: new Set([msg.newKid]) })).toEqual({
      ok: false,
      reason: 'rollback',
    });
    expect(await check(msg, { nowMs: NOW + REKEY_MAX_AGE_MS + 1 })).toEqual({
      ok: false,
      reason: 'too_old',
    });
    expect(await check(msg, { nowMs: NOW - 25 * 60 * 60_000 })).toEqual({
      ok: false,
      reason: 'from_future',
    });
  });

  it('an entry that does not open, or a key that is not the announced one, switches nothing', async () => {
    const { msg } = await handoff();
    const flipped = {
      ...msg.to[1]!,
      w: toB64u(fromB64u(msg.to[1]!.w).map((b, i) => (i === 0 ? b ^ 1 : b))),
    };
    await expect(
      openRekey({ ...msg, to: [msg.to[0]!, flipped] }, devices[1]!, agree('tab')),
    ).rejects.toThrow();
    // A sender that wraps another key than the one it announces: the key id check refuses it.
    const lie = await handoff();
    const announced = await handoff();
    const mixed = await resign(lie.msg, 'pc', { newKid: announced.msg.newKid });
    const v = await check(mixed);
    expect(v.ok).toBe(true);
    if (v.ok) await expect(openRekey(v.message, devices[1]!, agree('tab'))).rejects.toThrow();
  });
});

describe('key handoff: a key that is not the announced one', () => {
  it('is refused even when its entry opens (the key id is checked)', async () => {
    // A sender that wraps one key and announces another, consistently: the entry opens.
    const { msg } = await handoff();
    const wrapped = newSyncKey();
    const { x25519WithDevice, ephemeralX25519 } = await import('@dawa/licensing');
    const eph = ephemeralX25519();
    const ephB64 = toB64u(eph.publicKey);
    const info = new TextEncoder().encode(
      `dawa-rekey-wrap-v1|${LIC}|${msg.oldKid}|${msg.newKid}|tab|${keys.tab.publicKeyHex}|${ephB64}`,
    );
    const ikm = await crypto.subtle.importKey(
      'raw',
      x25519WithDevice(eph.secretKey, keys.tab.publicKeyHex) as Uint8Array<ArrayBuffer>,
      'HKDF',
      false,
      ['deriveKey'],
    );
    const kek = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('dawa-rekey-v1'), info },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const w = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: info },
        kek,
        wrapped as Uint8Array<ArrayBuffer>,
      ),
    );
    const lying = await resign(msg, 'pc', {
      eph: ephB64,
      to: msg.to.map((r) => (r.d === 'tab' ? { ...r, iv: toB64u(iv), w: toB64u(w) } : r)),
    });
    const v = await check(lying);
    expect(v.ok).toBe(true);
    if (v.ok) {
      await expect(openRekey(v.message, devices[1]!, agree('tab'))).rejects.toThrow(
        /not the announced one/,
      );
    }
  });
});

describe('key handoff: a removed or hostile device', () => {
  it('a removed device cannot rekey: refused when the till knows it, or the message says it', async () => {
    const { msg } = await buildByPhone();
    const knows = { removed: (d: string) => d === 'phone' };
    // As the newest (the relay's check), and as the key a till would end on.
    expect(await check(msg, { ...knows, tip: true })).toEqual({
      ok: false,
      reason: 'signer_removed',
    });
    expect(await chainCheck([msg], knows)).toEqual({ ok: false, reason: 'signer_removed' });
  });

  async function buildByPhone() {
    return handoff({ by: 'phone', signer: signerOf('phone'), notices: [] });
  }

  it('a message that gives the key to a removed device is refused', async () => {
    // The sender ignores the notice it carries: the phone is still a recipient.
    const { msg } = await handoff({ removed: () => false });
    const leaky = await handoff({ notices: [], removed: () => false });
    expect(leaky.msg.to.map((r) => r.d)).toEqual(['pc', 'tab', 'phone']);
    const withNotice = await resign(leaky.msg, 'pc', { notices: [phoneGone] });
    expect(await check(withNotice)).toEqual({ ok: false, reason: 'coverage' });
    // The till holds the notice itself: as the newest handoff (the relay's check), refused; as
    // the tip of a chain, never followed (the till waits for a later handoff).
    const holds = { removed: (d: string) => d === 'phone' };
    expect(await check(leaky.msg, { ...holds, tip: true })).toEqual({
      ok: false,
      reason: 'coverage',
    });
    expect(await chainCheck([leaky.msg], holds)).toMatchObject({
      ok: false,
      reason: 'chain_incomplete',
    });
    expect((await check(msg)).ok).toBe(true);
  });

  it('a listed device cannot lock another out: leaving out a device not removed is refused', async () => {
    const { msg } = await handoff({ by: 'tab', signer: signerOf('tab'), notices: [] });
    const without = await resign(msg, 'tab', { to: msg.to.filter((r) => r.d !== 'pc') });
    expect(await check(without, { deviceId: 'tab' })).toEqual({ ok: false, reason: 'coverage' });
    const dup = await resign(msg, 'tab', { to: [...msg.to, msg.to[0]!] });
    expect(await check(dup)).toEqual({ ok: false, reason: 'coverage' });
    const otherKey = await resign(msg, 'tab', {
      to: msg.to.map((r) => (r.d === 'pc' ? { ...r, k: keys.late.publicKeyHex } : r)),
    });
    expect(await check(otherKey)).toEqual({ ok: false, reason: 'coverage' });
  });

  it('a notice that does not verify (made up to leave a device out) refuses the message', async () => {
    const { msg } = await handoff({ by: 'tab', signer: signerOf('tab'), notices: [] });
    const fake = { ...phoneGone, deviceId: 'pc', pubKey: keys.pc.publicKeyHex };
    const bad = await resign(msg, 'tab', {
      notices: [fake],
      to: msg.to.filter((r) => r.d !== 'pc'),
    });
    expect(await check(bad)).toEqual({ ok: false, reason: 'bad_notice' });
    // The rule holds too: the newer phone may not remove the older PC, even with its own key.
    const { sig: _sig, ...noticeBody } = phoneGone;
    void _sig;
    const ruleBreaking = signRemovalNotice(
      { ...noticeBody, deviceId: 'pc', pubKey: keys.pc.publicKeyHex, by: 'phone' },
      keys.phone.secretKeyHex,
    );
    const bad2 = await resign(msg, 'tab', {
      notices: [ruleBreaking],
      to: msg.to.filter((r) => r.d !== 'pc'),
    });
    expect(await check(bad2)).toEqual({ ok: false, reason: 'bad_notice' });
  });

  it('refuses a low-order ephemeral key', async () => {
    const { msg } = await handoff();
    const zero = await resign(msg, 'pc', { eph: toB64u(new Uint8Array(32)) });
    const v = await check(zero);
    expect(v.ok).toBe(true);
    if (v.ok) await expect(openRekey(v.message, devices[1]!, agree('tab'))).rejects.toThrow();
  });
});

describe('key handoff: the chain as a whole, no clocks (#128 reviews M1, M3)', () => {
  const tabGone = () => {
    const { sig: _s, ...body } = phoneGone;
    void _s;
    return signRemovalNotice(
      {
        ...body,
        deviceId: 'tab',
        pubKey: keys.tab.publicKeyHex,
        at: new Date(NOW + 120_000).toISOString(),
      },
      keys.pc.secretKeyHex,
    );
  };
  /** M1 (the phone removed, the tablet a recipient), then M2 two minutes later (the tablet too). */
  async function twoRemovals() {
    const first = await handoff();
    const second = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: first.msg.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 120_000,
      notices: [phoneGone, tabGone()],
      removed: () => false,
      signer: signerOf('pc', NOW + 120_000),
    });
    return { m1: first.msg, m2: second };
  }
  const knowsTab = { deviceId: 'pc', removed: (d: string) => d === 'tab' };

  it('two removals minutes apart: a till that learned of the second follows both (no lockout)', async () => {
    const { m1, m2 } = await twoRemovals();
    expect(m1.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    expect(m2.to.map((r) => r.d)).toEqual(['pc']);
    // Message by message the earlier one passes (the tablet held that key rightly)...
    expect((await check(m1, knowsTab)).ok).toBe(true);
    // ...and the chain as a whole ends on a key the tablet never had.
    const v = await chainCheck([m1, m2], knowsTab);
    expect(v.ok && v.messages.map((m) => m.newKid)).toEqual([m1.newKid, m2.newKid]);
  });

  it('a chain cut short at a key the removed device holds is not followed, and locks nobody out', async () => {
    const { m1 } = await twoRemovals();
    expect(await chainCheck([m1], knowsTab)).toEqual({
      ok: false,
      reason: 'chain_incomplete',
      tipKid: m1.newKid,
    });
  });

  it('a handoff to a device known removed, however it is dated, is never the tip followed', async () => {
    // A relay hid the tablet's removal from the sender and dated its handoff two hours back.
    for (const back of [0, 2 * 3_600_000]) {
      const { msg } = await handoff({ nowMs: NOW - back, notices: [] });
      expect(msg.to.map((r) => r.d)).toContain('tab');
      expect(await chainCheck([msg], knowsTab)).toMatchObject({ reason: 'chain_incomplete' });
    }
  });

  it('a later handoff that leaves the device out clears it, notice carried or not (#128 M4)', async () => {
    const { m1 } = await twoRemovals();
    const bare = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: m1.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 120_000,
      notices: [phoneGone],
      removed: (d) => d === 'tab',
      signer: signerOf('pc', NOW + 120_000),
    });
    expect(bare.to.map((r) => r.d)).toEqual(['pc']);
    // The final key is one the tablet never had: how this till knows of the removal is moot.
    const v = await chainCheck([m1, bare], knowsTab);
    expect(v.ok ? v.messages.length : v).toBe(2);
  });

  it('a till that installed the revision dropping both removed devices first still follows (#128 M4)', async () => {
    const { m1, m2 } = await twoRemovals();
    // Offline through both removals; the vendor's next revision drops the tablet (and the
    // phone). Both carried notices are settled now, and the tablet is a bound here, or not.
    const dropTab = { licenceId: LIC, devices: devices.filter((d) => d.deviceId !== 'tab') };
    const dropBoth = {
      licenceId: LIC,
      devices: devices.filter((d) => d.deviceId !== 'tab' && d.deviceId !== 'phone'),
    };
    for (const licence of [dropTab, dropBoth]) {
      for (const removed of [(d: string) => d === 'tab', () => false]) {
        const v = await chainCheck([m1, m2], { licence, deviceId: 'pc', removed });
        expect(v.ok && v.messages.map((m) => m.newKid)).toEqual([m1.newKid, m2.newKid]);
      }
    }
  });

  it('a final handoff still listing a removed device is not followed, whatever the revision (#128 M4)', async () => {
    const { m1, m2 } = await twoRemovals();
    const tabEntry = m1.to.find((r) => r.d === 'tab')!;
    // The second handoff carries the tablet's removal yet gives the tablet the key.
    const leaky = await resign(m2, 'pc', { to: [...m2.to, tabEntry] });
    const dropTab = { licenceId: LIC, devices: devices.filter((d) => d.deviceId !== 'tab') };
    // On the revision that lists the tablet, the message contradicts its own notice.
    expect(await chainCheck([m1, leaky], knowsTab)).toEqual({ ok: false, reason: 'coverage' });
    for (const ctx of [
      { licence: dropTab, deviceId: 'pc', removed: (d: string) => d === 'tab' },
      // Settled by the revision and no bound here: the chain's own (settled) notice still counts.
      { licence: dropTab, deviceId: 'pc', removed: () => false },
    ]) {
      expect(await chainCheck([m1, leaky], ctx)).toMatchObject({
        ok: false,
        reason: 'chain_incomplete',
        tipKid: m2.newKid,
      });
    }
  });

  it('a till on the vendor revision that dropped the removed device still follows', async () => {
    // The revision dropped the phone: its carried notice says nothing now (target_not_listed).
    const { msg } = await handoff();
    const afterRevision = {
      licenceId: LIC,
      devices: devices.filter((d) => d.deviceId !== 'phone'),
    };
    expect((await check(msg, { licence: afterRevision })).ok).toBe(true);
    // A recipient the vendor dropped later is tolerated; one this till holds a removal for is
    // not the key it ends on.
    const dropTab = { licenceId: LIC, devices: devices.filter((d) => d.deviceId !== 'tab') };
    expect((await chainCheck([msg], { licence: dropTab, deviceId: 'pc' })).ok).toBe(true);
    expect(
      await chainCheck([msg], { licence: dropTab, deviceId: 'pc', removed: (d) => d === 'tab' }),
    ).toMatchObject({ ok: false, reason: 'chain_incomplete' });
    // A forged notice is still refused, whatever the licence.
    const forged = await resign(msg, 'pc', { notices: [{ ...phoneGone, lastSeq: 9 }] });
    expect(await check(forged)).toEqual({ ok: false, reason: 'bad_notice' });
  });

  it('a handoff that leaves out a device this till knows was removed is fine, notice or not', async () => {
    const { m1 } = await twoRemovals();
    const bare = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: m1.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 120_000,
      notices: [phoneGone],
      removed: (d) => d === 'tab',
      signer: signerOf('pc', NOW + 120_000),
    });
    expect((await check(bare, { ...knowsTab, currentKid: m1.newKid })).ok).toBe(true);
  });

  it('a listed device activated after the handoff is no recipient of it', async () => {
    const withLate = [...devices, dev('late', '2026-12-06T08:00:00Z')];
    const lic = { licenceId: LIC, devices: withLate };
    const { msg } = await handoff({ devices: withLate });
    // Give the late device an entry anyway (a copy of another's): refused.
    const padded = await resign(msg, 'pc', {
      to: [...msg.to, { ...msg.to[0]!, d: 'late', k: keys.late.publicKeyHex }],
    });
    expect(await check(padded, { licence: lic })).toEqual({ ok: false, reason: 'coverage' });
  });

  it('a removal carried by an earlier handoff of the chain counts: a later one may not undo it', async () => {
    const { m1, m2 } = await twoRemovals();
    // A stale sender's next handoff gives the tablet (removed in m2) the key again.
    const m3 = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: m2.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 240_000,
      notices: [],
      removed: () => false,
      signer: signerOf('pc', NOW + 240_000),
    });
    expect(m3.to.map((r) => r.d)).toContain('tab');
    // This till holds no notice itself: the chain's own carries it.
    expect(await chainCheck([m1, m2, m3], { deviceId: 'pc' })).toMatchObject({
      ok: false,
      reason: 'chain_incomplete',
    });
  });

  it('a device that changed the key and was removed later: its earlier link is followed (#128 N18)', async () => {
    // The tablet changes the key (removing the phone); later the PC removes the tablet.
    const m1 = (await handoff({ by: 'tab', signer: signerOf('tab') })).msg;
    const m2 = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: m1.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 120_000,
      notices: [phoneGone, tabGone()],
      removed: () => false,
      signer: signerOf('pc', NOW + 120_000),
    });
    // The PC's till, back from a weekend off, already holds the tablet's notice (or not).
    for (const removed of [(d: string) => d === 'tab', () => false]) {
      const v = await chainCheck([m1, m2], { deviceId: 'pc', removed });
      expect(v.ok && v.messages.map((m) => m.newKid)).toEqual([m1.newKid, m2.newKid]);
    }
  });

  it('a link signed after an earlier link carried its signer’s removal is refused (#128 N18)', async () => {
    // M1 removes the tablet; the tablet signs M2 from that key anyway; M3 by the PC leaves it out.
    const m1 = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: (await handoff()).msg.oldKid,
      newKey: newSyncKey(),
      nowMs: NOW + 120_000,
      notices: [phoneGone, tabGone()],
      removed: () => false,
      signer: signerOf('pc', NOW + 120_000),
    });
    const m2 = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'tab',
      oldKid: m1.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 180_000,
      notices: [phoneGone],
      removed: () => false,
      signer: signerOf('tab', NOW + 180_000),
    });
    const m3 = await buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid: m2.newKid,
      newKey: newSyncKey(),
      nowMs: NOW + 240_000,
      notices: [phoneGone, tabGone()],
      removed: () => false,
      signer: signerOf('pc', NOW + 240_000),
    });
    expect(m3.to.map((r) => r.d)).toEqual(['pc']);
    // Every link passes on its own, and the final key leaves the tablet out: the chain's order
    // is what shows the tablet signed after its removal.
    expect(await chainCheck([m1, m2, m3], { deviceId: 'pc' })).toEqual({
      ok: false,
      reason: 'signer_removed',
    });
  });

  it('replays in the chain are skipped; nothing at all is no_message', async () => {
    const { m1, m2 } = await twoRemovals();
    expect((await chainCheck([m1, m1, m2], knowsTab)).ok).toBe(true);
    expect(await chainCheck([], knowsTab)).toEqual({ ok: false, reason: 'no_message' });
  });

  it('a handoff that carries a notice removing its own signer is refused', async () => {
    // The phone signs a handoff carrying the PC's notice that removed it.
    const { msg } = await handoff({ by: 'phone', signer: signerOf('phone') });
    expect(await check(msg)).toEqual({ ok: false, reason: 'signer_removed' });
  });

  it('a key made by a signer removed at any time is never the one followed to', async () => {
    const { msg } = await handoff();
    expect(await chainCheck([msg], { removed: (d) => d === 'pc' })).toEqual({
      ok: false,
      reason: 'signer_removed',
    });
  });

  it('the sender carries only notices for keys its licence lists', async () => {
    const other = generateDeviceKeyPair();
    const { sig: _sig, ...body } = phoneGone;
    void _sig;
    const elsewhere = signRemovalNotice(
      { ...body, deviceId: 'gone', pubKey: other.publicKeyHex },
      keys.pc.secretKeyHex,
    );
    const { msg } = await handoff({ notices: [phoneGone, elsewhere] });
    expect(msg.notices).toEqual([phoneGone]);
  });
});

describe('notices signed by a device known to be removed (removal-notice hardening)', () => {
  const body = {
    v: 1 as const,
    licenceId: LIC,
    lastSeq: 0,
    lastHash: '',
    reason: 'lost' as const,
    at: new Date(NOW - 60_000).toISOString(),
  };
  /** The tablet (older than the phone) removes the phone; the PC removes the tablet. */
  const phoneByTab = signRemovalNotice(
    { ...body, deviceId: 'phone', pubKey: keys.phone.publicKeyHex, by: 'tab' },
    keys.tab.secretKeyHex,
  );
  const tabGone = signRemovalNotice(
    { ...body, deviceId: 'tab', pubKey: keys.tab.publicKeyHex, by: 'pc' },
    keys.pc.secretKeyHex,
  );
  const next = (oldKid: string, notices: RemovalNotice[], removed: (d: string) => boolean) =>
    buildRekey({
      licenceId: LIC,
      devices,
      by: 'pc',
      oldKid,
      newKey: newSyncKey(),
      nowMs: NOW,
      notices,
      removed,
      signer: signerOf('pc'),
    });

  it('an earlier link’s notice counts when a later link carries its signer’s removal (chain order)', async () => {
    const m1 = (await handoff({ notices: [phoneByTab] })).msg;
    expect(m1.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    // The next link removes the tablet and (on its own word) still hands the phone the key.
    const m2 = await next(m1.newKid, [tabGone], () => false);
    expect(m2.to.map((r) => r.d)).toEqual(['pc', 'phone']);
    // This till already knew the tablet was removed: the chain shows the tablet's removal of the
    // phone came first, so it counts, and the final key must not reach the phone.
    const knowsTab = { deviceId: 'pc', removed: (d: string) => d === 'tab' };
    expect(await chainCheck([m1, m2], knowsTab)).toMatchObject({
      ok: false,
      reason: 'chain_incomplete',
    });
    // No later link carries the tablet's removal: nothing shows the order, so it is ignored.
    const m2b = await next(m1.newKid, [], (d) => d === 'tab');
    expect(m2b.to.map((r) => r.d)).toEqual(['pc', 'phone']);
    expect((await chainCheck([m1, m2b], knowsTab)).ok).toBe(true);
  });

  it('the chain order counts only a link made by another device that is not removed (#135 M1)', async () => {
    // The tablet makes the earlier link itself, carrying its own removal of the phone; a later
    // link removes the tablet. The order says nothing of when the tablet signed: ignored.
    const byTab = (await handoff({ by: 'tab', signer: signerOf('tab'), notices: [phoneByTab] }))
      .msg;
    expect(byTab.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    const m2 = await next(byTab.newKid, [tabGone], () => false);
    expect(m2.to.map((r) => r.d)).toEqual(['pc', 'phone']);
    const knowsTab = { deviceId: 'pc', removed: (d: string) => d === 'tab' };
    const v = await chainCheck([byTab, m2], knowsTab);
    expect(v.ok && v.messages.length).toBe(2);
  });

  it('a final link may not leave out a device whose notice this till ignores (#135 S2)', async () => {
    // The PC's link carries the tablet's removal of the phone and leaves the phone out; this till
    // knows the tablet was removed and nothing orders the notice: the phone is still owed the key.
    const m = (await handoff({ notices: [phoneByTab] })).msg;
    expect(m.to.map((r) => r.d)).toEqual(['pc', 'tab']);
    const knowsTab = { deviceId: 'pc', removed: (d: string) => d === 'tab' };
    expect(await chainCheck([m], knowsTab)).toEqual({ ok: false, reason: 'coverage' });
    // As an earlier link it is tolerated (a later one hands the phone the key, or not).
    const m2 = await next(m.newKid, [], (d) => d === 'tab');
    expect((await chainCheck([m, m2], knowsTab)).ok).toBe(true);
  });

  it('a notice signed after an earlier link carried its signer’s removal is ignored', async () => {
    const m1 = (await handoff({ notices: [tabGone] })).msg;
    // A later link carries the removed tablet's "removal" of the phone, yet hands the phone the
    // key: the notice says nothing (the tablet was removed first), so the link is not refused.
    const m2 = await resign(await next(m1.newKid, [], (d) => d === 'tab'), 'pc', {
      notices: [phoneByTab],
    });
    expect(m2.to.map((r) => r.d)).toEqual(['pc', 'phone']);
    const v = await chainCheck([m1, m2], { deviceId: 'pc' });
    expect(v.ok ? v.messages.length : v).toBe(2);
    // The same notice when the tablet's removal comes only in the same link: ignored too.
    const both = await resign(await next(oldKid, [], () => false), 'pc', {
      notices: [phoneByTab, tabGone],
      to: (await next(oldKid, [], (d) => d === 'tab')).to,
    });
    expect((await check(both, { deviceId: 'pc' })).ok).toBe(true);
  });
});

describe('key handoff: notices dated far ahead (#128 review S7)', () => {
  it('a carried notice dated more than a day ahead refuses the message', async () => {
    const { sig: _s, ...body } = phoneGone;
    void _s;
    const ahead = signRemovalNotice(
      { ...body, at: new Date(NOW + 3 * 86_400_000).toISOString() },
      keys.pc.secretKeyHex,
    );
    const { msg } = await handoff({ notices: [ahead] });
    expect(await check(msg)).toEqual({ ok: false, reason: 'bad_notice' });
  });
});

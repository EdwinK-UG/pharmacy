/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixed, populated test fixtures */
import {
  removeDevice,
  PHARMACY_RESET_MAX_AGE_MS,
  REMOVAL_NOTICE_SKEW_MS,
  verifyLicence,
  signPharmacyReset,
  signRemovalNotice,
  type PharmacyReset,
} from '@dawa/licensing';
import { deriveSyncKeys, newSyncKey } from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { vendor } from '../test-helpers.js';
import { RESET_RESULT_TTL_MS } from './core.js';
import { SECRETS, TENANT, device2, device3, syncLicence3, syncRig } from './test-sync.js';

async function fixture() {
  const rig = syncRig();
  const licence = syncLicence3();
  const oldKey = newSyncKey();
  const nextKey = newSyncKey();
  const owner = await rig.client('dev-1', oldKey, licence);
  const phone = await rig.client('dev-2', oldKey, licence);
  const tablet = await rig.client('dev-3', oldKey, licence);
  const oldOps = await chain('dev-1', 1, 3);
  const phoneOps = await chain('dev-2', 1, 1);
  await owner.push(oldOps);
  await phone.push(phoneOps);
  // Every till has asked for the heads once (saying which envelopes it reads), as a syncing till
  // does: the relay state compared below is then theirs alone.
  await tablet.heads();
  const heads = await owner.heads();
  const reset = signPharmacyReset(
    {
      v: 1,
      id: crypto.randomUUID(),
      by: 'dev-1',
      at: new Date(rig.clock.now).toISOString(),
      licenceId: TENANT,
      oldKid: (await deriveSyncKeys(oldKey, TENANT)).kid,
      newKid: (await deriveSyncKeys(nextKey, TENANT)).kid,
      notices: [
        { deviceId: 'dev-2', pubKey: device2.publicKeyHex },
        { deviceId: 'dev-3', pubKey: device3.publicKeyHex },
      ].map((target) =>
        signRemovalNotice(
          {
            v: 1,
            ...target,
            by: 'dev-1',
            licenceId: TENANT,
            lastSeq: heads.devices[target.deviceId] ?? 0,
            lastHash: heads.hashes[target.deviceId] ?? '',
            reason: 'pharmacy_started_over',
            at: new Date(rig.clock.now).toISOString(),
          },
          SECRETS['dev-1']!,
        ),
      ),
    },
    SECRETS['dev-1']!,
  );
  return { rig, licence, owner, phone, tablet, oldKey, nextKey, reset, heads, oldOps };
}

describe('atomic pharmacy reset', () => {
  it('records neither removal when the second signed notice is invalid', async () => {
    const { owner, phone, tablet, reset, heads } = await fixture();
    const { sig: _sig, ...body } = reset;
    const bad = signPharmacyReset(
      {
        ...body,
        notices: [body.notices[0]!, { ...body.notices[1]!, lastSeq: 1 }],
      },
      SECRETS['dev-1']!,
    );
    await expect(owner.resetPharmacy(bad)).rejects.toMatchObject({ status: 403 });
    expect(await owner.heads()).toEqual(heads);
    expect(await phone.heads()).toEqual(heads);
    expect(await tablet.heads()).toEqual(heads);
  });

  it('rolls back removals and the wipe if writing the new relay state fails', async () => {
    const { rig, owner, phone, tablet, reset, heads } = await fixture();
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const put = state.storage.put;
    state.storage.put = async (key, value) => {
      await put(key, value);
      if (key === 'm') throw new Error('Injected write failure');
    };
    await expect(owner.resetPharmacy(reset)).rejects.toMatchObject({ status: 500 });
    state.storage.put = put;
    expect(state.map.has(`reset:${reset.id}`)).toBe(false);
    expect(await owner.heads()).toEqual(heads);
    expect(await phone.heads()).toEqual(heads);
    expect(await tablet.heads()).toEqual(heads);
  });

  it('refuses changing the ID without renewing the signature', async () => {
    const { owner, phone, reset, heads } = await fixture();
    const tampered: PharmacyReset = { ...reset, id: crypto.randomUUID() };
    await expect(owner.resetPharmacy(tampered)).rejects.toMatchObject({ status: 403 });
    expect(await phone.heads()).toEqual(heads);
  });

  it('returns the signed reset to a device whose seat was already freed by the vendor', async () => {
    const { rig, licence, owner, phone, reset, oldKey } = await fixture();
    const result = await owner.resetPharmacy(reset);
    const verified = verifyLicence(licence, [vendor.publicKeyHex]);
    if (!verified.ok) throw new Error('Fixture licence was not accepted');
    const revised = removeDevice(verified.licence, 'dev-2', vendor.secretKeyHex, rig.clock.now, {
      lastSeq: 0,
      lastHash: '',
    });
    const body = JSON.stringify(revised);
    const response = await rig.send(
      new Request('https://reader.test/v1/sync/revision', {
        method: 'POST',
        headers: { 'content-length': String(new TextEncoder().encode(body).length) },
        body,
      }),
    );
    expect(response.status).toBe(200);
    await expect(phone.heads()).rejects.toMatchObject({ status: 423, notice: reset.notices[0] });
    const resumed = await rig.client('dev-1', oldKey, body);
    await expect(resumed.resetPharmacy(reset)).resolves.toEqual(result);
  });

  it('accepts sequence 1 on the new key, refuses the old devices and returns the first epoch on retry', async () => {
    const { rig, licence, owner, phone, reset, nextKey, oldOps } = await fixture();
    // Old erased-sequence metadata must not claim that sequence on the replacement chain.
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    state.map.set(`E:dev-1\u0000${'0'.repeat(10)}`, { r: [[1, 1]] });
    const first = await owner.resetPharmacy(reset);
    const fresh = await rig.client('dev-1', nextKey, licence);
    const replacement = await chain('dev-1', 1, 1, undefined, 'ten-reset-fixture');
    expect(replacement[0]!.hash).not.toBe(oldOps[0]!.hash);
    await expect(fresh.pushOnce(replacement)).resolves.toEqual({ acceptedSeq: 1 });
    await expect(owner.pushOnce(oldOps)).rejects.toMatchObject({ code: 'wrong_key' });
    await expect(phone.pushOnce(await chain('dev-2', 1, 1))).rejects.toMatchObject({
      code: 'device_removed',
      notice: reset.notices[0],
    });
    await expect(owner.resetPharmacy(reset)).resolves.toEqual(first);
    expect(await fresh.heads()).toMatchObject({ epoch: first.epoch, devices: { 'dev-1': 1 } });
    const { sig: _sig, ...body } = reset;
    const again = signPharmacyReset(
      {
        ...body,
        id: crypto.randomUUID(),
        oldKid: reset.newKid,
        newKid: (await deriveSyncKeys(newSyncKey(), TENANT)).kid,
        notices: [],
      },
      SECRETS['dev-1']!,
    );
    await expect(fresh.resetPharmacy(again)).resolves.not.toEqual(first);
    await expect(owner.resetPharmacy(reset)).resolves.toEqual(first);
  });
});

describe('reset request age and cleanup', () => {
  it('refuses an old empty reset even when the relay has no pinned key', async () => {
    const rig = syncRig();
    const key = newSyncKey();
    const raw = verifyLicence(syncLicence3(), [vendor.publicKeyHex]);
    if (!raw.ok) throw new Error('Invalid fixture licence');
    const solo = syncLicence3({ devices: raw.licence.devices.slice(0, 1) });
    const owner = await rig.client('dev-1', key, solo);
    const reset = signPharmacyReset(
      {
        v: 1,
        id: crypto.randomUUID(),
        by: 'dev-1',
        licenceId: TENANT,
        oldKid: (await deriveSyncKeys(key, TENANT)).kid,
        newKid: (await deriveSyncKeys(newSyncKey(), TENANT)).kid,
        at: new Date(rig.clock.now - PHARMACY_RESET_MAX_AGE_MS - 1).toISOString(),
        notices: [],
      },
      SECRETS['dev-1']!,
    );
    const before = await owner.heads();
    await expect(owner.resetPharmacy(reset)).rejects.toMatchObject({
      status: 409,
      code: 'reset_expired',
    });
    expect(await owner.heads()).toEqual(before);
  });

  it('signs the creation time and still returns an applied reset after the age limit', async () => {
    const { rig, owner, reset } = await fixture();
    const future = new Date(rig.clock.now + 1).toISOString();
    await expect(owner.resetPharmacy({ ...reset, at: future })).rejects.toMatchObject({
      status: 403,
    });
    const applied = await owner.resetPharmacy(reset);
    rig.clock.now += PHARMACY_RESET_MAX_AGE_MS + 1;
    await expect(owner.resetPharmacy(reset)).resolves.toEqual(applied);
  });

  it('refuses dated removal notices that went stale while the owner was offline', async () => {
    const { rig, owner, reset, heads } = await fixture();
    rig.clock.now += REMOVAL_NOTICE_SKEW_MS + 1;
    await expect(owner.resetPharmacy(reset)).rejects.toMatchObject({ code: 'reset_expired' });
    expect(await owner.heads()).toEqual(heads);
  });

  it('deletes obsolete erasure rows and keeps reset receipts for the retry window', async () => {
    const { rig, owner, reset } = await fixture();
    await owner.resetPharmacy(reset);
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const object = rig.ns.objects.get(`tenant:${TENANT}`)!;
    const retired = [
      'E',
      'E:till-old',
      'E/00000000-0000-0000-0000-000000000000:till-old',
      'E/ffffffff-ffff-ffff-ffff-ffffffffffff:till-old',
    ];
    for (const key of retired) state.map.set(key, {});
    const live = `E/${reset.id}:till-current`;
    state.map.set(live, {});
    await object.alarm();
    expect(retired.every((key) => !state.map.has(key))).toBe(true);
    expect(state.map.has(live)).toBe(true);
    expect(state.map.has(`reset:${reset.id}`)).toBe(true);
    rig.clock.now += RESET_RESULT_TTL_MS;
    await object.alarm();
    expect(state.map.has(`reset:${reset.id}`)).toBe(false);
    expect(state.map.has(live)).toBe(true);
  });
});

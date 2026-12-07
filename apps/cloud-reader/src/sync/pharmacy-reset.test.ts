/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixed, populated test fixtures */
import {
  removeDevice,
  verifyLicence,
  signPharmacyReset,
  signRemovalNotice,
  type PharmacyReset,
} from '@dawa/licensing';
import { deriveSyncKeys, newSyncKey } from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { vendor } from '../test-helpers.js';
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
  const heads = await owner.heads();
  const reset = signPharmacyReset(
    {
      v: 1,
      id: crypto.randomUUID(),
      by: 'dev-1',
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

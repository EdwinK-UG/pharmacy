import { describe, expect, it } from 'vitest';
import { mustNotSetUpOwner } from './join-guard.js';

const pc = { deviceId: 'dev-pc' };
const me = { deviceId: 'dev-phone' };

describe('a device of a shared pharmacy never sets up its own owner', () => {
  it('joined by code (holds the key), licence lists another device: no owner setup', () => {
    expect(
      mustNotSetUpOwner({
        devices: [pc, me],
        deviceId: me.deviceId,
        hasSyncKey: true,
        joining: false,
      }),
    ).toBe(true);
  });

  it('still joining (no key yet), licence lists another device: no owner setup', () => {
    expect(
      mustNotSetUpOwner({
        devices: [pc, me],
        deviceId: me.deviceId,
        hasSyncKey: false,
        joining: true,
      }),
    ).toBe(true);
  });

  it('the only device on its licence sets up as before, key or not', () => {
    for (const hasSyncKey of [true, false]) {
      expect(
        mustNotSetUpOwner({ devices: [me], deviceId: me.deviceId, hasSyncKey, joining: false }),
      ).toBe(false);
    }
  });

  it('a device on its own (no key, not joining) sets up as before', () => {
    expect(
      mustNotSetUpOwner({
        devices: [pc, me],
        deviceId: me.deviceId,
        hasSyncKey: false,
        joining: false,
      }),
    ).toBe(false);
  });
});

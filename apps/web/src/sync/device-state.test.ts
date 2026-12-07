import { describe, expect, it } from 'vitest';
import { FIRST_SYNC_GRACE_MS, deviceStatusText, deviceSyncState } from './device-state.js';

const PC_AT = '2026-12-06T08:00:00.000Z';
const PHONE_AT = '2026-12-06T18:00:00.000Z';
const phoneMs = Date.parse(PHONE_AT);

function phone(beacons: Array<{ deviceId: string; holds: string[] }> | null, nowMs = phoneMs) {
  return deviceSyncState({
    deviceId: 'dev-phone',
    activatedAt: PHONE_AT,
    firstActivatedAt: PC_AT,
    beacons,
    nowMs,
  });
}

describe("the Devices list shows whether a device really got the pharmacy's data", () => {
  it('a new device with no beacon yet is waiting for its first sync', () => {
    expect(phone([{ deviceId: 'dev-pc', holds: ['dev-pc'] }], phoneMs + 60_000)).toBe('waiting');
  });

  it('a beacon holding only its own ops (stuck: it got nothing) is still waiting', () => {
    expect(phone([{ deviceId: 'dev-phone', holds: ['dev-phone'] }])).toBe('waiting');
    expect(phone([{ deviceId: 'dev-phone', holds: [] }])).toBe('waiting');
  });

  it("once its beacon holds another device's ops, it has synced", () => {
    expect(phone([{ deviceId: 'dev-phone', holds: ['dev-pc', 'dev-phone'] }])).toBe('synced');
  });

  it('not synced well after it was added: says so', () => {
    expect(phone([], phoneMs + FIRST_SYNC_GRACE_MS - 1)).toBe('waiting');
    expect(phone([], phoneMs + FIRST_SYNC_GRACE_MS)).toBe('not_synced');
    expect(
      phone([{ deviceId: 'dev-phone', holds: ['dev-phone'] }], phoneMs + 2 * FIRST_SYNC_GRACE_MS),
    ).toBe('not_synced');
  });

  it("the pharmacy's first device: its own beacon is enough", () => {
    expect(
      deviceSyncState({
        deviceId: 'dev-pc',
        activatedAt: PC_AT,
        firstActivatedAt: PC_AT,
        beacons: [{ deviceId: 'dev-pc', holds: ['dev-pc'] }],
        nowMs: phoneMs,
      }),
    ).toBe('synced');
  });

  it('beacons that could not be read claim nothing', () => {
    expect(phone(null, phoneMs + 10 * FIRST_SYNC_GRACE_MS)).toBe('unknown');
  });

  it.each(['waiting', 'not_synced'] as const)(
    'shows one status for a device marked %s',
    (state) => {
      expect(deviceStatusText(state, false, false, null)).toBe('Added, waiting for its first sync');
      expect(deviceStatusText(state, false, true, null)).toBe(
        'Removed. Its seat is freed automatically.',
      );
    },
  );
});

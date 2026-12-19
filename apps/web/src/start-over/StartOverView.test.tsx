import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StartedOverMessage } from '../sync/RemovedGate.js';
import { SyncHttpError } from '@dawa/sync';
import { retireDeviceWithApproval } from '../sync/remove-device.js';
import { ResetDeclined, throwResetFailure } from './remote-reset.js';
import { SharedResetDevices } from './StartOverView.js';
import { deviceDataAction } from './confirmation.js';

describe('shared start-over messages', () => {
  it('lists devices with missing cloud beacons and warns about unsent changes', () => {
    const html = renderToStaticMarkup(
      <SharedResetDevices
        devices={[
          { deviceId: 'till-local-fixture', at: null, pending: null },
          { deviceId: 'till-cloud-fixture', at: Date.UTC(2026, 11, 7), pending: 3 },
        ]}
      />,
    );
    expect(html).toContain('Open DawaTill on these devices and let them sync first');
    expect(html).toContain('till-local-fixture');
    expect(html).toContain('No cloud sync time available.');
    expect(html).toContain('till-cloud-fixture');
    expect(html).toContain('3 changes may be unsent');
  });

  it('explains the reset and shows the count on the removed device', () => {
    const html = renderToStaticMarkup(
      <StartedOverMessage at="2026-12-07T09:00:00.000Z" unsent={2} />,
    );
    expect(html).toContain('The owner started this pharmacy over on');
    expect(html).toContain('set it up as a new device and scan');
    expect(html).toContain('Unsent changes on this device: 2');
  });
});

describe('retiring a shared device from Backups', () => {
  const first = {
    deviceId: 'till-first',
    pubKey: '1'.repeat(64),
    fingerprintHash: '2'.repeat(64),
    activatedAt: '2026-01-05T09:00:00Z',
  };
  const later = {
    ...first,
    deviceId: 'till-later',
    pubKey: '3'.repeat(64),
    activatedAt: '2026-01-06T09:00:00Z',
  };
  const licence = { licenceId: 'lic-fixture', devices: [first, later] };

  it('gives an owner at the later-added device Leave and gives a cashier neither action', () => {
    expect(deviceDataAction(true, true, licence, first.deviceId)).toBe('start');
    expect(deviceDataAction(true, true, licence, later.deviceId)).toBe('leave');
    expect(deviceDataAction(false, true, licence, first.deviceId)).toBeNull();
    expect(deviceDataAction(false, true, licence, later.deviceId)).toBeNull();
  });

  it('checks settings permission and the owner PIN before writing a record or retiring', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const retire = vi.fn().mockResolvedValue(undefined);
    const checkPin = vi.fn().mockResolvedValue('Wrong PIN.');
    const device = later;
    await expect(
      retireDeviceWithApproval({ allowed: false, device, checkPin, write, retire }),
    ).rejects.toThrow(/only the owner/i);
    expect(checkPin).not.toHaveBeenCalled();
    await expect(
      retireDeviceWithApproval({ allowed: true, device, checkPin, write, retire }),
    ).rejects.toThrow('Wrong PIN.');
    expect(write).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
  });

  it('writes the retirement record before sending the ledger and erasing the device', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const retire = vi.fn().mockImplementation(() => {
      expect(write).toHaveBeenCalledExactlyOnceWith({
        type: 'sync.device_removed',
        payload: {
          deviceId: later.deviceId,
          pubKey: later.pubKey,
          reason: 'retired',
          lastSeq: 0,
          removedAt: expect.any(String),
        },
      });
      return Promise.resolve();
    });
    await retireDeviceWithApproval({
      allowed: true,
      device: later,
      checkPin: () => Promise.resolve(null),
      write,
      retire,
    });
    expect(retire).toHaveBeenCalledOnce();
  });

  it('explains a declined offline reset without claiming that anything was erased', () => {
    const expiry = new SyncHttpError(409, 'reset_expired', 'Reset expired');
    expect(() => throwResetFailure(expiry)).toThrow(ResetDeclined);
    expect(() => throwResetFailure(expiry)).toThrow(
      "Nothing was erased. Start over again when you're online.",
    );
    const networkError = new SyncHttpError(0, 'network', 'Offline');
    expect(() => throwResetFailure(networkError)).toThrow(networkError);
  });
});

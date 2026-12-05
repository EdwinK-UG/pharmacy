/**
 * A device the owner removed, or that retired itself (ADR-026), shows this in place of the till:
 * the cloud refuses it for good, so a sale made here would never reach the other devices. Its
 * records stay on it, untouched.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useLicence } from '../licence/context.js';
import { getDeviceKeys } from '../licence/device.js';
import { onRemovedMark, readRemovedMark } from './remove-device.js';

export function RemovedGate({ children }: { children: ReactNode }) {
  const { status, deviceId } = useLicence();
  const licenceId = status?.licenceId ?? null;
  const [tick, setTick] = useState(0);
  useEffect(() => onRemovedMark(() => setTick((n) => n + 1)), []);
  void tick;
  // Keyed by this device's key: a device set up afresh (a new key) is not held by an old mark.
  const mark =
    licenceId && deviceId
      ? readRemovedMark(licenceId, deviceId, getDeviceKeys().publicKeyHex)
      : null;
  if (!mark) return <>{children}</>;
  return (
    <div className="ds-fullscreen" data-testid="device-removed-screen">
      <div className="ds-card mx-auto max-w-md space-y-3 p-6 text-sm text-fg-2">
        <h2 className="text-lg font-semibold text-fg-1">
          {mark.how === 'retired' ? 'This device is retired' : 'This device was removed'}
        </h2>
        {mark.how === 'retired' ? (
          <p>
            It sent all its changes before it stopped, so nothing was lost. It can no longer sync or
            sell. DawaTill will free its seat.
          </p>
        ) : mark.how === 'removed_synced' ? (
          <p>
            The pharmacy owner removed it. It sent all its sales first, so nothing was lost. It can
            no longer sync or sell.
          </p>
        ) : (
          <p>
            The pharmacy owner removed it, so it can no longer sync or sell. Any sales made here
            while offline and never sent are lost.
          </p>
        )}
        <p>
          Its records stay on it. It cannot rejoin as it is: to use it for the pharmacy again,
          DawaTill sets it up afresh as a new device.
        </p>
      </div>
    </div>
  );
}

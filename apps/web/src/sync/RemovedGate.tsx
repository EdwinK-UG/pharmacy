/**
 * A device the owner removed, or that retired itself (ADR-026), shows this in place of the till:
 * the cloud refuses it for good, so a sale made here would never reach the other devices. Its
 * records stay on it until someone chooses "Set up as a new device", which wipes them (after a typed
 * confirmation) and starts again at first run, ready to scan the pharmacy's code (fresh-start.ts).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useLicence } from '../licence/context.js';
import { getDeviceKeys } from '../licence/device.js';
import { Button, Input, Modal } from '../ui/components.js';
import { FRESH_START_PHRASE, confirmsFreshStart, requestFreshStart } from './fresh-start.js';
import { onRemovedMark, readRemovedMark, type RemovedMark } from './remove-device.js';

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
          To use it for the pharmacy again, set it up as a new device and scan the pharmacy&rsquo;s
          code.
        </p>
        <FreshStart how={mark.how} />
      </div>
    </div>
  );
}

function FreshStart({ how }: { how: RemovedMark['how'] }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  return (
    <>
      <Button data-testid="fresh-start-open" onClick={() => setOpen(true)}>
        Set up as a new device
      </Button>
      {open && (
        <Modal label="Set up as a new device" size="sm" data-testid="fresh-start-confirm">
          <div className="space-y-3 p-5 text-sm text-fg-2">
            <h2 className="text-base font-semibold text-fg-1">Set up as a new device</h2>
            <p>
              This clears DawaTill&rsquo;s records on this device.{' '}
              {how === 'removed'
                ? 'Sales made here that were never sent are lost for good.'
                : 'Its sales are already on the pharmacy\u2019s other devices.'}
            </p>
            <label className="block space-y-1">
              <span>
                Type <strong>{FRESH_START_PHRASE}</strong> to confirm
              </span>
              <Input
                data-testid="fresh-start-input"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
              />
            </label>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="ghost"
                data-testid="fresh-start-cancel"
                onClick={() => {
                  setOpen(false);
                  setTyped('');
                }}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                data-testid="fresh-start-go"
                disabled={!confirmsFreshStart(typed)}
                onClick={() => {
                  requestFreshStart();
                  window.location.reload();
                }}
              >
                Clear and set up
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

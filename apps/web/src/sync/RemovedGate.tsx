/**
 * A device the owner removed, or that retired itself (ADR-026), shows this in place of the till:
 * the cloud refuses it for good, so a sale made here would never reach the other devices. Its
 * records stay on it until someone chooses "Set up as a new device", which wipes them (after a typed
 * confirmation) and starts again at first run, ready to scan the pharmacy's code (fresh-start.ts).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { AuthService } from '@dawa/core';
import { signInLimiter } from '../auth/sign-in-limiter.js';
import { backupToFile, hasBackupKeys } from '../backup/actions.js';
import { KeySetup } from '../backup/KeySetup.js';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { getDeviceKeys } from '../licence/device.js';
import { Button, Input, Modal } from '../ui/components.js';
import {
  FRESH_START_PHRASE,
  confirmWipeNatively,
  confirmsFreshStart,
  nativeInvoke,
  requestFreshStart,
} from './fresh-start.js';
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
        {mark.how === 'pharmacy_started_over' ? (
          <StartedOverMessage at={mark.at} unsent={mark.unsent ?? 0} />
        ) : mark.how === 'retired' ? (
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
        {mark.how === 'pharmacy_started_over' ? (
          <RemovedBackup />
        ) : (
          <p>
            To use it for the pharmacy again, set it up as a new device and scan the
            pharmacy&rsquo;s code.
          </p>
        )}
        <FreshStart how={mark.how} />
      </div>
    </div>
  );
}

export function StartedOverMessage({ at, unsent }: { at: string; unsent: number }) {
  return (
    <>
      <p>
        The owner started this pharmacy over on {new Date(at).toLocaleDateString()}. To use this
        device again, set it up as a new device and scan the pharmacy&rsquo;s code.
      </p>
      <p>Unsent changes on this device: {unsent}</p>
    </>
  );
}

function RemovedBackup() {
  const [open, setOpen] = useState(false);
  const [approvedOwnerId, setApprovedOwnerId] = useState<string | null>(null);
  const [ready, setReady] = useState(hasBackupKeys);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  async function work(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Back up this device to a file
      </Button>
      {open && (
        <Modal label="Back up this device">
          <div className="space-y-3 p-4 text-sm">
            {approvedOwnerId ? (
              ready ? (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void work(async () => {
                      await backupToFile(false, approvedOwnerId);
                      setSaved(true);
                    })
                  }
                >
                  Save backup file
                </Button>
              ) : (
                <KeySetup onDone={() => setReady(true)} />
              )
            ) : (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void work(async () => {
                    const { db } = await getAppLedger();
                    const auth = new AuthService(db, signInLimiter());
                    const owners = (await auth.listUsers({ activeOnly: true })).filter(
                      (user) => user.role === 'owner',
                    );
                    for (const owner of owners) {
                      if ((await auth.verifyPin(owner.id, pin)).ok) {
                        setApprovedOwnerId(owner.id);
                        setPin('');
                        return;
                      }
                    }
                    setPin('');
                    throw new Error(
                      'Enter a valid owner PIN. If the PIN is locked, wait and try again.',
                    );
                  });
                }}
              >
                <label className="block">
                  Owner PIN
                  <Input
                    type="password"
                    inputMode="numeric"
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                  />
                </label>
                <Button type="submit" disabled={busy || pin.length < 4}>
                  Continue
                </Button>
              </form>
            )}
            {error && <p role="alert">{error}</p>}
            {saved && <p role="status">Backup saved.</p>}
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setApprovedOwnerId(null);
                setPin('');
                setError('');
              }}
            >
              Close
            </Button>
          </div>
        </Modal>
      )}
    </>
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
              {how === 'pharmacy_started_over'
                ? 'Save a backup first if you need a copy of these records.'
                : how === 'removed'
                  ? 'Sales made here that were never sent are lost for good.'
                  : 'Its sales are already on the pharmacy’s other devices.'}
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
                  void (async () => {
                    // On the desktop the computer's own window asks too; a no changes nothing.
                    if (!(await confirmWipeNatively(nativeInvoke(), 'fresh_start'))) return;
                    requestFreshStart();
                    window.location.reload();
                  })();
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

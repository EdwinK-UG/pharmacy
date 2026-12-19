import { useEffect, useState } from 'react';
import type { StartOverMode } from '@dawa/core';
import { TEST_LICENCE_ID, type Licence } from '@dawa/licensing';
import { useAuth } from '../auth/context.js';
import { backupToFile, hasBackupKeys } from '../backup/actions.js';
import { KeySetup } from '../backup/KeySetup.js';
import { fileSha256 } from '../files/save-file.js';
import { useLicence } from '../licence/context.js';
import { useLanStatus } from '../sync/lan/lan-service.js';
import { useSyncStatus } from '../sync/service.js';
import { getAppLedger } from '../db/client.js';
import { RetireDeviceModal } from '../sync/RemoveDeviceModal.js';
import { loadSyncSecret, pendingJoin } from '../sync/sync-key.js';
import { sharedResetDevices } from './remote-reset.js';
import { useTenantIdentity } from '../tenant.js';
import { Button, Input, Modal } from '../ui/components.js';
import { canConfirmStartOver, deviceDataAction, SHARED_RESET_MESSAGE } from './confirmation.js';
import { requestStartOver, startOverLedgerShared, startOverShared } from './start-over.js';

export function StartOverSection() {
  const auth = useAuth();
  const { status, deviceId } = useLicence();
  const sync = useSyncStatus();
  const lan = useLanStatus();
  const [open, setOpen] = useState(false);
  const allowed = auth.user?.role === 'owner' && auth.can('settings.manage');
  const [ledger, setLedger] = useState<{ shared: boolean; licence: Licence | null } | null>(null);
  useEffect(() => {
    if (!allowed) return;
    let active = true;
    void (async () => {
      const { bus } = await getAppLedger();
      const shared = await startOverLedgerShared();
      const licence = (await bus.readLicence())?.licence ?? null;
      if (active) setLedger({ shared, licence });
    })().catch(() => {
      if (active) setLedger({ shared: true, licence: null });
    });
    return () => {
      active = false;
    };
  }, [allowed, status?.licenceId, sync.lastSyncedAt]);
  if (!allowed || !ledger) return null;
  const shared = sync.state !== 'off' || lan.mode !== 'off' || startOverShared() || ledger.shared;
  const action = deviceDataAction(allowed, shared, ledger.licence, deviceId);
  const blocked = shared && (Boolean(pendingJoin()) || !navigator.onLine || !loadSyncSecret());
  return (
    <section className="ds-card space-y-3 p-4" data-testid="start-over-section">
      <h3 className="font-semibold">Data</h3>
      {action === 'leave' && ledger.licence && deviceId ? (
        <>
          <Button onClick={() => setOpen(true)}>Leave this pharmacy and erase this device…</Button>
          {open && (
            <RetireDeviceModal
              licence={ledger.licence}
              deviceId={deviceId}
              onClose={() => setOpen(false)}
              leave
              pending={sync.pending}
            />
          )}
        </>
      ) : action === 'start' ? (
        <>
          <Button disabled={blocked} onClick={() => setOpen(true)}>
            Start over…
          </Button>
          {blocked && <p className="text-sm text-fg-2">{SHARED_RESET_MESSAGE}</p>}
          {open && (
            <StartOverDialog shared={shared} blocked={blocked} onClose={() => setOpen(false)} />
          )}
        </>
      ) : (
        <p className="text-sm text-fg-2">{SHARED_RESET_MESSAGE}</p>
      )}
    </section>
  );
}

function StartOverDialog({
  shared,
  blocked,
  onClose,
}: {
  shared: boolean;
  blocked: boolean;
  onClose: () => void;
}) {
  const { user, service } = useAuth();
  const { status } = useLicence();
  const testBuild = __DAWA_TEST_MODE__ && status?.licenceId === TEST_LICENCE_ID;
  const pharmacyName = useTenantIdentity().tradingName;
  const [mode, setMode] = useState<StartOverMode>('keep');
  const [keys, setKeys] = useState(hasBackupKeys);
  const [backup, setBackup] = useState<Awaited<ReturnType<typeof backupToFile>> | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [skipBackup, setSkipBackup] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backupChecksum = confirmed ? (backup?.contentDigest ?? null) : null;
  const ready = canConfirmStartOver({
    owner: user?.role === 'owner',
    shared: blocked,
    testBuild,
    skipBackup,
    backupChecksum,
    pharmacyName,
    typedName,
    pin,
  });

  async function work(run: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal label="Start over">
      <div className="space-y-4" data-testid="start-over-dialog">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold">Start over</h3>
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>
        {shared && <SharedResetWarning />}
        <fieldset disabled={busy || blocked} className="space-y-2 text-sm">
          <legend className="font-semibold">Choose what to keep</legend>
          <label className="flex gap-2">
            <input
              type="radio"
              name="start-over-mode"
              checked={mode === 'keep'}
              onChange={() => setMode('keep')}
            />
            Keep products, suppliers, users and settings. Clear stock, sales, shifts, invoices,
            patients and reports.
          </label>
          <label className="flex gap-2">
            <input
              type="radio"
              name="start-over-mode"
              checked={mode === 'everything'}
              onChange={() => setMode('everything')}
            />
            Erase everything. DawaTill starts like a new installation.
          </label>
          <p>Your licence and backup keys stay. Your backup passphrase still works.</p>
        </fieldset>
        <section className="space-y-2 border-t border-hairline pt-3 text-sm">
          <h4 className="font-semibold">Save a backup</h4>
          <p>
            Patient records and prescriptions may have to be kept by law. The backup file keeps
            them.
          </p>
          {keys ? (
            <Button
              disabled={busy || blocked}
              onClick={() =>
                void work(async () => {
                  setBackup(null);
                  setConfirmed(false);
                  const saved = await backupToFile(true);
                  setBackup(saved);
                  setConfirmed(Boolean(saved.savedTo));
                })
              }
            >
              Back up now to a file
            </Button>
          ) : (
            <KeySetup onDone={() => setKeys(true)} />
          )}
          {backup && !confirmed && (
            <label className="block">
              Select the downloaded backup file to confirm it was saved.
              <input
                aria-label="Confirm saved backup file"
                className="block"
                type="file"
                accept=".dawabak"
                disabled={busy}
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  if (!file) return;
                  void work(async () => {
                    if (
                      file.size !== backup.bytes ||
                      (await fileSha256(await file.arrayBuffer())) !== backup.downloadDigest
                    )
                      throw new Error('Select the backup you just saved.');
                    setConfirmed(true);
                  });
                }}
              />
            </label>
          )}
          {confirmed && <p role="status">Backup saved.</p>}
          {testBuild && (
            <label className="flex gap-2">
              <input
                type="checkbox"
                checked={skipBackup}
                disabled={busy || blocked}
                onChange={(e) => setSkipBackup(e.target.checked)}
              />
              Skip the backup (test data)
            </label>
          )}
        </section>
        <form
          className="space-y-2 border-t border-hairline pt-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready || busy || !user) return;
            void work(async () => {
              const result = await service.verifyPin(user.id, pin);
              setPin('');
              if (!result.ok)
                throw new Error(
                  result.reason === 'locked'
                    ? 'Too many wrong PINs. Try again later.'
                    : 'Wrong PIN.',
                );
              await requestStartOver(mode, user.id, backupChecksum ?? 'none (test)');
            });
          }}
        >
          <h4 className="font-semibold">Confirm</h4>
          {blocked && <p>{SHARED_RESET_MESSAGE}</p>}
          {error && (
            <p role="alert" className="text-st-expired-ink">
              {error}
            </p>
          )}
          <label className="block">
            Type the pharmacy name exactly: <strong>{pharmacyName}</strong>
            <Input
              className="w-full"
              value={typedName}
              onChange={(e) => setTypedName(e.target.value)}
              disabled={busy || blocked}
            />
          </label>
          <label className="block">
            Owner PIN
            <Input
              className="w-full"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              disabled={busy || blocked}
            />
          </label>
          <Button type="submit" variant="danger" disabled={!ready || busy}>
            Erase and start over
          </Button>
        </form>
      </div>
    </Modal>
  );
}

function SharedResetWarning() {
  const [devices, setDevices] = useState<Awaited<ReturnType<typeof sharedResetDevices>>>([]);
  useEffect(() => {
    let active = true;
    void sharedResetDevices()
      .then((rows) => {
        if (active) setDevices(rows);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return <SharedResetDevices devices={devices} />;
}

export function SharedResetDevices({
  devices,
}: {
  devices: Awaited<ReturnType<typeof sharedResetDevices>>;
}) {
  return (
    <section className="space-y-2 text-sm" aria-label="Other devices">
      <p>
        Open DawaTill on these devices and let them sync first. Anything they have not sent will be
        lost.
      </p>
      {devices.length > 0 && (
        <ul className="list-disc pl-5">
          {devices.map((device) => (
            <li key={device.deviceId}>
              <strong>{device.deviceId}</strong>{' '}
              {device.at === null
                ? 'No cloud sync time available.'
                : `Last reported sync ${new Date(device.at).toLocaleString()}.`}{' '}
              {device.pending === null
                ? 'It may have unsent changes.'
                : `${String(device.pending)} changes may be unsent.`}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function StartOverStuck({ message, declined }: { message: string; declined: boolean }) {
  return (
    <main className="ds-fullscreen mx-auto max-w-md space-y-3 p-6" role="alert">
      <h1 className="font-semibold">
        {declined ? 'Start over stopped before erasing' : 'Start over is incomplete'}
      </h1>
      <p>
        {declined
          ? 'The records on this device are intact.'
          : 'Check the connection, close other DawaTill windows, then try again.'}
      </p>
      <p className="text-xs text-fg-3">{message}</p>
      <Button onClick={() => window.location.reload()}>
        {declined ? 'Return to DawaTill' : 'Try again'}
      </Button>
    </main>
  );
}

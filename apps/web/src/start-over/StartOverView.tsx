import { useEffect, useState } from 'react';
import type { StartOverMode } from '@dawa/core';
import { TEST_LICENCE_ID } from '@dawa/licensing';
import { useAuth } from '../auth/context.js';
import { backupToFile, hasBackupKeys } from '../backup/actions.js';
import { KeySetup } from '../backup/KeySetup.js';
import { fileSha256 } from '../files/save-file.js';
import { useLicence } from '../licence/context.js';
import { useLanStatus } from '../sync/lan/lan-service.js';
import { useSyncStatus } from '../sync/service.js';
import { useTenantIdentity } from '../tenant.js';
import { Button, Input, Modal } from '../ui/components.js';
import { canConfirmStartOver, SHARED_RESET_MESSAGE } from './confirmation.js';
import { requestStartOver, startOverLedgerShared, startOverShared } from './start-over.js';

export function StartOverSection() {
  const { user } = useAuth();
  const sync = useSyncStatus();
  const lan = useLanStatus();
  const [open, setOpen] = useState(false);
  const owner = user?.role === 'owner';
  const [ledgerShared, setLedgerShared] = useState<boolean | null>(null);
  useEffect(() => {
    if (!owner) return;
    let active = true;
    const show = (shared: boolean) => {
      if (active) setLedgerShared(shared);
    };
    void startOverLedgerShared().then(show, () => show(true));
    return () => {
      active = false;
    };
  }, [owner]);
  if (!owner) return null;
  const shared =
    sync.state !== 'off' || lan.mode !== 'off' || startOverShared() || ledgerShared === true;
  return (
    <section className="ds-card space-y-3 p-4" data-testid="start-over-section">
      <h3 className="font-semibold">Data</h3>
      <Button disabled={shared || ledgerShared === null} onClick={() => setOpen(true)}>
        Start over…
      </Button>
      {shared && <p className="text-sm text-fg-2">{SHARED_RESET_MESSAGE}</p>}
      {open && <StartOverDialog shared={shared} onClose={() => setOpen(false)} />}
    </section>
  );
}

function StartOverDialog({ shared, onClose }: { shared: boolean; onClose: () => void }) {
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
    shared,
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
        <fieldset disabled={busy || shared} className="space-y-2 text-sm">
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
              disabled={busy || shared}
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
                disabled={busy || shared}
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
            if (!ready || busy || !user || startOverShared()) return;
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
          {shared && <p>{SHARED_RESET_MESSAGE}</p>}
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
              disabled={busy || shared}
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
              disabled={busy || shared}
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

export function StartOverStuck({ message }: { message: string }) {
  return (
    <main className="ds-fullscreen mx-auto max-w-md space-y-3 p-6" role="alert">
      <h1 className="font-semibold">Start over is incomplete</h1>
      <p>Close other DawaTill windows, then try again.</p>
      <p className="text-xs text-fg-3">{message}</p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </main>
  );
}

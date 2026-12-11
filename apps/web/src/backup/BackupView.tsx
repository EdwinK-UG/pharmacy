import { OwedErasuresBanner } from '../patients/OwedErasuresBanner.js';
import { MoveInSection } from '../move-in/MoveInView.js';
import { StartOverSection } from '../start-over/StartOverView.js';
import { useCallback, useEffect, useState } from 'react';
import type { AppSettings } from '@dawa/core';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import {
  backupToFile,
  hasBackupKeys,
  isDriveConnected,
  readBackupSettings,
  readLastBackups,
  runDriveBackup,
  type LastBackups,
} from './actions.js';
import { DriveConnect } from './DriveConnect.js';
import { ago, formatWhen } from './format.js';
import { clearDriveLink, loadKeyset } from './keystore.js';
import { KeySetup } from './KeySetup.js';
import { RestoreWizard } from './RestoreWizard.js';
import { SpeedCheck } from './SpeedCheck.js';
import { useBackupStatus, publishBackupStatus } from './status.js';
import { CREDENTIALS_NOTE, describeBackupError, LOSS_WARNING } from './wording.js';

const card = 'rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-3';

/** The Backups page: status, back up now, Google Drive, keys and restore. */
export function BackupView({
  onChanged,
  onMovedIn,
  onOpenProducts,
}: {
  /** A backup was made: stock views may refresh. Sell's catalogue is left as it is. */
  onChanged: () => void;
  /** A move-in saved products, prices or stock: Sell's catalogue must be read again. */
  onMovedIn: () => void;
  onOpenProducts?: () => void;
}) {
  const auth = useAuth();
  const status = useBackupStatus();
  const [settings, setSettings] = useState<AppSettings['backup'] | null>(null);
  const [last, setLast] = useState<LastBackups | null>(null);
  const [keysReady, setKeysReady] = useState(hasBackupKeys());
  const [driveOn, setDriveOn] = useState(isDriveConnected());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [digest, setDigest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [showConnect, setShowConnect] = useState(false);

  const reload = useCallback(async () => {
    setSettings(await readBackupSettings());
    setLast(await readLastBackups());
    setKeysReady(hasBackupKeys());
    setDriveOn(isDriveConnected());
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, status.changed]);

  const setSetting = async (key: string, value: string | number | boolean) => {
    const { bus } = await getAppLedger();
    await bus.dispatch({ type: 'setting.changed', payload: { key, value } }, await auth.context());
    await reload();
  };

  const guarded = async (work: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  };

  if (!auth.can('backup.manage')) {
    return (
      <div className="space-y-6">
        <section className={card} data-testid="backup-denied">
          <h2 className="text-lg font-semibold">Backups</h2>
          <p className="text-sm text-slate-700">
            Only the owner can make or restore backups. Ask the owner to sign in.
          </p>
        </section>
        <StartOverSection />
      </div>
    );
  }

  const newest = [last?.file, last?.gdrive]
    .filter((x): x is { at: string; bytes: number } => x !== null && x !== undefined)
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  const overdueHours = settings?.overdueAfterHours ?? 48;
  const isOverdue = !newest || Date.now() - Date.parse(newest.at) > overdueHours * 3_600_000;
  const field = 'rounded-lg border border-slate-300 px-3 py-1.5 text-sm';

  return (
    <div className="space-y-6" data-testid="backup-view">
      <OwedErasuresBanner />
      <StartOverSection />
      <MoveInSection onChanged={onMovedIn} onOpenProducts={onOpenProducts ?? (() => undefined)} />
      <section className={card}>
        <h2 className="text-lg font-semibold">Backups</h2>
        <p
          data-testid="last-backup"
          className={`rounded-lg px-3 py-2 text-sm font-medium ${
            isOverdue ? 'bg-red-50 text-red-800' : 'bg-emerald-50 text-emerald-800'
          }`}
        >
          {newest
            ? `Last backup: ${formatWhen(newest.at)} (${ago(newest.at)})${isOverdue ? ': overdue' : ''}`
            : 'No backup has been made yet. Make one now.'}
        </p>
        <ul className="text-sm text-slate-700">
          <li data-testid="last-backup-file">
            File backup: {last?.file ? formatWhen(last.file.at) : 'never'}
          </li>
          <li data-testid="last-backup-drive">
            Google Drive: {last?.gdrive ? formatWhen(last.gdrive.at) : 'never'}
          </li>
        </ul>
        {!keysReady ? (
          <KeySetup
            onDone={() => {
              setKeysReady(true);
              publishBackupStatus({ keysReady: true });
              void reload();
            }}
          />
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-testid="backup-now"
                disabled={busy}
                onClick={() =>
                  void guarded(async () => {
                    const t0 = performance.now();
                    const r = await backupToFile();
                    const seconds = ((performance.now() - t0) / 1000).toFixed(1);
                    setDigest(r.contentDigest);
                    setNote(
                      `Saved ${r.fileName}${r.savedTo ? ` to ${r.savedTo}` : ''} (${String(r.opCount)} records, ${(r.bytes / 1024 / 1024).toFixed(1)} MB, ${seconds} s). Keep a copy on a USB drive or another computer, not only on this one.`,
                    );
                    await reload();
                    onChanged();
                  })
                }
                className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {busy ? 'Backing up…' : 'Back up now to a file'}
              </button>
              <span className="text-xs text-slate-500">
                Works without internet. The file is encrypted: it opens only with your passphrase or
                recovery key.
              </span>
            </div>
            {note && (
              <p
                data-testid="backup-note"
                className="rounded bg-emerald-50 px-2 py-1 text-sm text-emerald-800"
              >
                {note}
                {digest && (
                  <span className="mt-1 block break-all font-mono text-[11px] text-slate-500">
                    Checksum: <span data-testid="backup-digest">{digest}</span>
                  </span>
                )}
              </p>
            )}
            <p className="text-xs text-slate-600" data-testid="loss-warning">
              {LOSS_WARNING}
            </p>
            <p className="text-xs text-slate-500">
              Keys set up {formatWhen(loadKeyset()?.createdAt ?? '')}. Recovery key id:{' '}
              <span data-testid="recovery-key-id">{loadKeyset()?.rkid}</span> (printed on your
              recovery sheet). {CREDENTIALS_NOTE}
            </p>
          </div>
        )}
        {error && (
          <p
            role="alert"
            data-testid="backup-error"
            className="rounded bg-red-50 px-2 py-1 text-sm text-red-700"
          >
            {error}
          </p>
        )}
      </section>

      {keysReady && settings && (
        <section className={card} data-testid="drive-section">
          <h3 className="text-base font-semibold">Automatic backup to Google Drive</h3>
          <p className="text-sm text-slate-700">
            Optional. While this computer is on and online, changes are sent every few minutes as
            encrypted pieces, and a full encrypted copy once a day. Google only ever sees locked
            files it cannot read, and this app can see only the files it creates itself. When the
            internet is down, nothing is lost: it catches up when it returns.
          </p>
          {!driveOn ? (
            showConnect ? (
              <DriveConnect
                initialClientId={settings.drive.clientId}
                onConnected={() =>
                  void guarded(async () => {
                    await setSetting('backup.drive.enabled', true);
                    setShowConnect(false);
                    await reload();
                    publishBackupStatus({ changed: Date.now() });
                  })
                }
              />
            ) : (
              <button
                type="button"
                data-testid="drive-connect-open"
                onClick={() => setShowConnect(true)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium"
              >
                Connect Google Drive…
              </button>
            )
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-emerald-800" data-testid="drive-connected">
                Google Drive is connected.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="drive-enabled"
                  checked={settings.drive.enabled}
                  onChange={(e) =>
                    void guarded(() => setSetting('backup.drive.enabled', e.target.checked))
                  }
                />
                Back up to Google Drive automatically
              </label>
              <p className="text-sm text-slate-700" data-testid="drive-status">
                {status.driveRunning
                  ? 'Uploading…'
                  : status.driveError
                    ? `Last attempt failed: ${status.driveError}. It will try again.`
                    : status.driveLastOkMs
                      ? `Last upload ${ago(new Date(status.driveLastOkMs).toISOString())}`
                      : 'Nothing uploaded yet'}
                {status.drivePending
                  ? ` · ${String(status.drivePending)} changes waiting to upload`
                  : ''}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  data-testid="drive-backup-now"
                  disabled={busy}
                  onClick={() =>
                    void guarded(async () => {
                      await runDriveBackup(settings.drive, 'snapshot');
                      await reload();
                      onChanged();
                      setNote('Backed up to Google Drive.');
                    })
                  }
                  className="rounded-lg bg-teal-700 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                >
                  Back up to Drive now
                </button>
                <button
                  type="button"
                  data-testid="drive-disconnect"
                  onClick={() => {
                    clearDriveLink();
                    void guarded(async () => {
                      await setSetting('backup.drive.enabled', false);
                      publishBackupStatus({ changed: Date.now(), driveError: null });
                    });
                  }}
                  className="text-sm text-red-700 underline"
                >
                  Disconnect
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {settings && (
        <section className={card}>
          <h3 className="text-base font-semibold">Reminders</h3>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Warn me when the last backup is older than
            <input
              type="number"
              min={6}
              max={1440}
              data-testid="overdue-hours"
              defaultValue={settings.overdueAfterHours}
              key={settings.overdueAfterHours}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (
                  Number.isInteger(v) &&
                  v >= 6 &&
                  v <= 1440 &&
                  v !== settings.overdueAfterHours
                ) {
                  void guarded(() => setSetting('backup.overdueAfterHours', v));
                }
              }}
              className={`${field} w-24`}
            />
            hours
          </label>
          <p className="text-xs text-slate-500">
            The warning appears in Alerts (and by e-mail if you set that up) and clears when a
            backup is made.
          </p>
        </section>
      )}

      <section className={card}>
        <h3 className="text-base font-semibold">Restore from a backup</h3>
        {restoring ? (
          <RestoreWizard
            mode="replace"
            defaultClientId={settings?.drive.clientId ?? ''}
            onCancel={() => setRestoring(false)}
          />
        ) : (
          <>
            <p className="text-sm text-slate-700">
              To set up a new computer, install the app and choose &ldquo;Restore from a
              backup&rdquo; on its first screen. To replace the data on THIS computer, use the
              button below.
            </p>
            <button
              type="button"
              data-testid="restore-open"
              onClick={() => setRestoring(true)}
              className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-800"
            >
              Replace this computer&rsquo;s data from a backup…
            </button>
          </>
        )}
      </section>
      <SpeedCheck />
    </div>
  );
}

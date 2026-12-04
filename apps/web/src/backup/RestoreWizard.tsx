import { parseRecoveryKey, type BackupCredential, type RestoreResult } from '@dawa/backup';
import { useState } from 'react';
import { isDriveConnected, restoreFromFileBytes, restoreFromGoogleDrive } from './actions.js';
import { DriveConnect } from './DriveConnect.js';
import { CREDENTIALS_NOTE, describeBackupError, LOSS_WARNING } from './wording.js';

type Source = 'file' | 'drive';
type Secret = 'passphrase' | 'recovery';

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString('en-GB', { timeZone: 'Africa/Kampala', hour12: false });
}

/**
 * "Restore from file" / "Restore from Google Drive" (PLAN §3.4 restore flow). Used on a fresh
 * install (nothing to lose) and, with a typed confirmation, over a pharmacy that already has
 * data. The restore itself is one atomic, verified replacement (`replaceDatabase`): a wrong key, a
 * damaged file or a failed check leaves the data exactly as it was.
 */
export function RestoreWizard({
  mode,
  defaultClientId = '',
  onCancel,
}: {
  mode: 'fresh' | 'replace';
  defaultClientId?: string;
  onCancel?: () => void;
}) {
  const [seconds, setSeconds] = useState('');
  const [source, setSource] = useState<Source>('file');
  const [secret, setSecret] = useState<Secret>('passphrase');
  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [words, setWords] = useState('');
  const [typed, setTyped] = useState('');
  const [driveReady, setDriveReady] = useState(isDriveConnected());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<(RestoreResult & { snapshotName?: string }) | null>(null);
  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';

  const credentialOrNull = (): BackupCredential | null => {
    try {
      if (secret === 'passphrase') {
        if (passphrase === '') throw new Error('Enter your backup passphrase');
        return { passphrase };
      }
      return { recoveryKey: parseRecoveryKey(words) };
    } catch (err) {
      setError(describeBackupError(err));
      return null;
    }
  };

  const run = async () => {
    setError(null);
    if (mode === 'replace' && typed.trim().toUpperCase() !== 'RESTORE') {
      setError('Type RESTORE to confirm that this pharmacy’s current data will be replaced');
      return;
    }
    if (source === 'file' && !file) {
      setError('Choose the backup file (.dawabak)');
      return;
    }
    const credential = credentialOrNull();
    if (!credential) return;
    setBusy(true);
    const t0 = performance.now();
    try {
      const result =
        source === 'file' && file
          ? await restoreFromFileBytes(new Uint8Array(await file.arrayBuffer()), credential)
          : await restoreFromGoogleDrive(credential);
      setDone(result);
      setSeconds(((performance.now() - t0) / 1000).toFixed(1));
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="space-y-3" data-testid="restore-done">
        <h3 className="text-base font-semibold text-emerald-800">Restore complete</h3>
        <p className="text-sm text-slate-700">
          Restored <strong data-testid="restore-op-count">{done.meta.opCount}</strong> records from
          the backup made on {formatWhen(done.meta.createdAt)} in {seconds} s. The data was checked
          after it was loaded: its checksum and the ledger&rsquo;s hash chain both match the backup.
        </p>
        <p className="break-all font-mono text-[11px] text-slate-500">
          Backup checksum: <span data-testid="restore-digest">{done.meta.contentDigest}</span>
        </p>
        {done.segments && (
          <p className="text-sm text-slate-700" data-testid="restore-segments">
            {done.segments.opsInserted} newer changes were added from Google Drive
            {done.segments.stoppedAt
              ? `, but some later ones were missing from Drive (stopped at ${done.segments.stoppedAt}).`
              : '.'}
          </p>
        )}
        {done.erasureWarning && (
          <p
            role="alert"
            className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-900"
            data-testid="restore-erasure-warning"
          >
            {done.erasureWarning}
          </p>
        )}
        {done.reappliedErasures.length > 0 && (
          <p
            className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"
            data-testid="restore-erasures"
          >
            {String(done.reappliedErasures.length)} patient
            {done.reappliedErasures.length === 1 ? '' : 's'} erased on this computer after this
            backup {done.reappliedErasures.length === 1 ? 'was' : 'were'} erased again, so their
            details did not come back: {done.reappliedErasures.join(', ')}.
          </p>
        )}
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {CREDENTIALS_NOTE}
        </p>
        <button
          type="button"
          data-testid="restore-continue"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white"
        >
          Continue: set the owner&rsquo;s PIN and password
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="restore-wizard">
      <h3 className="text-base font-semibold">
        {mode === 'fresh'
          ? 'Restore this pharmacy from a backup'
          : 'Replace all data from a backup'}
      </h3>
      {mode === 'replace' && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900"
        >
          This replaces EVERYTHING on this computer (sales, stock, customers, users) with the
          backup. Anything done since the backup is lost, and everyone&rsquo;s PIN and password is
          cleared (backups never hold them): you will set the owner&rsquo;s again straight after.
          Make a backup of the current data first if you may need it.
        </p>
      )}
      <p
        className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700"
        data-testid="restore-erasure-note"
      >
        Patients you erased on this computer stay erased: if the backup still holds one, it is
        erased again straight after the restore and listed here. An erasure made on another computer
        cannot be known here.
      </p>
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Where is the backup?</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="restore-source"
            data-testid="restore-source-file"
            checked={source === 'file'}
            onChange={() => setSource('file')}
          />
          A backup file (.dawabak): from a USB drive or this computer
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="restore-source"
            data-testid="restore-source-drive"
            checked={source === 'drive'}
            onChange={() => setSource('drive')}
          />
          Google Drive (needs internet)
        </label>
      </fieldset>

      {source === 'file' ? (
        <label className="block text-sm">
          Backup file
          <input
            type="file"
            accept=".dawabak"
            data-testid="restore-file-input"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className={field}
          />
        </label>
      ) : driveReady ? (
        <p className="text-sm text-emerald-800" data-testid="restore-drive-connected">
          Google Drive is connected. The newest backup in it will be used.
        </p>
      ) : (
        <DriveConnect initialClientId={defaultClientId} onConnected={() => setDriveReady(true)} />
      )}

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Unlock it with</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="restore-secret"
            data-testid="restore-secret-passphrase"
            checked={secret === 'passphrase'}
            onChange={() => setSecret('passphrase')}
          />
          My backup passphrase
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="restore-secret"
            data-testid="restore-secret-recovery"
            checked={secret === 'recovery'}
            onChange={() => setSecret('recovery')}
          />
          My 24-word recovery key (if I forgot the passphrase)
        </label>
        {secret === 'passphrase' ? (
          <input
            type="password"
            data-testid="restore-pass"
            autoComplete="off"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            className={field}
          />
        ) : (
          <textarea
            data-testid="restore-words"
            rows={4}
            value={words}
            onChange={(e) => setWords(e.target.value)}
            placeholder="Type or paste the 24 words (or the QR text)"
            className={field}
          />
        )}
      </fieldset>

      <p className="text-xs text-slate-600" data-testid="loss-warning">
        {LOSS_WARNING}
      </p>

      {mode === 'replace' && (
        <label className="block text-sm">
          Type <strong>RESTORE</strong> to confirm
          <input
            data-testid="restore-confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className={field}
          />
        </label>
      )}

      {error && (
        <p
          role="alert"
          data-testid="restore-error"
          className="rounded bg-red-50 px-2 py-1 text-sm text-red-700"
        >
          {error}
        </p>
      )}
      <div className="flex items-center gap-3">
        <button
          type="button"
          data-testid="restore-run"
          disabled={busy}
          onClick={() => void run()}
          className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Restoring… please do not close this window' : 'Restore'}
        </button>
        {onCancel && !busy && (
          <button
            type="button"
            data-testid="restore-cancel"
            onClick={onCancel}
            className="text-sm text-teal-700 underline"
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

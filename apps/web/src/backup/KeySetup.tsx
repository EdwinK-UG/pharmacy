import { passphraseProblem } from '@dawa/backup';
import { useState } from 'react';
import { setUpBackupKeys } from './actions.js';
import { RecoveryKeySheet } from './RecoveryKeySheet.js';
import { CREDENTIALS_NOTE, describeBackupError, LOSS_WARNING } from './wording.js';
import { useTenantIdentity } from '../tenant.js';

/** Set-up: choose a passphrase, then print the recovery key. Backups are impossible until done. */
export function KeySetup({ onDone }: { onDone: () => void }) {
  const tenant = useTenantIdentity();
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ words: string[]; qr: string; rkid: string } | null>(null);

  if (made) {
    return (
      <RecoveryKeySheet
        words={made.words}
        qrText={made.qr}
        rkid={made.rkid}
        pharmacyName={tenant.tradingName}
        onConfirmed={onDone}
      />
    );
  }

  const submit = async () => {
    setError(null);
    const problem =
      passphraseProblem(pass) ?? (pass === pass2 ? null : 'The two passphrases do not match');
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      const k = await setUpBackupKeys(pass);
      setMade({ words: k.recoveryWords, qr: k.recoveryQrText, rkid: k.rkid });
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';
  return (
    <div className="space-y-3" data-testid="key-setup">
      <h3 className="text-base font-semibold">Set up encrypted backups</h3>
      <p className="text-sm text-slate-700">
        Your backups are locked with a passphrase that only you know. Choose something you can
        remember but others cannot guess, such as four ordinary words.
      </p>
      <div
        role="note"
        className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
        data-testid="loss-warning"
      >
        {LOSS_WARNING} You will be given a printed recovery key as a second way in.
      </div>
      <label className="block text-sm">
        Backup passphrase
        <input
          type="password"
          data-testid="bk-pass"
          autoComplete="new-password"
          value={pass}
          onChange={(e) => setPass(e.target.value)}
          className={field}
        />
      </label>
      <label className="block text-sm">
        Type it again
        <input
          type="password"
          data-testid="bk-pass2"
          autoComplete="new-password"
          value={pass2}
          onChange={(e) => setPass2(e.target.value)}
          className={field}
        />
      </label>
      <p className="text-xs text-slate-500">{CREDENTIALS_NOTE}</p>
      {error && (
        <p
          role="alert"
          data-testid="bk-error"
          className="rounded bg-red-50 px-2 py-1 text-sm text-red-700"
        >
          {error}
        </p>
      )}
      <button
        type="button"
        data-testid="bk-create-keys"
        disabled={busy}
        onClick={() => void submit()}
        className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
      >
        {busy ? 'Creating keys (a few seconds)…' : 'Create backup keys'}
      </button>
    </div>
  );
}

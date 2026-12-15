import {
  passwordProblem,
  pinProblemFor,
  buildCredentialPayload,
  makeSigningKey,
  type AuthService,
  type SignInUser,
} from '@dawa/core';
import { parseRecoveryKey, unlockKeyring, type BackupKeyring } from '@dawa/backup';
import { useState } from 'react';
import { changePinHere } from '../auth/device-pins.js';
import { signerFor } from '../auth/signing.js';
import { hashCosts } from '../auth/storage.js';
import { getAppLedger } from '../db/client.js';
import { BrandMark } from '../brand/BrandMark.js';
import { finishRestoreRecords } from './actions.js';
import { saveKeyset } from './keystore.js';
import { CREDENTIALS_NOTE, describeBackupError, LOSS_WARNING } from './wording.js';

/**
 * Shown right after a restore, before anyone can sign in (ADR-011 §5). A backup never contains
 * PINs or passwords, so nobody can sign in yet. The person who holds the backup passphrase or
 * recovery key is, by that fact, the owner: they prove it once more, choose which owner account
 * they are, and set its PIN and password. The ordinary `user.credential_set` command does the
 * rest, so it is in the ledger and the audit trail like any credential change.
 */
export function RestoreCredentialsScreen({
  owners,
  keyCheck,
  keyring,
  onDone,
}: {
  owners: readonly SignInUser[];
  keyCheck: string | null;
  /** The non-secret key wraps the restore recorded in the ledger. */
  keyring: unknown;
  service: AuthService;
  /** `signingSecret`: the owner's new signing key, unlocked (ADR-035). */
  onDone: (userId: string, pin: string, signingSecret: string) => Promise<void>;
}) {
  const [proof, setProof] = useState<'passphrase' | 'recovery'>('passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [words, setWords] = useState('');
  const [proved, setProved] = useState(false);
  const [ownerId, setOwnerId] = useState(owners[0]?.id ?? '');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';

  const prove = async () => {
    setError(null);
    setBusy(true);
    try {
      // The proof needs nothing from this PC's local storage: the key wraps are in the ledger.
      const credential =
        proof === 'passphrase' ? { passphrase } : { recoveryKey: parseRecoveryKey(words) };
      const { keyCheck: check, keyset } = await unlockKeyring(keyring as BackupKeyring, credential);
      // The ledger's record is what a swapped or missing local keyset cannot forge.
      if (keyCheck !== null && check !== keyCheck) {
        throw new Error('That key does not match the backup that was restored here');
      }
      // This PC keeps making backups under the same keys, and an interrupted restore is finished.
      saveKeyset(keyset);
      await finishRestoreRecords();
      setProved(true);
      setPassphrase('');
      setWords('');
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setError(null);
    const problem =
      (ownerId ? null : 'Choose which owner you are') ??
      pinProblemFor(pin, 'owner') ??
      (pin === pin2 ? null : 'The two PINs do not match') ??
      passwordProblem(password) ??
      (password === password2 ? null : 'The two passwords do not match');
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      const { bus, deviceId } = await getAppLedger();
      const at = new Date().toISOString();
      // A backup carries no signing key either: the owner gets a new one, signed by itself. Every
      // till lists that it was replaced after a restore on this one (ADR-035).
      const costs = hashCosts();
      const key = await makeSigningKey(password, costs?.password);
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: ownerId,
        signOp: signerFor(key.secretKey),
      };
      await bus.dispatch(
        {
          type: 'user.credential_set',
          payload: {
            ...(await buildCredentialPayload(ownerId, 'password', password, at, costs)),
            signingKey: key.record,
          },
        },
        ctx,
      );
      await changePinHere(ownerId, pin, ctx);
      await onDone(ownerId, pin, key.secretKey);
    } catch (err) {
      setError(describeBackupError(err));
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <div
        data-testid="restore-credentials"
        className="w-full max-w-xl space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
      >
        <div className="text-teal-800">
          <BrandMark />
        </div>
        <h2 className="text-lg font-semibold">
          Your data is back. Now set the owner&rsquo;s sign-in.
        </h2>
        <p className="text-sm text-slate-700">{CREDENTIALS_NOTE}</p>

        {!proved ? (
          <div className="space-y-3">
            <p className="text-sm text-slate-700">
              To show you are the owner, enter the backup passphrase or the recovery key you used to
              restore.
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="rc-proof"
                data-testid="rc-proof-passphrase"
                checked={proof === 'passphrase'}
                onChange={() => setProof('passphrase')}
              />
              Backup passphrase
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="rc-proof"
                data-testid="rc-proof-recovery"
                checked={proof === 'recovery'}
                onChange={() => setProof('recovery')}
              />
              24-word recovery key
            </label>
            {proof === 'passphrase' ? (
              <input
                type="password"
                data-testid="rc-pass"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                className={field}
              />
            ) : (
              <textarea
                data-testid="rc-words"
                rows={3}
                value={words}
                onChange={(e) => setWords(e.target.value)}
                className={field}
              />
            )}
            <p className="text-xs text-slate-500">{LOSS_WARNING}</p>
            <button
              type="button"
              data-testid="rc-prove"
              disabled={busy}
              onClick={() => void prove()}
              className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {busy ? 'Checking…' : 'Continue'}
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {owners.length > 1 && (
              <label className="block text-sm">
                Which owner are you?
                <select
                  data-testid="rc-owner"
                  value={ownerId}
                  onChange={(e) => setOwnerId(e.target.value)}
                  className={field}
                >
                  {owners.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {owners.length === 1 && (
              <p className="text-sm">
                Owner: <strong>{owners[0]?.displayName}</strong>
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm">
                New password
                <input
                  type="password"
                  data-testid="rc-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={field}
                />
              </label>
              <label className="block text-sm">
                Password again
                <input
                  type="password"
                  data-testid="rc-password2"
                  value={password2}
                  onChange={(e) => setPassword2(e.target.value)}
                  className={field}
                />
              </label>
              <label className="block text-sm">
                New PIN (6 digits)
                <input
                  type="password"
                  inputMode="numeric"
                  data-testid="rc-pin"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  className={field}
                />
              </label>
              <label className="block text-sm">
                PIN again
                <input
                  type="password"
                  inputMode="numeric"
                  data-testid="rc-pin2"
                  value={pin2}
                  onChange={(e) => setPin2(e.target.value)}
                  className={field}
                />
              </label>
            </div>
            <button
              type="button"
              data-testid="rc-save"
              disabled={busy}
              onClick={() => void save()}
              className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {busy ? 'Saving…' : 'Save and sign in'}
            </button>
          </div>
        )}
        {error && (
          <p
            role="alert"
            data-testid="rc-error"
            className="rounded bg-red-50 px-2 py-1 text-sm text-red-700"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

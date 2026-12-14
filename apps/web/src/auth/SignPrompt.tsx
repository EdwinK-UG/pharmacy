import type { AuthService } from '@dawa/core';
import { useEffect, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { heldSigningSecret } from './owner-confirm.js';
import { confirmPassword } from './signing.js';

/**
 * Asks for the password of the person making a change to users, roles or settings, when their
 * signing key is not unlocked yet (auth/signing.ts). Resolves with the unlocked key, or null.
 */
export function SignPrompt({
  userId,
  service,
  onDone,
}: {
  userId: string;
  service: AuthService;
  onDone: (secret: string | null) => void;
}) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDone(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDone]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await confirmPassword(service, getAppLedger, userId, pw);
    setPw('');
    setBusy(false);
    if (!res.ok) {
      setError(
        res.reason === 'locked'
          ? 'Too many wrong tries. Wait a moment.'
          : res.reason === 'no_credential'
            ? 'Set a password for your account first (Users, My account).'
            : 'Wrong password.',
      );
      return;
    }
    const secret = heldSigningSecret(userId);
    if (!secret) {
      setError(
        'Your password is right, but it does not open your signing key. If your password was ' +
          'changed on a till that is not updated, update that till, then set your password again.',
      );
      return;
    }
    onDone(secret);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Type your password"
      data-testid="sign-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="w-full max-w-sm space-y-3 rounded-xl bg-white p-6 shadow-xl"
      >
        <h3 className="text-base font-semibold text-slate-900">Type your password</h3>
        <p className="text-xs text-slate-600">
          Changes to users, roles and settings need your password.
        </p>
        <input
          ref={inputRef}
          data-testid="sign-password"
          type="password"
          autoComplete="current-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          placeholder="Password"
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        {error && (
          <div role="alert" className="text-sm text-red-700">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            data-testid="sign-cancel"
            onClick={() => onDone(null)}
            className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="sign-submit"
            disabled={busy || pw.length === 0}
            className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white disabled:opacity-50"
          >
            Make the change
          </button>
        </div>
      </form>
    </div>
  );
}

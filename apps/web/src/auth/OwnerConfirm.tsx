import type { Permission } from '@dawa/core';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAuth } from './context.js';
import { getAppLedger } from '../db/client.js';
import { isOwnerConfirmed, OWNER_CONFIRM_MS, subscribeOwnerConfirm } from './owner-confirm.js';
import { confirmPassword } from './signing.js';

/**
 * Shows `children` once the signed-in user has typed their password (owner-confirm.ts). A user
 * without `permission` sees `children` as they are: the screen shows its own "only the owner"
 * message, and the command layer checks again.
 */
export function OwnerConfirm({
  permission,
  what,
  children,
  hiddenUntilConfirmed = false,
}: {
  /** The screen asks only people who hold this permission (or any of these). */
  permission: Permission | readonly Permission[];
  /** What the password opens, in a few words: "backups", "devices". */
  what: string;
  children: ReactNode;
  /** Show nothing (not a second password box) until the password is typed elsewhere on screen. */
  hiddenUntilConfirmed?: boolean;
}) {
  const { can, user, service } = useAuth();
  const [, setTick] = useState(0);
  const confirmedNow = () => isOwnerConfirmed(user?.id);
  useSyncExternalStore(subscribeOwnerConfirm, confirmedNow, confirmedNow);
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Close the screens again when the confirmation runs out while one is open.
  useEffect(() => {
    if (!user || !isOwnerConfirmed(user.id)) return;
    const t = setTimeout(() => setTick((n) => n + 1), OWNER_CONFIRM_MS);
    return () => clearTimeout(t);
  }, [user]);

  const held = (typeof permission === 'string' ? [permission] : permission).some((p) => can(p));
  // Only people with a password are asked (every owner has one); someone the owner gave the right
  // to without a password keeps using their PIN, as before.
  if (!user || !held || !user.hasPassword || isOwnerConfirmed(user.id)) return <>{children}</>;
  if (hiddenUntilConfirmed) return null;

  const submit = async () => {
    setBusy(true);
    // Also unlocks (or makes) the signing key for this person's changes (auth/signing.ts).
    const res = await confirmPassword(service, getAppLedger, user.id, pw);
    setPw('');
    setBusy(false);
    if (res.ok) {
      setError(null);
    } else if (res.reason === 'locked') {
      setError('Too many wrong tries. Wait a moment.');
    } else if (res.reason === 'no_credential') {
      setError('Set a password for your account first (Users, My account).');
    } else {
      setError('Wrong password.');
    }
  };

  return (
    <form
      data-testid="owner-confirm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="max-w-sm space-y-2"
    >
      <p className="text-sm text-fg-2">Enter your password to open {what}.</p>
      <div className="flex gap-2">
        <input
          data-testid="owner-confirm-password"
          type="password"
          autoComplete="current-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          placeholder="Password"
          className="rounded border border-slate-300 px-2 py-1.5 text-sm"
        />
        <button
          type="submit"
          data-testid="owner-confirm-submit"
          disabled={busy || pw.length === 0}
          className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white disabled:opacity-50"
        >
          Open
        </button>
      </div>
      {error && (
        <div role="alert" className="text-sm text-red-700">
          {error}
        </div>
      )}
    </form>
  );
}

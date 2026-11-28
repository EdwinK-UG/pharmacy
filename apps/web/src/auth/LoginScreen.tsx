import { ROLE_LABELS, type AuthService, type SignInUser, type VerifyResult } from '@dawa/core';
import { useEffect, useRef, useState } from 'react';
import { getActiveTenantIdentity } from '../tenant.js';

function describeFailure(res: Extract<VerifyResult, { ok: false }>): string {
  switch (res.reason) {
    case 'locked': {
      const s = Math.ceil((res.retryAfterMs ?? 0) / 1000);
      return `Too many wrong PINs. Try again in ${String(s)} second${s === 1 ? '' : 's'}.`;
    }
    case 'wrong':
      return res.attemptsLeft !== undefined
        ? `Wrong PIN. ${String(res.attemptsLeft)} ${res.attemptsLeft === 1 ? 'try' : 'tries'} left before a short lock.`
        : 'Wrong PIN.';
    case 'inactive':
      return 'This user no longer has access.';
    case 'no_credential':
      return 'This user has no PIN yet. Ask the owner to set one.';
    default:
      return 'Could not sign in.';
  }
}

/**
 * Who is at the till? Pick a name, tap the PIN. Also the lock screen: after inactivity the till
 * covers the app with this, and the cart behind it is untouched (PLAN §13, §2.1).
 */
export function LoginScreen({
  service,
  lockedUser,
  onSignIn,
  overlay,
}: {
  service: AuthService;
  lockedUser: SignInUser | null;
  onSignIn: (userId: string, pin: string) => Promise<VerifyResult>;
  overlay: boolean;
}) {
  const tenant = getActiveTenantIdentity();
  const [users, setUsers] = useState<SignInUser[]>([]);
  const [selected, setSelected] = useState<string | null>(lockedUser?.id ?? null);
  const [pin, setPin] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void service.listUsers({ activeOnly: true }).then((u) => setUsers(u.filter((x) => x.hasPin)));
  }, [service]);

  useEffect(() => {
    setSelected(lockedUser?.id ?? null);
    setPin('');
    setMessage(null);
  }, [lockedUser]);

  useEffect(() => {
    if (selected) pinRef.current?.focus();
  }, [selected]);

  const submit = async () => {
    if (!selected || pin.length < 4 || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await onSignIn(selected, pin);
      if (!res.ok) {
        setMessage(describeFailure(res));
        setPin('');
      }
    } finally {
      setBusy(false);
    }
  };

  const chosen = users.find((u) => u.id === selected) ?? null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={overlay ? 'Till locked' : 'Sign in'}
      data-testid={overlay ? 'lock-screen' : 'login-screen'}
      // The app behind must not see key presses meant for the PIN box (F9 must not tender).
      onKeyDown={(e) => e.stopPropagation()}
      className="fixed inset-0 z-[100] grid place-items-center bg-slate-900 p-4 text-slate-900"
    >
      <div className="w-full max-w-md space-y-4 rounded-xl bg-white p-6 shadow-xl">
        <div>
          <h1 className="text-lg font-semibold">{tenant.tradingName}</h1>
          <p className="text-xs text-slate-500">
            {overlay ? 'The till is locked.' : 'Who is at the till?'}
          </p>
        </div>
        <ul className="grid grid-cols-2 gap-2" data-testid="login-users">
          {users.map((u) => (
            <li key={u.id}>
              <button
                type="button"
                data-testid={`login-user-${u.displayName}`}
                aria-pressed={selected === u.id}
                onClick={() => {
                  setSelected(u.id);
                  setPin('');
                  setMessage(null);
                }}
                className={`w-full rounded-lg border px-3 py-2 text-left text-sm ${
                  selected === u.id
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-300 bg-white hover:bg-slate-50'
                }`}
              >
                <span className="block font-medium">{u.displayName}</span>
                <span className="block text-xs opacity-70">{ROLE_LABELS[u.role]}</span>
              </button>
            </li>
          ))}
        </ul>
        {chosen && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="space-y-2"
          >
            <label className="block text-xs font-medium text-slate-700">
              PIN for {chosen.displayName}
              <input
                ref={pinRef}
                data-testid="login-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-center font-mono text-lg tracking-widest"
              />
            </label>
            <button
              type="submit"
              data-testid="login-submit"
              disabled={busy || pin.length < 4}
              className="w-full rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-40"
            >
              Sign in
            </button>
          </form>
        )}
        {message && (
          <div role="alert" data-testid="login-error" className="text-sm text-red-700">
            {message}
          </div>
        )}
      </div>
    </div>
  );
}

import { perfMark } from '../perf-marks.js';
import { PoweredBy } from '../components/PoweredBy.js';
import { Button, GlassPanel } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import {
  ROLE_LABELS,
  type AuthService,
  type RolePermissionTable,
  type SignInUser,
  type VerifyResult,
} from '@dawa/core';
import { pinHelpersFor } from './pin-helpers.js';
import { useEffect, useRef, useState } from 'react';
import { useTenantIdentity } from '../tenant.js';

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

function describeSetFailure(res: Extract<VerifyResult, { ok: false }>): string {
  switch (res.reason) {
    case 'bad_pin':
      return res.message ?? 'That PIN cannot be used.';
    case 'wrong':
      return 'Wrong password.';
    case 'locked': {
      const s = Math.ceil((res.retryAfterMs ?? 0) / 1000);
      return `Too many wrong tries. Try again in ${String(s)} second${s === 1 ? '' : 's'}.`;
    }
    case 'cannot_approve':
      return 'That person cannot set PINs.';
    case 'no_credential':
      return 'That person has no password on this till.';
    case 'has_pin':
      return 'There is already a PIN on this till. Sign in with it.';
    case 'inactive':
      return 'This user no longer has access.';
    default:
      return 'Could not set the PIN.';
  }
}

export interface SetPinHereInput {
  userId: string;
  helperId: string;
  password: string;
  pin: string;
}

/**
 * Who is at the till? Pick a name, tap the PIN. Also the lock screen: after inactivity the till
 * covers the app with this, and the cart behind it is untouched (PLAN §13, §2.1).
 */
export function LoginScreen({
  service,
  lockedUser,
  onSignIn,
  onSetPinHere,
  overlay,
}: {
  service: AuthService;
  lockedUser: SignInUser | null;
  onSignIn: (userId: string, pin: string) => Promise<VerifyResult>;
  /** Someone with no PIN on this till sets one (PINs are kept on each till). */
  onSetPinHere: (input: SetPinHereInput) => Promise<VerifyResult>;
  overlay: boolean;
}) {
  const tenant = useTenantIdentity();
  const [users, setUsers] = useState<SignInUser[]>([]);
  const [selected, setSelected] = useState<string | null>(lockedUser?.id ?? null);
  const [pin, setPin] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [roleTable, setRoleTable] = useState<RolePermissionTable | null>(null);
  const [here, setHere] = useState({ helperId: '', password: '', pin: '', pin2: '' });
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void service.roleTable().then(setRoleTable);
    void service.listUsers({ activeOnly: true }).then((u) => {
      setUsers(u);
      // The names are about to be on screen: the sign-in screen is usable (start-up timing, PERF1).
      requestAnimationFrame(() => perfMark('login-ready'));
    });
  }, [service]);

  useEffect(() => {
    setSelected(lockedUser?.id ?? null);
    setPin('');
    setMessage(null);
  }, [lockedUser]);

  useEffect(() => {
    if (selected) pinRef.current?.focus();
    setHere({ helperId: '', password: '', pin: '', pin2: '' });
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
  const helpers = chosen && !chosen.hasPin ? pinHelpersFor(chosen, users, roleTable) : [];
  const helperId = here.helperId || helpers[0]?.id || '';

  const setPinHere = async () => {
    if (!chosen || busy) return;
    if (!helperId) return setMessage('Ask the owner to set your PIN on this till.');
    if (here.pin !== here.pin2) return setMessage('The two PINs do not match.');
    setBusy(true);
    setMessage(null);
    try {
      const res = await onSetPinHere({
        userId: chosen.id,
        helperId,
        password: here.password,
        pin: here.pin,
      });
      if (!res.ok) {
        setMessage(describeSetFailure(res));
        setHere((h) => ({ ...h, password: '' }));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={overlay ? 'Till locked' : 'Sign in'}
      data-testid={overlay ? 'lock-screen' : 'login-screen'}
      // The app behind must not see key presses meant for the PIN box (F9 must not tender).
      onKeyDown={(e) => e.stopPropagation()}
      // Never on paper: a locked till prints a blank page (index.css, @media print).
      className="ds-fullscreen print-never text-fg-1"
    >
      <GlassPanel level={3} className="w-full max-w-md space-y-5 p-6">
        <div className="flex items-center gap-3">
          <span className="ds-logo-tile" aria-hidden="true">
            <Icon name={overlay ? 'lock' : 'cross'} size={20} />
          </span>
          <div>
            <h1 className="text-xl font-bold">{tenant.tradingName}</h1>
            <p className="text-sm text-fg-3">
              {overlay ? 'The till is locked.' : 'Who is at the till?'}
            </p>
          </div>
        </div>
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="login-users">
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
                data-selected={selected === u.id ? 'true' : 'false'}
                className="ds-user-tile"
              >
                <span className="ds-avatar" aria-hidden="true">
                  {u.displayName.trim().charAt(0).toUpperCase()}
                </span>
                <span className="min-w-0">
                  <span className="block truncate font-semibold">{u.displayName}</span>
                  <span className="block text-xs text-fg-3">{ROLE_LABELS[u.role]}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {chosen && !chosen.hasPin && (
          <form
            data-testid="login-here"
            onSubmit={(e) => {
              e.preventDefault();
              void setPinHere();
            }}
            className="space-y-2"
          >
            <p className="text-sm text-fg-2">
              {chosen.displayName} has no PIN on this till yet. Set one now.
            </p>
            {helpers.length > 1 && (
              <label className="ds-field-label">
                Password of
                <select
                  data-testid="login-here-helper"
                  value={helperId}
                  onChange={(e) => setHere((h) => ({ ...h, helperId: e.target.value }))}
                  className="ds-input mt-1"
                >
                  {helpers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {helpers.length === 0 ? (
              <p className="text-sm text-fg-2">Ask the owner to set your PIN on this till.</p>
            ) : (
              <>
                <label className="ds-field-label">
                  {helpers.length === 1
                    ? `Password of ${helpers[0]?.displayName ?? ''}`
                    : 'Password'}
                  <input
                    data-testid="login-here-password"
                    type="password"
                    autoComplete="off"
                    value={here.password}
                    onChange={(e) => setHere((h) => ({ ...h, password: e.target.value }))}
                    className="ds-input mt-1"
                  />
                </label>
                {(
                  [
                    ['login-here-pin', 'New PIN', 'pin'],
                    ['login-here-pin2', 'Repeat new PIN', 'pin2'],
                  ] as const
                ).map(([id, label, key]) => (
                  <label key={id} className="ds-field-label">
                    {label}
                    <input
                      data-testid={id}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={6}
                      value={here[key]}
                      onChange={(e) =>
                        setHere((h) => ({ ...h, [key]: e.target.value.replace(/\D/g, '') }))
                      }
                      className="ds-input mt-1 text-center font-mono text-2xl tracking-[0.5em]"
                    />
                  </label>
                ))}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  data-testid="login-here-submit"
                  disabled={busy || here.password === '' || here.pin.length < 4}
                >
                  Set PIN and sign in
                </Button>
              </>
            )}
          </form>
        )}
        {chosen?.hasPin && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="space-y-2"
          >
            <label className="ds-field-label">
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
                className="ds-input mt-1 text-center font-mono text-2xl tracking-[0.5em]"
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="w-full"
              data-testid="login-submit"
              disabled={busy || pin.length < 4}
            >
              Sign in
            </Button>
          </form>
        )}
        {message && (
          <div
            role="alert"
            data-testid="login-error"
            className="text-sm font-medium text-st-expired-ink"
          >
            {message}
          </div>
        )}
        <PoweredBy />
      </GlassPanel>
    </div>
  );
}

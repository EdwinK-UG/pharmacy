import { passwordProblem, pinProblem } from '@dawa/core';
import { useState } from 'react';
import { getActiveTenantIdentity } from '../tenant.js';

/**
 * First run on a fresh ledger: create the owner. Nothing else can happen until an owner exists,
 * so a till can never be left without an administrator (PLAN §13).
 */
export function FirstRunSetup({
  onCreate,
}: {
  onCreate: (input: {
    name: string;
    password: string;
    pin: string;
    initials: string;
  }) => Promise<void>;
}) {
  const tenant = getActiveTenantIdentity();
  const [name, setName] = useState('');
  const [initials, setInitials] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    const problem =
      (name.trim() ? null : 'Enter the owner’s name') ??
      passwordProblem(password) ??
      (password === password2 ? null : 'The two passwords do not match') ??
      pinProblem(pin) ??
      (pin === pin2 ? null : 'The two PINs do not match');
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      await onCreate({ name: name.trim(), password, pin, initials: initials.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';
  return (
    <div className="min-h-screen grid place-items-center bg-slate-50 p-4">
      <form
        data-testid="first-run"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="w-full max-w-md space-y-3 rounded-xl border border-slate-200 bg-white p-6 shadow-sm"
      >
        <h1 className="text-lg font-semibold">Welcome to {tenant.tradingName}</h1>
        <p className="text-sm text-slate-600">
          Set up the owner account. The owner signs in with a PIN at the counter and uses the
          password for admin changes. Write them down and keep them safe: there is no reset service.
        </p>
        <label className="block text-xs font-medium text-slate-700">
          Owner name
          <input
            data-testid="fr-name"
            className={field}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="block text-xs font-medium text-slate-700">
          Initials for dispensing labels (optional)
          <input
            data-testid="fr-initials"
            className={field}
            maxLength={6}
            value={initials}
            onChange={(e) => setInitials(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs font-medium text-slate-700">
            Password (8+ characters)
            <input
              data-testid="fr-password"
              type="password"
              className={field}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <label className="block text-xs font-medium text-slate-700">
            Repeat password
            <input
              data-testid="fr-password2"
              type="password"
              className={field}
              value={password2}
              onChange={(e) => setPassword2(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <label className="block text-xs font-medium text-slate-700">
            PIN (4 to 6 digits)
            <input
              data-testid="fr-pin"
              type="password"
              inputMode="numeric"
              className={field}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              autoComplete="off"
            />
          </label>
          <label className="block text-xs font-medium text-slate-700">
            Repeat PIN
            <input
              data-testid="fr-pin2"
              type="password"
              inputMode="numeric"
              className={field}
              value={pin2}
              onChange={(e) => setPin2(e.target.value.replace(/\D/g, '').slice(0, 6))}
              autoComplete="off"
            />
          </label>
        </div>
        {error && (
          <div role="alert" data-testid="fr-error" className="text-sm text-red-700">
            {error}
          </div>
        )}
        <button
          type="submit"
          data-testid="fr-submit"
          disabled={busy}
          className="w-full rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Creating…' : 'Create owner and start'}
        </button>
      </form>
    </div>
  );
}

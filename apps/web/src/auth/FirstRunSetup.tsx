import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { passwordProblem, pinProblemFor } from '@dawa/core';
import { useState } from 'react';
import { useTenantIdentity } from '../tenant.js';

const DEMO_OWNER = {
  name: 'Demo Owner',
  initials: 'DO',
  password: 'demo-owner-pass',
  pin: '123456',
} as const;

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
  const tenant = useTenantIdentity();
  // The public demo (S2) fills the form in, so a visitor reaches the sample data in one click. These
  // values exist only behind `__DAWA_DEMO__`: a real build starts empty.
  const demo = __DAWA_DEMO__ ? DEMO_OWNER : null;
  const [name, setName] = useState(demo?.name ?? '');
  const [initials, setInitials] = useState(demo?.initials ?? '');
  const [password, setPassword] = useState(demo?.password ?? '');
  const [password2, setPassword2] = useState(demo?.password ?? '');
  const [pin, setPin] = useState(demo?.pin ?? '');
  const [pin2, setPin2] = useState(demo?.pin ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    const problem =
      (name.trim() ? null : 'Enter the owner’s name') ??
      passwordProblem(password) ??
      (password === password2 ? null : 'The two passwords do not match') ??
      pinProblemFor(pin, 'owner') ??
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

  const field = 'ds-input';
  return (
    <div className="ds-fullscreen text-fg-1">
      <form
        data-testid="first-run"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="ds-glass w-full max-w-md space-y-3 p-6"
        data-level="3"
      >
        <span className="ds-logo-tile" aria-hidden="true">
          <Icon name="cross" size={20} />
        </span>
        <h1 className="text-2xl font-bold">Welcome to {tenant.tradingName}</h1>
        <p className="text-sm text-slate-600">
          Set up the owner account. The owner signs in with a PIN at the counter and uses the
          password for admin changes. Write them down and keep them safe: there is no reset service.
        </p>
        <label className="ds-field-label">
          Owner name
          <input
            data-testid="fr-name"
            className={field}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="ds-field-label">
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
          <label className="ds-field-label">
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
          <label className="ds-field-label">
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
          <label className="ds-field-label">
            PIN (6 digits)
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
          <label className="ds-field-label">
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
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full"
          data-testid="fr-submit"
          disabled={busy}
        >
          {busy ? 'Creating…' : 'Create owner and start'}
        </Button>
      </form>
    </div>
  );
}

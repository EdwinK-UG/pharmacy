import { ROLE_LABELS, type SignInUser } from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { useAuth } from './context.js';

interface OpenDuty {
  id: string;
  userId: string;
  name: string;
}

/**
 * Pharmacist-on-duty sign-in (owner setting `compliance.pharmacistOnDuty`). Shown only when the
 * owner has switched the rule on: with it off there is nothing to show and nothing is recorded.
 * A pharmacist signs in on duty with their own PIN; the command bus then lets POM sales through
 * on this till until they sign out.
 */
export function DutyControl() {
  const { dutyMode, user, service, context } = useAuth();
  const [open, setOpen] = useState<OpenDuty[]>([]);
  const [picking, setPicking] = useState(false);
  const [pharmacists, setPharmacists] = useState<SignInUser[]>([]);
  const [who, setWho] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { db, deviceId } = await getAppLedger();
    const rows = await db
      .selectFrom('duty_sessions')
      .innerJoin('users', 'users.id', 'duty_sessions.user_id')
      .select(['duty_sessions.id as id', 'users.id as user_id', 'users.display_name as name'])
      .where('duty_sessions.device_id', '=', deviceId)
      .where('duty_sessions.ended_at', 'is', null)
      .execute();
    setOpen(rows.map((r) => ({ id: r.id, userId: r.user_id, name: r.name })));
  }, []);

  useEffect(() => {
    if (dutyMode !== 'off') void load();
  }, [dutyMode, load]);

  if (dutyMode === 'off') return null;

  const start = async (userId: string) => {
    const { bus } = await getAppLedger();
    await bus.dispatch(
      {
        type: 'duty.started',
        payload: {
          dutyId: `duty-${crypto.randomUUID()}`,
          userId,
          startedAt: new Date().toISOString(),
        },
      },
      await context({ actorUserId: userId }),
    );
    await load();
  };

  const end = async (d: OpenDuty) => {
    setError(null);
    try {
      const { bus } = await getAppLedger();
      await bus.dispatch(
        { type: 'duty.ended', payload: { dutyId: d.id, endedAt: new Date().toISOString() } },
        await context(),
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startAsMe = async () => {
    setError(null);
    try {
      if (user) await start(user.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openPicker = async () => {
    const list = (await service.listUsers({ activeOnly: true })).filter(
      (u) => u.role === 'pharmacist' && u.hasPin,
    );
    setPharmacists(list);
    setWho(list[0]?.id ?? '');
    setPin('');
    setError(null);
    setPicking(true);
  };

  const confirmPicker = async () => {
    setError(null);
    const res = await service.verifyPin(who, pin);
    if (!res.ok) {
      setPin('');
      setError(res.reason === 'locked' ? 'Too many wrong PINs. Wait a moment.' : 'Wrong PIN.');
      return;
    }
    try {
      await start(res.user.id);
      setPicking(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex items-center gap-2 text-xs" data-testid="duty-control">
      {open.length > 0 ? (
        open.map((d) => (
          <span
            key={d.id}
            data-testid="duty-on"
            className="rounded-full bg-emerald-700/60 px-2.5 py-1 font-medium"
          >
            Pharmacist on duty: {d.name}
            <button
              type="button"
              data-testid="duty-end"
              onClick={() => void end(d)}
              className="ml-2 underline"
            >
              End
            </button>
          </span>
        ))
      ) : (
        <span
          data-testid="duty-off"
          className="rounded-full bg-amber-500/80 px-2.5 py-1 font-medium text-slate-950"
        >
          No pharmacist on duty
        </span>
      )}
      {user?.role === 'pharmacist' && open.every((d) => d.userId !== user.id) && (
        <button
          type="button"
          data-testid="duty-start-me"
          onClick={() => void startAsMe()}
          className="rounded-full bg-white/90 px-2.5 py-1 font-medium text-slate-900"
        >
          I am on duty
        </button>
      )}
      {user?.role !== 'pharmacist' && (
        <button
          type="button"
          data-testid="duty-pick"
          onClick={() => void openPicker()}
          className="rounded-full bg-white/90 px-2.5 py-1 font-medium text-slate-900"
        >
          Pharmacist sign-in
        </button>
      )}
      {error && (
        <span role="alert" className="text-red-200">
          {error}
        </span>
      )}
      {picking && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pharmacist on duty"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 text-slate-900"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void confirmPicker();
            }}
            className="w-full max-w-sm space-y-3 rounded-xl bg-white p-6 shadow-xl"
          >
            <h3 className="text-base font-semibold">Pharmacist on duty</h3>
            {pharmacists.length === 0 ? (
              <p className="text-sm text-amber-700">No pharmacist with a PIN is set up.</p>
            ) : (
              <>
                <select
                  data-testid="duty-who"
                  value={who}
                  onChange={(e) => setWho(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                >
                  {pharmacists.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName} ({ROLE_LABELS[p.role]})
                    </option>
                  ))}
                </select>
                <input
                  data-testid="duty-pin"
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="PIN"
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
                />
              </>
            )}
            {error && (
              <div role="alert" className="text-sm text-red-700">
                {error}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPicking(false)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                data-testid="duty-confirm"
                disabled={pharmacists.length === 0}
                className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white"
              >
                Sign in on duty
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

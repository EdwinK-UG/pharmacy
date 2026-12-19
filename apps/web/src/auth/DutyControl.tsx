import { currentDutySessions, DUTY_HOURS_LIMIT, ROLE_LABELS, type SignInUser } from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { Button, Modal, Pill } from '../ui/components.js';
import { useAuth } from './context.js';
import { dutyReminder } from './duty-reminder.js';

interface OpenDuty {
  id: string;
  userId: string;
  name: string;
  startedAt: string;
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
  const [now, setNow] = useState(() => Date.now());

  // Duty ends at shift close on this till or after DUTY_HOURS_LIMIT hours (the bus applies the
  // same rule), so the list is read again every minute.
  const load = useCallback(async () => {
    const { db, deviceId } = await getAppLedger();
    const at = Date.now();
    const rows = await currentDutySessions(db, deviceId, at);
    setNow(at);
    setOpen(
      rows.map((r) => ({ id: r.id, userId: r.userId, name: r.name, startedAt: r.startedAt })),
    );
  }, []);

  useEffect(() => {
    if (dutyMode === 'off') return;
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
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
          <Pill
            key={d.id}
            tone="ok"
            dot
            data-testid="duty-on"
            title={`Duty ends at shift close or after ${String(DUTY_HOURS_LIMIT)} hours.`}
          >
            Pharmacist on duty: {d.name}
            <button
              type="button"
              data-testid="duty-end"
              onClick={() => void end(d)}
              className="ml-1 font-bold underline"
            >
              End
            </button>
          </Pill>
        ))
      ) : (
        <Pill
          tone="low"
          data-testid="duty-off"
          title={`Duty ends at shift close or after ${String(DUTY_HOURS_LIMIT)} hours.`}
        >
          No pharmacist on duty
        </Pill>
      )}
      {user?.role === 'pharmacist' && open.every((d) => d.userId !== user.id) && (
        <Button size="sm" data-testid="duty-start-me" onClick={() => void startAsMe()}>
          I am on duty
        </Button>
      )}
      {user?.role !== 'pharmacist' && (
        <Button size="sm" data-testid="duty-pick" onClick={() => void openPicker()}>
          Pharmacist sign-in
        </Button>
      )}
      {open.map((d) => {
        const reminder = dutyReminder(d.startedAt, now);
        return (
          reminder && (
            <span key={d.id} data-testid="duty-ends-soon" className="font-medium text-amber-700">
              {open.length > 1 ? `${d.name}: ${reminder}` : reminder}
            </span>
          )
        );
      })}
      {error && (
        <span role="alert" className="font-medium text-st-expired-ink">
          {error}
        </span>
      )}
      {picking && (
        <Modal label="Pharmacist on duty" size="sm">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void confirmPicker();
            }}
            className="space-y-3"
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
                  className="ds-input"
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
                  className="ds-input font-mono"
                />
              </>
            )}
            {error && (
              <div role="alert" className="text-sm text-red-700">
                {error}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button onClick={() => setPicking(false)}>Cancel</Button>
              <Button
                type="submit"
                variant="primary"
                data-testid="duty-confirm"
                disabled={pharmacists.length === 0}
              >
                Sign in on duty
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

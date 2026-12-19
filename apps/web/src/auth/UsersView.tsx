import {
  buildCredentialPayload,
  PASSWORD_ROLES,
  PERMISSION_LABELS,
  PERMISSIONS,
  pinProblemFor,
  passwordProblem,
  ROLE_LABELS,
  ROLES,
  type Permission,
  type Role,
  type SignInUser,
} from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { SetupTemplatePanel } from '../setup/SetupTemplatePanel.js';
import { ReadingSettings } from '../reading/ReadingSettings.js';
import { getAppLedger } from '../db/client.js';
import { useAuth } from './context.js';
import { hashCosts } from './storage.js';
import { confirmPassword, keyForNewPassword } from './signing.js';
import { clearShortPin } from './short-pin.js';
import { addUserHere, changePinHere } from './device-pins.js';

type Mode = 'allow' | 'request' | 'deny';

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Change your own PIN (needs the current one) or password. Open to every signed-in user. */
function MyAccount() {
  const { user, service, context } = useAuth();
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [note, setNote] = useState<string | null>(null);
  if (!user) return null;

  const save = async () => {
    setNote(null);
    const problem =
      pinProblemFor(pin, user.role) ?? (pin === pin2 ? null : 'The two PINs do not match');
    if (problem) return setNote(problem);
    const check = await service.verifyPin(user.id, current);
    if (!check.ok) return setNote('Your current PIN is wrong.');
    try {
      await changePinHere(user.id, pin, await context());
      setCurrent('');
      setPin('');
      setPin2('');
      clearShortPin();
      setNote('PIN changed.');
    } catch (err) {
      setNote(msg(err));
    }
  };

  const f = 'rounded border border-slate-300 px-2 py-1 text-sm font-mono w-28';
  return (
    <section className="space-y-2" data-testid="my-account">
      <h3 className="font-semibold">My PIN</h3>
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            ['my-pin-current', 'Current PIN', current, setCurrent],
            ['my-pin-new', 'New PIN', pin, setPin],
            ['my-pin-new2', 'Repeat new PIN', pin2, setPin2],
          ] as const
        ).map(([id, label, val, set]) => (
          <input
            key={id}
            data-testid={id}
            type="password"
            inputMode="numeric"
            maxLength={6}
            placeholder={label}
            value={val}
            onChange={(e) => set(e.target.value.replace(/\D/g, ''))}
            className={f}
          />
        ))}
        <button
          type="button"
          data-testid="my-pin-save"
          onClick={() => void save()}
          className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white"
        >
          Change PIN
        </button>
      </div>
      {note && (
        <div role="status" data-testid="my-pin-note" className="text-sm text-slate-700">
          {note}
        </div>
      )}
    </section>
  );
}

function modeOf(table: ReturnType<typeof useAuth>['roleTable'], role: Role, p: Permission): Mode {
  if (table[role].allow.includes(p)) return 'allow';
  if (table[role].request.includes(p)) return 'request';
  return 'deny';
}

/** Owner-only administration: users, role permissions and security settings (PLAN §2.1, §13). */
function Admin() {
  const { user, service, roleTable, context, refresh, autoLockMinutes, dutyMode, dutyScope } =
    useAuth();
  const [users, setUsers] = useState<SignInUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [nu, setNu] = useState({
    name: '',
    role: 'cashier' as Role,
    initials: '',
    pin: '',
    pw: '',
  });
  const [reset, setReset] = useState<{
    id: string;
    kind: 'pin' | 'password';
    value: string;
  } | null>(null);
  const [draft, setDraft] = useState<Record<string, Mode>>({});
  const [editRole, setEditRole] = useState<Role>('cashier');

  const load = useCallback(async () => {
    setUsers(await service.listUsers());
  }, [service]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const next: Record<string, Mode> = {};
    for (const p of PERMISSIONS) next[p] = modeOf(roleTable, editRole, p);
    setDraft(next);
  }, [roleTable, editRole]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setError(null);
    setOk(null);
    try {
      await fn();
      await load();
      // Reload settings and roles BEFORE announcing success, so "saved" means "in effect".
      await refresh();
      setOk(label);
    } catch (err) {
      setError(msg(err));
    }
  };

  const dispatch = async (
    cmd: Parameters<Awaited<ReturnType<typeof getAppLedger>>['bus']['dispatch']>[0],
  ) => {
    const { bus } = await getAppLedger();
    await bus.dispatch(cmd, await context());
  };

  const addUser = () =>
    run('User added.', async () => {
      const problem =
        (nu.name.trim() ? null : 'Enter a name') ??
        pinProblemFor(nu.pin, nu.role) ??
        (PASSWORD_ROLES.includes(nu.role) ? passwordProblem(nu.pw) : null);
      if (problem) throw new Error(problem);
      await addUserHere(
        {
          userId: `usr-${crypto.randomUUID().slice(0, 8)}`,
          displayName: nu.name.trim(),
          role: nu.role,
          initials: nu.initials.trim() || null,
          pin: nu.pin,
          password: PASSWORD_ROLES.includes(nu.role) ? nu.pw : null,
          createdAt: new Date().toISOString(),
        },
        await context(),
      );
      setNu({ name: '', role: 'cashier', initials: '', pin: '', pw: '' });
    });

  const update = (
    id: string,
    fields: { role?: Role; active?: boolean; initials?: string | null },
  ) => run('Saved.', () => dispatch({ type: 'user.updated', payload: { userId: id, fields } }));

  const applyReset = () =>
    run(reset?.kind === 'pin' ? 'PIN set on this till.' : 'Password set.', async () => {
      if (!reset) return;
      const role = users.find((u) => u.id === reset.id)?.role ?? 'cashier';
      const problem =
        reset.kind === 'pin' ? pinProblemFor(reset.value, role) : passwordProblem(reset.value);
      if (problem) throw new Error(problem);
      if (reset.kind === 'pin') {
        await changePinHere(reset.id, reset.value, await context());
      } else {
        await dispatch({
          type: 'user.credential_set',
          payload: {
            ...(await buildCredentialPayload(
              reset.id,
              'password',
              reset.value,
              new Date().toISOString(),
              hashCosts(),
            )),
            // Their own key goes with them under the new password; anyone else gets a new key.
            signingKey: await keyForNewPassword(reset.id, reset.value, user?.id ?? null),
          },
        });
      }
      setReset(null);
    });

  const saveRole = () =>
    run('Role saved.', () =>
      dispatch({
        type: 'role.permissions_set',
        payload: {
          role: editRole as Exclude<Role, 'owner'>,
          allow: PERMISSIONS.filter((p) => draft[p] === 'allow'),
          request: PERMISSIONS.filter((p) => draft[p] === 'request'),
        },
      }),
    );

  const setSetting = (
    key:
      | 'security.autoLockMinutes'
      | 'compliance.pharmacistOnDuty'
      | 'compliance.pharmacistOnDutyScope',
    value: string | number,
  ) => run('Setting saved.', () => dispatch({ type: 'setting.changed', payload: { key, value } }));

  const f = 'rounded border border-slate-300 px-2 py-1 text-sm';
  return (
    <div className="space-y-6" data-testid="users-admin">
      {error && (
        <div role="alert" data-testid="users-error" className="text-sm text-red-700">
          {error}
        </div>
      )}
      {ok && (
        <div role="status" data-testid="users-ok" className="text-sm text-emerald-700">
          {ok}
        </div>
      )}

      <section className="space-y-2">
        <h3 className="font-semibold">People</h3>
        <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white text-sm">
          {users.map((u) => (
            <li
              key={u.id}
              data-testid={`user-row-${u.displayName}`}
              className="flex flex-wrap items-center gap-2 px-3 py-2"
            >
              <span className="min-w-32 font-medium">
                {u.displayName}
                {!u.active && <span className="ml-1 text-xs text-slate-500">(inactive)</span>}
              </span>
              <select
                aria-label={`Role of ${u.displayName}`}
                data-testid={`user-role-${u.displayName}`}
                className={f}
                value={u.role}
                onChange={(e) => void update(u.id, { role: e.target.value as Role })}
              >
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="text-xs underline"
                onClick={() => setReset({ id: u.id, kind: 'pin', value: '' })}
              >
                Set PIN
              </button>
              <button
                type="button"
                className="text-xs underline"
                onClick={() => setReset({ id: u.id, kind: 'password', value: '' })}
              >
                Set password
              </button>
              {u.id !== user?.id && (
                <button
                  type="button"
                  data-testid={`user-toggle-${u.displayName}`}
                  className="text-xs underline"
                  onClick={() => void update(u.id, { active: !u.active })}
                >
                  {u.active ? 'Switch off' : 'Switch on'}
                </button>
              )}
            </li>
          ))}
        </ul>
        {reset && (
          <div className="flex items-center gap-2">
            <input
              data-testid="user-reset-value"
              type="password"
              inputMode={reset.kind === 'pin' ? 'numeric' : 'text'}
              placeholder={
                reset.kind === 'pin' ? 'New PIN for this till (4-6 digits)' : 'New password (8+)'
              }
              value={reset.value}
              onChange={(e) =>
                setReset({
                  ...reset,
                  value:
                    reset.kind === 'pin'
                      ? e.target.value.replace(/\D/g, '').slice(0, 6)
                      : e.target.value,
                })
              }
              className={f}
            />
            <button
              type="button"
              data-testid="user-reset-save"
              className="rounded-lg bg-slate-800 px-3 py-1 text-sm text-white"
              onClick={() => void applyReset()}
            >
              Save
            </button>
            <button type="button" className="text-sm underline" onClick={() => setReset(null)}>
              Cancel
            </button>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold">Add a person</h3>
        <div className="flex flex-wrap items-center gap-2">
          <input
            data-testid="nu-name"
            className={f}
            placeholder="Name"
            value={nu.name}
            onChange={(e) => setNu({ ...nu, name: e.target.value })}
          />
          <select
            data-testid="nu-role"
            className={f}
            value={nu.role}
            onChange={(e) => setNu({ ...nu, role: e.target.value as Role })}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          <input
            className={`${f} w-20`}
            placeholder="Initials"
            maxLength={6}
            value={nu.initials}
            onChange={(e) => setNu({ ...nu, initials: e.target.value })}
          />
          <input
            data-testid="nu-pin"
            type="password"
            inputMode="numeric"
            className={`${f} w-28 font-mono`}
            placeholder="PIN (4-6)"
            value={nu.pin}
            onChange={(e) => setNu({ ...nu, pin: e.target.value.replace(/\D/g, '').slice(0, 6) })}
          />
          {PASSWORD_ROLES.includes(nu.role) && (
            <input
              data-testid="nu-password"
              type="password"
              className={f}
              placeholder="Password (8+)"
              value={nu.pw}
              onChange={(e) => setNu({ ...nu, pw: e.target.value })}
            />
          )}
          <button
            type="button"
            data-testid="nu-add"
            className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white"
            onClick={() => void addUser()}
          >
            Add
          </button>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold">What each role may do</h3>
        <p className="text-xs text-slate-600">
          <strong>Allowed</strong>: does it alone. <strong>Needs approval</strong>: a second person
          who is allowed enters their PIN. The owner always may do everything.
        </p>
        <select
          data-testid="role-pick"
          className={f}
          value={editRole}
          onChange={(e) => setEditRole(e.target.value as Role)}
        >
          {ROLES.filter((r) => r !== 'owner').map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </select>
        <table className="min-w-full text-sm">
          <tbody>
            {PERMISSIONS.map((p) => (
              <tr key={p} className="border-b border-slate-100">
                <td className="py-1 pr-3">{PERMISSION_LABELS[p]}</td>
                <td>
                  <select
                    aria-label={`${PERMISSION_LABELS[p]} for ${ROLE_LABELS[editRole]}`}
                    data-testid={`perm-${p}`}
                    className={f}
                    value={draft[p] ?? 'deny'}
                    onChange={(e) => setDraft({ ...draft, [p]: e.target.value as Mode })}
                  >
                    <option value="allow">Allowed</option>
                    <option value="request">Needs approval</option>
                    <option value="deny">Not allowed</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button
          type="button"
          data-testid="role-save"
          className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white"
          onClick={() => void saveRole()}
        >
          Save role
        </button>
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold">Security</h3>
        <label className="flex items-center gap-2 text-sm">
          Lock the till after
          <input
            data-testid="autolock-minutes"
            type="number"
            min={1}
            max={240}
            defaultValue={autoLockMinutes}
            key={autoLockMinutes}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1 && n <= 240 && n !== autoLockMinutes)
                void setSetting('security.autoLockMinutes', n);
            }}
            className={`${f} w-20`}
          />
          idle minutes
        </label>
        <label className="flex items-center gap-2 text-sm">
          Pharmacist on duty for restricted medicines
          <select
            data-testid="duty-mode"
            className={f}
            value={dutyMode}
            onChange={(e) => void setSetting('compliance.pharmacistOnDuty', e.target.value)}
          >
            <option value="off">Off (default: no prompts, nothing recorded)</option>
            <option value="warn">Warn</option>
            <option value="block">Block</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          Which medicines need a pharmacist
          <select
            data-testid="duty-scope"
            className={f}
            value={dutyScope}
            disabled={dutyMode === 'off'}
            onChange={(e) => void setSetting('compliance.pharmacistOnDutyScope', e.target.value)}
          >
            <option value="classes_a_b">Class A and B (and controlled)</option>
            <option value="classes_a_b_c">Class A, B and C (and controlled)</option>
          </select>
        </label>
        <p className="text-xs text-slate-500">
          Basis: Cap. 206 s.13 (pharmacist supervision). Off unless you switch it on.
        </p>
      </section>

      <ReadingSettings
        dispatch={async (cmd) => {
          await dispatch(cmd);
          await refresh();
        }}
      />

      <SetupTemplatePanel onApplied={() => refresh()} />
    </div>
  );
}

export function UsersView() {
  const { can, user, service, requestApproval } = useAuth();
  const [unlocked, setUnlocked] = useState(false);
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Stepping up: the admin area asks for the password again (PLAN §13), even when the PIN is known.
  useEffect(() => {
    setUnlocked(false);
    setPw('');
  }, [user?.id]);

  const unlock = async () => {
    if (!user) return;
    const res = await confirmPassword(service, getAppLedger, user.id, pw);
    if (res.ok) {
      setUnlocked(true);
      setError(null);
    } else
      setError(
        res.reason === 'locked' ? 'Too many wrong tries. Wait a moment.' : 'Wrong password.',
      );
    setPw('');
  };
  void requestApproval;

  return (
    <div className="space-y-6" data-testid="users-view">
      <h2 className="text-lg font-semibold">Users &amp; roles</h2>
      <MyAccount />
      {can('users.manage') && !unlocked && (
        <form
          data-testid="users-stepup"
          onSubmit={(e) => {
            e.preventDefault();
            void unlock();
          }}
          className="max-w-sm space-y-2"
        >
          <p className="text-sm text-slate-600">Enter your password to manage users and roles.</p>
          <div className="flex gap-2">
            <input
              data-testid="users-password"
              type="password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              placeholder="Password"
              className="rounded border border-slate-300 px-2 py-1.5 text-sm"
            />
            <button
              type="submit"
              data-testid="users-unlock"
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white"
            >
              Unlock
            </button>
          </div>
          {error && (
            <div role="alert" className="text-sm text-red-700">
              {error}
            </div>
          )}
        </form>
      )}
      {can('users.manage') && unlocked && <Admin />}
      {!can('users.manage') && (
        <p data-testid="users-readonly" className="text-sm text-slate-600">
          Only the owner can add people or change roles.
        </p>
      )}
    </div>
  );
}

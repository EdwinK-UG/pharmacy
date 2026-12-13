import type { CommandContext } from '@dawa/core';
import {
  DEFAULT_PREFS,
  PWA_SMTP_UNAVAILABLE_REASON,
  type NotificationPrefs,
  type Severity,
  type SmtpConfigStatus,
  type SmtpSecurity,
} from '@dawa/notify';
import { useCallback, useEffect, useState } from 'react';
import { OwnerConfirm } from '../auth/OwnerConfirm.js';
import { getAppLedger } from '../db/client.js';
import { getSmtpTransport } from './transport.js';
import { currentUserId } from './user.js';

type PrefType = '*' | 'expiry' | 'low_stock';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TYPE_LABEL: Record<PrefType, string> = {
  '*': 'All alerts',
  expiry: 'Expiry alerts',
  low_stock: 'Low-stock alerts',
};

function PrefsEditor({
  type,
  value,
  onChange,
}: {
  type: PrefType;
  value: NotificationPrefs;
  onChange: (v: NotificationPrefs) => void;
}) {
  const set = <K extends keyof NotificationPrefs>(k: K, v: NotificationPrefs[K]) =>
    onChange({ ...value, [k]: v });
  const hasEmail = value.channels.includes('email');
  const tid = (name: string) => `pref-${type === '*' ? 'all' : type}-${name}`;
  return (
    <div className="grid gap-3 text-sm sm:grid-cols-2">
      <fieldset className="space-y-1">
        <legend className="text-xs text-slate-500">Where to tell me</legend>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked disabled /> In the app (always on)
        </label>
        <label className="flex items-center gap-2">
          <input
            data-testid={tid('email')}
            type="checkbox"
            checked={hasEmail}
            onChange={(e) =>
              set(
                'channels',
                e.target.checked
                  ? ['in_app', 'email', ...value.channels.filter((c) => c === 'sms')]
                  : value.channels.filter((c) => c !== 'email'),
              )
            }
          />{' '}
          E-mail
        </label>
        <label
          className="flex items-center gap-2 text-slate-400"
          title="No SMS gateway is installed yet"
        >
          <input type="checkbox" disabled /> SMS (no gateway installed yet)
        </label>
      </fieldset>
      <label className="space-y-1">
        <span className="block text-xs text-slate-500">E-mail address</span>
        <input
          data-testid={tid('address')}
          type="email"
          value={value.emailAddress ?? ''}
          onChange={(e) =>
            set('emailAddress', e.target.value.trim() === '' ? null : e.target.value)
          }
          placeholder="owner@example.ug"
          className="w-full rounded border border-slate-300 px-2 py-1.5"
        />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-slate-500">How often</span>
        <select
          data-testid={tid('delivery')}
          value={value.delivery}
          onChange={(e) => set('delivery', e.target.value as NotificationPrefs['delivery'])}
          className="w-full rounded border border-slate-300 px-2 py-1.5"
        >
          <option value="immediate">Immediately</option>
          <option value="daily">Daily digest</option>
          <option value="weekly">Weekly digest</option>
        </select>
      </label>
      {value.delivery !== 'immediate' && (
        <div className="flex gap-2">
          <label className="space-y-1">
            <span className="block text-xs text-slate-500">Digest time (Kampala)</span>
            <input
              data-testid={tid('digest-time')}
              type="time"
              value={value.digestTime}
              onChange={(e) => set('digestTime', e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
          </label>
          {value.delivery === 'weekly' && (
            <label className="space-y-1">
              <span className="block text-xs text-slate-500">On</span>
              <select
                value={value.digestWeekday}
                onChange={(e) => set('digestWeekday', Number(e.target.value))}
                className="rounded border border-slate-300 px-2 py-1.5"
              >
                {WEEKDAYS.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      <label className="space-y-1">
        <span className="block text-xs text-slate-500">Only tell me about</span>
        <select
          data-testid={tid('min-severity')}
          value={value.minSeverity}
          onChange={(e) => set('minSeverity', e.target.value as Severity)}
          className="w-full rounded border border-slate-300 px-2 py-1.5"
        >
          <option value="info">Everything</option>
          <option value="warning">Warnings and critical</option>
          <option value="critical">Critical only</option>
        </select>
      </label>
      <div className="space-y-1">
        <span className="block text-xs text-slate-500">Quiet hours (no e-mail, Kampala time)</span>
        <div className="flex items-center gap-2">
          <input
            data-testid={tid('quiet-start')}
            type="time"
            value={value.quietStart ?? ''}
            onChange={(e) => set('quietStart', e.target.value === '' ? null : e.target.value)}
            className="rounded border border-slate-300 px-2 py-1.5"
          />
          <span>to</span>
          <input
            data-testid={tid('quiet-end')}
            type="time"
            value={value.quietEnd ?? ''}
            onChange={(e) => set('quietEnd', e.target.value === '' ? null : e.target.value)}
            className="rounded border border-slate-300 px-2 py-1.5"
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-600">
          <input
            type="checkbox"
            checked={value.quietAllowCritical}
            onChange={(e) => set('quietAllowCritical', e.target.checked)}
          />
          Let critical alerts through
        </label>
      </div>
    </div>
  );
}

type ReadState = 'loading' | 'ready' | 'failed';

/**
 * Reads a screen's saved settings when it opens, and again on "Try again". The screen shows its
 * fields only once the read is done: a read that finished after someone had ticked or typed would
 * put the stored values back, and Save would then store those. `read` is told whether its result
 * is still wanted (the screen closed, or a newer read started) before it fills the fields.
 */
function useSettingsRead(read: (wanted: () => boolean) => Promise<void>): {
  state: ReadState;
  retry: () => void;
} {
  const [state, setState] = useState<ReadState>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    read(() => !cancelled).then(
      () => {
        if (!cancelled) setState('ready');
      },
      () => {
        if (!cancelled) setState('failed');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [read, attempt]);
  const retry = useCallback(() => {
    setState('loading');
    setAttempt((n) => n + 1);
  }, []);
  return { state, retry };
}

/** What a settings section shows until its saved values are read. */
function SettingsReadStatus({
  state,
  what,
  testId,
  onRetry,
}: {
  state: ReadState;
  what: string;
  testId: string;
  onRetry: () => void;
}) {
  if (state === 'loading') {
    return (
      <p data-testid={`${testId}-loading`} className="text-sm text-fg-2">
        Loading your {what}…
      </p>
    );
  }
  if (state === 'failed') {
    return (
      <div
        role="alert"
        data-testid={`${testId}-load-failed`}
        className="flex flex-wrap items-center gap-2 text-sm text-red-700"
      >
        <span>Could not read your {what}.</span>
        <button
          type="button"
          data-testid={`${testId}-load-retry`}
          onClick={onRetry}
          className="rounded border border-slate-300 px-2.5 py-1.5 text-slate-700 hover:bg-slate-50"
        >
          Try again
        </button>
      </div>
    );
  }
  return null;
}

function SmtpCard({ canManage }: { canManage: boolean }) {
  const smtp = getSmtpTransport();
  if (!smtp) {
    return (
      <div
        data-testid="smtp-unavailable"
        className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
      >
        <strong>E-mail server:</strong> {PWA_SMTP_UNAVAILABLE_REASON}
      </div>
    );
  }

  if (!canManage) {
    return (
      <div
        data-testid="smtp-owner-only"
        className="rounded border border-slate-200 p-3 text-sm text-slate-600"
      >
        <strong>E-mail server:</strong> only the owner can change the mail account and send a test.
      </div>
    );
  }

  // The mail account is read and shown only once the owner typed their password again.
  return (
    <OwnerConfirm permission="settings.manage" what="alert mail settings">
      <SmtpForm smtp={smtp} />
    </OwnerConfirm>
  );
}

function SmtpForm({ smtp }: { smtp: NonNullable<ReturnType<typeof getSmtpTransport>> }) {
  const [status, setStatus] = useState<SmtpConfigStatus | null>(null);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('587');
  const [security, setSecurity] = useState<SmtpSecurity>('starttls');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [fromName, setFromName] = useState('');
  const [testTo, setTestTo] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(
    async (wanted: () => boolean = () => true) => {
      const s = await smtp.configStatus();
      if (!wanted()) return;
      setStatus(s);
      if (s.configured) {
        setHost(s.host ?? '');
        setPort(String(s.port ?? 587));
        setSecurity(s.security ?? 'starttls');
        setUsername(s.username ?? '');
        setFromAddress(s.fromAddress ?? '');
        setFromName(s.fromName ?? '');
      }
    },
    [smtp],
  );
  // As for the preferences: the fields show only once the saved server is read.
  const read = useSettingsRead(load);

  const save = async () => {
    setMessage(null);
    try {
      await smtp.saveConfig(
        {
          host: host.trim(),
          port: Number.parseInt(port, 10) || 0,
          security,
          username: username.trim(),
          fromAddress: fromAddress.trim(),
          fromName: fromName.trim() === '' ? null : fromName.trim(),
        },
        password === '' ? null : password,
      );
      setPassword('');
      setMessage({
        ok: true,
        text: 'Mail server saved. The password is kept in Windows credential storage.',
      });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div data-testid="smtp-card" className="space-y-3 rounded border border-slate-200 p-4 text-sm">
      <h3 className="font-semibold">Your mail server (SMTP)</h3>
      <p className="text-xs text-slate-500">
        Alerts are sent through your own e-mail account, for example a Gmail app password or your
        domain mailbox. Nothing goes through us.
      </p>
      <SettingsReadStatus
        state={read.state}
        what="mail server settings"
        testId="smtp"
        onRetry={read.retry}
      />
      {read.state === 'ready' && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <input
              data-testid="smtp-host"
              placeholder="smtp.gmail.com"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
            <input
              data-testid="smtp-port"
              type="number"
              value={port}
              onChange={(e) => setPort(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
            <select
              value={security}
              onChange={(e) => setSecurity(e.target.value as SmtpSecurity)}
              className="rounded border border-slate-300 px-2 py-1.5"
            >
              <option value="starttls">STARTTLS (port 587)</option>
              <option value="tls">SSL/TLS (port 465)</option>
            </select>
            <input
              data-testid="smtp-user"
              placeholder="Username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
            <input
              data-testid="smtp-password"
              type="password"
              autoComplete="new-password"
              placeholder={
                status?.hasPassword
                  ? 'Password saved (leave blank to keep)'
                  : 'Password or app password'
              }
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
            <input
              data-testid="smtp-from"
              placeholder="Send from (address)"
              value={fromAddress}
              onChange={(e) => setFromAddress(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5"
            />
            <input
              placeholder="Sender name (optional)"
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1.5 sm:col-span-3"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="smtp-save"
              onClick={() => void save()}
              className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 font-medium text-white"
            >
              Save mail server
            </button>
            <input
              data-testid="smtp-test-to"
              placeholder="Send a test to…"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              className="w-56 rounded border border-slate-300 px-2 py-1.5"
            />
            <button
              type="button"
              data-testid="smtp-test"
              disabled={!status?.configured || testTo.trim() === ''}
              onClick={() =>
                void smtp
                  .sendTest(testTo.trim())
                  .then((r) =>
                    setMessage(
                      r.ok
                        ? { ok: true, text: 'Test message sent.' }
                        : { ok: false, text: r.error },
                    ),
                  )
              }
              className="rounded border border-slate-300 px-2.5 py-1.5 hover:bg-slate-50 disabled:opacity-50"
            >
              Send test
            </button>
            {status?.configured && (
              <button
                type="button"
                onClick={() =>
                  void smtp.clearConfig().then(() => {
                    setStatus(null);
                    setHost('');
                    setUsername('');
                    setFromAddress('');
                    return load();
                  })
                }
                className="rounded border border-slate-300 px-2.5 py-1.5 text-slate-600 hover:bg-slate-50"
              >
                Remove
              </button>
            )}
          </div>
        </>
      )}
      {message && (
        <div data-testid="smtp-message" className={message.ok ? 'text-teal-700' : 'text-red-700'}>
          {message.text}
        </div>
      )}
    </div>
  );
}

/** Per-user delivery preferences (PLAN §8.2) and the client's own SMTP account. */
export function PrefsTab({
  onChanged,
  canManageMail = false,
}: {
  onChanged: () => void;
  /** The mail account is the owner's (owner settings): only they see and change it. */
  canManageMail?: boolean;
}) {
  const [all, setAll] = useState<NotificationPrefs>(DEFAULT_PREFS);
  const [overrides, setOverrides] = useState<
    Record<'expiry' | 'low_stock', NotificationPrefs | null>
  >({
    expiry: null,
    low_stock: null,
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(async (wanted: () => boolean) => {
    const { db } = await getAppLedger();
    const rows = await db
      .selectFrom('notification_prefs')
      .selectAll()
      .where('user_id', '=', currentUserId())
      .execute();
    if (!wanted()) return;
    const parse = (t: string) => {
      const r = rows.find((x) => x.alert_type === t);
      return r ? (JSON.parse(r.prefs_json) as NotificationPrefs) : null;
    };
    setAll(parse('*') ?? DEFAULT_PREFS);
    setOverrides({ expiry: parse('expiry'), low_stock: parse('low_stock') });
  }, []);
  // The form shows only once the stored settings are read (see useSettingsRead).
  const read = useSettingsRead(load);

  const save = async () => {
    setError(null);
    setSaved(false);
    try {
      const handle = await getAppLedger();
      const ctx = (): CommandContext => ({
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: handle.deviceId,
        actorUserId: currentUserId(),
        nowMs: Date.now(),
      });
      await handle.bus.dispatch(
        {
          type: 'notification_pref.set',
          payload: { userId: currentUserId(), alertType: '*', prefs: all },
        },
        ctx(),
      );
      for (const t of ['expiry', 'low_stock'] as const) {
        const existing = await handle.db
          .selectFrom('notification_prefs')
          .select('alert_type')
          .where('user_id', '=', currentUserId())
          .where('alert_type', '=', t)
          .executeTakeFirst();
        const next = overrides[t];
        if (next || existing) {
          await handle.bus.dispatch(
            {
              type: 'notification_pref.set',
              payload: { userId: currentUserId(), alertType: t, prefs: next },
            },
            ctx(),
          );
        }
      }
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-5" data-testid="alerts-prefs">
      <section className="space-y-3 rounded border border-slate-200 p-4">
        <h3 className="text-sm font-semibold">{TYPE_LABEL['*']}</h3>
        <SettingsReadStatus
          state={read.state}
          what="settings"
          testId="prefs"
          onRetry={read.retry}
        />
        {read.state === 'ready' && (
          <>
            <PrefsEditor type="*" value={all} onChange={setAll} />
            {(['expiry', 'low_stock'] as const).map((t) => (
              <div key={t} className="border-t border-slate-100 pt-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    data-testid={`pref-override-${t}`}
                    type="checkbox"
                    checked={overrides[t] !== null}
                    onChange={(e) =>
                      setOverrides((o) => ({ ...o, [t]: e.target.checked ? { ...all } : null }))
                    }
                  />
                  Different settings for {TYPE_LABEL[t].toLowerCase()}
                </label>
                {overrides[t] && (
                  <div className="mt-2">
                    <PrefsEditor
                      type={t}
                      value={overrides[t] ?? all}
                      onChange={(v) => setOverrides((o) => ({ ...o, [t]: v }))}
                    />
                  </div>
                )}
              </div>
            ))}
            <div className="flex items-center gap-3">
              <button
                type="button"
                data-testid="prefs-save"
                onClick={() => void save()}
                className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-sm font-medium text-white"
              >
                Save preferences
              </button>
              {saved && (
                <span data-testid="prefs-saved" className="text-sm text-teal-700">
                  Saved
                </span>
              )}
              {error && (
                <span role="alert" className="text-sm text-red-700">
                  {error}
                </span>
              )}
            </div>
          </>
        )}
      </section>
      <SmtpCard canManage={canManageMail} />
    </div>
  );
}

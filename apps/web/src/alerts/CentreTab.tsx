import {
  dismissAlert,
  loadNotificationCentre,
  markAlertsRead,
  userCanSeeCosts,
  type CentreAlert,
  type CommandContext,
} from '@dawa/core';
import { renderAlertEmail } from '@dawa/notify';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { SEVERITY_STYLE, formatKampala } from './format.js';
import { currentUserId } from './user.js';

async function ctxNow(): Promise<{
  handle: Awaited<ReturnType<typeof getAppLedger>>;
  ctx: CommandContext;
}> {
  const handle = await getAppLedger();
  return {
    handle,
    ctx: {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: handle.deviceId,
      actorUserId: currentUserId(),
      nowMs: Date.now(),
    },
  };
}

/** The in-app notification centre: always on, works offline, per-user read state. */
export function CentreTab({
  version,
  running,
  onRunNow,
  onChanged,
}: {
  version: number;
  running: boolean;
  onRunNow: () => Promise<void>;
  onChanged: () => void;
}) {
  const [alerts, setAlerts] = useState<CentreAlert[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Cost values (what stock is worth at cost) need `costs.view`; the centre already leaves them
  // out of the alerts it returns, and the copied summary follows the same rule.
  const [canSeeCosts, setCanSeeCosts] = useState(false);

  const load = useCallback(async () => {
    const { db } = await getAppLedger();
    setAlerts(await loadNotificationCentre(db, currentUserId(), { includeDismissed: true }));
    setCanSeeCosts(await userCanSeeCosts(db, currentUserId()));
  }, []);

  useEffect(() => {
    void load().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [load, version]);

  const act = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const open = alerts.filter((a) => a.status === 'open');
  const dismissed = alerts.filter((a) => a.status === 'dismissed');
  const unread = open.filter((a) => !a.read);

  const summaryText = () =>
    renderAlertEmail({
      pharmacyName: getActiveTenantIdentity().tradingName,
      kind: 'digest',
      period: 'daily',
      nowMs: Date.now(),
      showCosts: canSeeCosts,
      items: open.map((a) => ({
        id: a.id,
        kind: a.kind,
        severity: a.severity,
        title: a.title,
        body: a.body,
        data: a.data,
      })),
    }).text;

  return (
    <div className="space-y-4" data-testid="alerts-centre">
      <div className="flex flex-wrap items-center gap-2">
        <span data-testid="alerts-open-count" className="text-sm text-slate-700">
          {open.length} open · <span data-testid="alerts-unread-count">{unread.length}</span> unread
        </span>
        <button
          type="button"
          data-testid="alerts-check-now"
          disabled={running}
          onClick={() => void onRunNow()}
          className="rounded border border-slate-300 px-2.5 py-1 text-sm hover:bg-slate-50 disabled:opacity-50"
        >
          {running ? 'Checking…' : 'Check now'}
        </button>
        <button
          type="button"
          data-testid="alerts-mark-all-read"
          disabled={unread.length === 0}
          onClick={() =>
            void act(async () => {
              const { handle, ctx } = await ctxNow();
              await markAlertsRead(
                handle.bus,
                ctx,
                currentUserId(),
                unread.map((a) => a.id),
              );
            })
          }
          className="rounded border border-slate-300 px-2.5 py-1 text-sm hover:bg-slate-50 disabled:opacity-50"
        >
          Mark all read
        </button>
        <span className="ml-auto flex gap-2">
          <button
            type="button"
            data-testid="alerts-copy-summary"
            disabled={open.length === 0}
            onClick={() => {
              void navigator.clipboard
                ?.writeText(summaryText())
                .then(() => setCopied(true))
                .catch(() => setCopied(false));
            }}
            className="rounded border border-slate-300 px-2.5 py-1 text-sm hover:bg-slate-50 disabled:opacity-50"
          >
            {copied ? 'Copied' : 'Copy summary'}
          </button>
          {open.length > 0 && (
            <a
              data-testid="alerts-whatsapp"
              href={`https://wa.me/?text=${encodeURIComponent(summaryText())}`}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded border border-slate-300 px-2.5 py-1 text-sm hover:bg-slate-50"
            >
              Share via WhatsApp
            </a>
          )}
        </span>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {error}
        </div>
      )}

      {open.length === 0 ? (
        <p
          data-testid="alerts-empty"
          className="rounded border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500"
        >
          Nothing needs your attention. Alerts appear here when a batch nears expiry or stock runs
          low.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded border border-slate-200">
          {open.map((a) => (
            <li
              key={a.dedupeKey}
              data-testid="alert-row"
              data-dedupe={a.dedupeKey}
              data-severity={a.severity}
              data-read={a.read ? 'true' : 'false'}
              className={`flex items-start gap-3 px-3 py-2.5 ${a.read ? 'bg-white' : 'bg-teal-50/40'}`}
            >
              <span
                className={`mt-0.5 rounded border px-1.5 py-0.5 text-xs font-medium uppercase ${SEVERITY_STYLE[a.severity] ?? ''}`}
              >
                {a.severity}
              </span>
              <div className="min-w-0 flex-1">
                <div
                  className={`text-sm ${a.read ? 'text-slate-700' : 'font-semibold text-slate-900'}`}
                >
                  {a.title}
                </div>
                <div className="text-xs text-slate-600">{a.body}</div>
                <div className="mt-0.5 text-xs text-slate-400">
                  {a.kind === 'expiry' ? 'Expiry' : a.kind === 'backup' ? 'Backup' : 'Stock'} ·
                  raised {formatKampala(a.raisedAt)}
                </div>
              </div>
              <div className="flex shrink-0 gap-1">
                {!a.read && (
                  <button
                    type="button"
                    data-testid="alert-mark-read"
                    onClick={() =>
                      void act(async () => {
                        const { handle, ctx } = await ctxNow();
                        await markAlertsRead(handle.bus, ctx, currentUserId(), [a.id]);
                      })
                    }
                    className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50"
                  >
                    Mark read
                  </button>
                )}
                <button
                  type="button"
                  data-testid="alert-dismiss"
                  onClick={() =>
                    void act(async () => {
                      const { handle, ctx } = await ctxNow();
                      await dismissAlert(handle.bus, ctx, currentUserId(), a.dedupeKey);
                    })
                  }
                  className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50"
                >
                  Dismiss
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {dismissed.length > 0 && (
        <details data-testid="alerts-dismissed" className="text-sm text-slate-600">
          <summary className="cursor-pointer">Dismissed ({dismissed.length})</summary>
          <ul className="mt-2 space-y-1">
            {dismissed.map((a) => (
              <li key={a.dedupeKey} className="text-xs text-slate-500">
                {a.title}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-slate-400">
            A dismissed alert comes back only if it gets worse (for example, a batch moves into a
            tighter expiry window).
          </p>
        </details>
      )}
    </div>
  );
}

import {
  loadRecipientAccess,
  markOutboxSentManually,
  renderOutboxMessage,
  requeueOutboxMessage,
  type CommandContext,
} from '@dawa/core';
import type { TransportStatus } from '@dawa/notify';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { formatKampala } from './format.js';
import { getEmailTransport } from './transport.js';
import { currentUserId } from './user.js';

interface OutboxRow {
  id: string;
  to: string;
  /** What the message is about, e.g. "Alert e-mail (2 alerts)" or "Daily digest". */
  summary: string;
  /** The e-mail as it would be sent now (queued messages only; rendered from the alert rows). */
  subject: string | null;
  body: string | null;
  kind: string;
  status: string;
  attempts: number;
  lastError: string | null;
  notBefore: string;
  createdAt: string;
  sentAt: string | null;
}

function statusLabel(row: OutboxRow, transport: TransportStatus | null, nowIso: string): string {
  if (row.status === 'sent') return `Sent ${row.sentAt ? formatKampala(row.sentAt) : ''}`.trim();
  if (row.status === 'failed') return `Failed after ${String(row.attempts)} tries`;
  if (row.status === 'cancelled') return 'Cancelled: no longer applies';
  if (transport && !transport.available) return 'Waiting: desktop app required for SMTP';
  if (row.notBefore > nowIso) return `Scheduled for ${formatKampala(row.notBefore)}`;
  return row.attempts > 0 ? `Retrying (try ${String(row.attempts + 1)})` : 'Queued';
}

/** Messages waiting to leave this device, and what happened to the rest. */
export function OutboxTab({ version, onChanged }: { version: number; onChanged: () => void }) {
  const [rows, setRows] = useState<OutboxRow[]>([]);
  const [transport, setTransport] = useState<TransportStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { db } = await getAppLedger();
    const list = await db
      .selectFrom('notification_outbox')
      .selectAll()
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute();
    const pharmacyName = getActiveTenantIdentity().tradingName;
    const nowMs = Date.now();
    const access = await loadRecipientAccess(db);
    setRows(
      await Promise.all(
        list.map(async (r) => {
          // The subject and body are not stored: they are rendered from the alerts when needed.
          const preview =
            r.status === 'queued'
              ? await renderOutboxMessage(db, r, {
                  pharmacyName,
                  nowMs,
                  showCosts: access(r.user_id).canSeeCosts,
                })
              : null;
          const count = (JSON.parse(r.alert_ids_json) as string[]).length;
          return {
            id: r.id,
            to: r.to_address,
            summary:
              r.kind === 'digest'
                ? `${r.period === 'weekly' ? 'Weekly' : 'Daily'} digest`
                : `Alert e-mail (${String(count)} alert${count === 1 ? '' : 's'})`,
            subject: preview?.subject ?? null,
            body: preview?.text ?? null,
            kind: r.kind,
            status: r.status,
            attempts: r.attempts,
            lastError: r.last_error,
            notBefore: r.not_before,
            createdAt: r.created_at,
            sentAt: r.sent_at,
          };
        }),
      ),
    );
    setTransport(await getEmailTransport().status());
  }, []);

  useEffect(() => {
    void load().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [load, version]);

  const act = async (
    fn: (ctx: CommandContext, h: Awaited<ReturnType<typeof getAppLedger>>) => Promise<void>,
  ) => {
    setError(null);
    try {
      const h = await getAppLedger();
      await fn(
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: h.deviceId,
          actorUserId: currentUserId(),
          nowMs: Date.now(),
        },
        h,
      );
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const nowIso = new Date().toISOString();
  const unavailable = transport && !transport.available ? transport.reason : null;

  return (
    <div className="space-y-3" data-testid="alerts-outbox">
      {unavailable && (
        <div
          data-testid="outbox-banner"
          className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
        >
          {unavailable}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {error}
        </div>
      )}
      {rows.length === 0 ? (
        <p data-testid="outbox-empty" className="text-sm text-slate-500">
          No e-mail has been queued. Turn on e-mail in Preferences to receive alerts by e-mail.
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="py-1">Created</th>
              <th>To</th>
              <th>Subject</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr
                key={r.id}
                data-testid="outbox-row"
                data-status={r.status}
                className="border-b border-slate-100 align-top"
              >
                <td className="py-1.5 text-xs text-slate-500">{formatKampala(r.createdAt)}</td>
                <td>{r.to}</td>
                <td>
                  {r.subject ?? r.summary}
                  {r.lastError && r.status !== 'sent' && (
                    <div className="text-xs text-red-600">{r.lastError}</div>
                  )}
                </td>
                <td data-testid="outbox-status">{statusLabel(r, transport, nowIso)}</td>
                <td className="space-x-1 text-right">
                  {r.status === 'queued' &&
                    unavailable &&
                    r.subject !== null &&
                    r.body !== null && (
                      <>
                        <a
                          data-testid="outbox-mailto"
                          href={`mailto:${r.to}?subject=${encodeURIComponent(r.subject)}&body=${encodeURIComponent(r.body.slice(0, 1800))}`}
                          className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50"
                        >
                          Open in mail app
                        </a>
                        <button
                          type="button"
                          data-testid="outbox-mark-sent"
                          onClick={() =>
                            void act((ctx, h) => markOutboxSentManually(h.bus, ctx, r.id))
                          }
                          className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50"
                        >
                          Mark as sent
                        </button>
                      </>
                    )}
                  {r.status === 'failed' && (
                    <button
                      type="button"
                      data-testid="outbox-retry"
                      onClick={() => void act((ctx, h) => requeueOutboxMessage(h.bus, ctx, r.id))}
                      className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50"
                    >
                      Try again
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

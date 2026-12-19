import {
  AUDIT_CATEGORY_LABELS,
  checkProjectionsAgainstOps,
  listAuditEntries,
  verifyLedgerIntegrity,
  type AuditCategory,
  type AuditEntry,
  type LedgerIntegrityReport,
  type ReplayCheckReport,
} from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { useAuth } from './context.js';

const CATEGORIES = Object.keys(AUDIT_CATEGORY_LABELS) as AuditCategory[];

function kampalaStamp(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

/**
 * Audit trail, generated from the ops themselves (PLAN §13): who did what, when, and who approved
 * it. There is nothing to switch on and nothing separate to keep in step, because each row IS a
 * ledger op, and the integrity check verifies the hash chain over those same ops.
 */
export function AuditView() {
  const { can, service } = useAuth();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<{ hlc: string; id: string } | null>(null);
  const [category, setCategory] = useState<AuditCategory | ''>('');
  const [actor, setActor] = useState('');
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [text, setText] = useState('');
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [integrity, setIntegrity] = useState<LedgerIntegrityReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [fullCheck, setFullCheck] = useState<ReplayCheckReport | null>(null);
  const [fullProgress, setFullProgress] = useState<{ done: number; total: number } | null>(null);
  const [fullChecking, setFullChecking] = useState(false);

  const load = useCallback(
    async (more: boolean, cursor: { hlc: string; id: string } | null) => {
      setLoading(true);
      try {
        const { db } = await getAppLedger();
        const page = await listAuditEntries(db, {
          limit: 100,
          ...(category ? { categories: [category] } : {}),
          ...(actor ? { actorUserId: actor } : {}),
          ...(approvedOnly ? { approvedOnly: true } : {}),
          ...(text.trim() ? { text } : {}),
          ...(more && cursor ? { before: cursor } : {}),
        });
        setEntries((prev) => (more ? [...prev, ...page.entries] : page.entries));
        setNext(page.nextBefore);
      } finally {
        setLoading(false);
      }
    },
    [category, actor, approvedOnly, text],
  );

  useEffect(() => {
    void load(false, null);
  }, [load]);

  useEffect(() => {
    void service
      .listUsers()
      .then((u) => setUsers(u.map((x) => ({ id: x.id, name: x.displayName }))));
  }, [service]);

  if (!can('audit.view')) {
    return (
      <div role="alert" data-testid="audit-denied" className="text-sm text-slate-600">
        Your role cannot view the audit trail.
      </div>
    );
  }

  const runIntegrity = async () => {
    setChecking(true);
    try {
      const { db, deviceId } = await getAppLedger();
      setIntegrity(await verifyLedgerIntegrity(db, { localDeviceId: deviceId }));
    } finally {
      setChecking(false);
    }
  };

  // The full check rebuilds every total from the records (slow on a big ledger) and compares it
  // with what is saved; nothing saved is changed by it.
  const runFullCheck = async () => {
    setFullChecking(true);
    setFullCheck(null);
    setFullProgress(null);
    try {
      const { db, replayRunner } = await getAppLedger();
      setFullCheck(
        await checkProjectionsAgainstOps(db, {
          runner: replayRunner,
          onProgress: (done, total) => setFullProgress({ done, total }),
        }),
      );
    } finally {
      setFullChecking(false);
      setFullProgress(null);
    }
  };

  const sel = 'rounded border border-slate-300 px-2 py-1 text-sm';
  return (
    <div className="space-y-4" data-testid="audit-view">
      <div className="flex flex-wrap items-end gap-3">
        <h2 className="text-lg font-semibold mr-2">Audit trail</h2>
        <label className="text-xs text-slate-600">
          Area
          <select
            data-testid="audit-category"
            className={`${sel} ml-1`}
            value={category}
            onChange={(e) => setCategory(e.target.value as AuditCategory | '')}
          >
            <option value="">Everything (except alert chatter)</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {AUDIT_CATEGORY_LABELS[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Person
          <select
            data-testid="audit-actor"
            className={`${sel} ml-1`}
            value={actor}
            onChange={(e) => setActor(e.target.value)}
          >
            <option value="">Anyone</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-xs text-slate-600">
          <input
            type="checkbox"
            data-testid="audit-approved"
            checked={approvedOnly}
            onChange={(e) => setApprovedOnly(e.target.checked)}
          />
          Only approved by a second person
        </label>
        <input
          data-testid="audit-text"
          className={sel}
          placeholder="Search the description"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="button"
          data-testid="audit-verify"
          onClick={() => void runIntegrity()}
          disabled={checking}
          className="ml-auto rounded-lg border border-slate-400 px-3 py-1.5 text-sm"
        >
          {checking ? 'Checking…' : 'Verify ledger integrity'}
        </button>
        <button
          type="button"
          data-testid="audit-full-check"
          title="Rebuilds every total from the records and compares. Sales wait until it ends."
          onClick={() => void runFullCheck()}
          disabled={fullChecking}
          className="rounded-lg border border-slate-400 px-3 py-1.5 text-sm"
        >
          {fullChecking
            ? fullProgress
              ? `Checking ${String(fullProgress.done)} of ${String(fullProgress.total)}…`
              : 'Checking…'
            : 'Full check (slow)'}
        </button>
      </div>

      {fullCheck && (
        <div
          role="status"
          data-testid="audit-full-check-result"
          className={`rounded-lg border px-3 py-2 text-sm ${
            fullCheck.valid
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          {fullCheck.valid ? (
            `Full check: every total rebuilt from ${String(fullCheck.replayedOps)} records matches what is saved.`
          ) : (
            <>
              <p className="font-semibold">
                PROBLEM: some saved figures do not match what the records give.
              </p>
              <p className="text-xs">
                Keep this computer as it is and ask your support contact before going on.
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5" data-testid="audit-full-check-tables">
                {fullCheck.differences.map((d) => (
                  <li key={d.table}>
                    {d.table.replace(/_/g, ' ')}: {d.unexplainedRows} saved row(s) not from a
                    record, {d.missingRows} row(s) missing
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      {integrity && (
        <div
          role="status"
          data-testid="audit-integrity"
          className={`rounded-lg border px-3 py-2 text-sm ${
            integrity.valid
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : waitingOnly(integrity)
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          {waitingOnly(integrity)
            ? `Not yet complete: ${String(integrity.pendingScrubs.length)} patient record(s) another device erased are waiting for that device's erase record, which has not arrived yet. Sync it; if it does not arrive, sync stops and says so.`
            : integrity.valid
              ? `Intact: ${String(integrity.checkedOps)} records checked, none altered.${
                  integrity.linkOnlyOps > 0
                    ? ` (${String(integrity.linkOnlyOps)} records are checked by their place in the chain only: sign-in records restored from a backup, which never hold PINs or passwords, and patient records erased on request, which no longer hold personal data.)`
                    : ''
                }`
              : `PROBLEM: ${String(integrity.hashChainErrors.length)} record(s) failed the hash check and ${String(integrity.stockMismatches.length)} stock level(s) do not match their movements.`}
        </div>
      )}

      {integrity && integrity.businessWarnings.length > 0 && (
        <div
          role="note"
          data-testid="audit-business-warnings"
          className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
        >
          <p className="font-semibold">
            Worth a look: {integrity.businessWarnings.length} record(s) do not add up.
          </p>
          <p className="text-xs">
            They were written before these checks existed, or came from another till. Nothing is
            blocked and the records stay as they are.
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {integrity.businessWarnings.slice(0, 20).map((w, i) => (
              <li key={`${w.kind}:${w.ref}:${String(i)}`}>{w.detail}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full text-sm" data-testid="audit-table">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">When (Kampala)</th>
              <th className="px-3 py-2">Who</th>
              <th className="px-3 py-2">Approved by</th>
              <th className="px-3 py-2">What</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {entries.map((e) => (
              <tr key={e.opId} data-testid="audit-row">
                <td className="whitespace-nowrap px-3 py-1.5 font-mono text-xs">
                  {kampalaStamp(e.atMs)}
                </td>
                <td className="px-3 py-1.5">{e.actorName}</td>
                <td className="px-3 py-1.5">{e.approverName ?? ''}</td>
                <td className="px-3 py-1.5">{e.summary}</td>
              </tr>
            ))}
            {entries.length === 0 && !loading && (
              <tr>
                <td colSpan={4} className="px-3 py-6 text-center text-slate-500">
                  Nothing matches.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {next && (
        <button
          type="button"
          data-testid="audit-more"
          disabled={loading}
          onClick={() => void load(true, next)}
          className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
        >
          Older records
        </button>
      )}
    </div>
  );
}

/** Not valid only because erased patient records wait for their erase from another device. */
function waitingOnly(r: LedgerIntegrityReport): boolean {
  return (
    !r.valid &&
    r.pendingScrubs.length > 0 &&
    r.hashChainErrors.length === 0 &&
    r.stockMismatches.length === 0 &&
    r.unfinishedRestores === 0
  );
}

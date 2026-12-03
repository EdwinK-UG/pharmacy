import { useState } from 'react';
import { useAuth } from '../auth/context.js';
import { saveFile } from '../files/save-file.js';
import {
  applySetupTemplate,
  buildSetupTemplate,
  describeRoleChanges,
  describeTemplate,
  MAX_TEMPLATE_BYTES,
  parseSetupTemplate,
  serializeSetupTemplate,
  type SetupTemplate,
} from './setup-template.js';

/**
 * Setup template (PRINT1), in Users and roles: save this install's printer, alert and role
 * configuration to one file, and load such a file on a new client install. No people, sales,
 * products, licence or identity travel in it.
 */
export function SetupTemplatePanel({ onApplied }: { onApplied: () => Promise<void> | void }) {
  const { context, roleTable } = useAuth();
  const [pending, setPending] = useState<SetupTemplate | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = (e: unknown) =>
    setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });

  const exportIt = async () => {
    setMessage(null);
    setBusy(true);
    try {
      const t = await buildSetupTemplate();
      const saved = await saveFile(
        'dawatill-setup.json',
        serializeSetupTemplate(t),
        'application/json',
      );
      setMessage({
        ok: true,
        text: `Saved ${saved.fileName}${saved.savedTo ? ` to ${saved.savedTo}` : ''}. It holds printer, alert and role settings only: no people, sales, products or licence.`,
      });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const pick = async (file: File | null) => {
    setMessage(null);
    setPending(null);
    if (!file) return;
    try {
      if (file.size > MAX_TEMPLATE_BYTES) {
        throw new Error('That file is too large to be a setup template.');
      }
      setPending(parseSetupTemplate(await file.text()));
    } catch (e) {
      fail(e);
    }
  };

  const apply = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      const r = await applySetupTemplate(pending, context);
      await onApplied();
      setPending(null);
      setMessage({
        ok: r.problems.length === 0,
        text:
          `Setup loaded: ${String(r.alertsApplied)} alert rule(s), ${String(r.rolesApplied)} role(s), printer settings.` +
          (r.problems.length > 0 ? ` Not applied: ${r.problems.join(' ')}` : ''),
      });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const btn = 'rounded border border-slate-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50';
  return (
    <section className="space-y-2" data-testid="setup-template">
      <h3 className="font-semibold">Setup template</h3>
      <p className="max-w-xl text-sm text-slate-600">
        Save this install&rsquo;s printer model, receipt footer, alert levels and role changes to
        one file, and load it on a new client install to set it up in one step. It holds no people,
        sales, products, licence or printer names, so it is safe to e-mail. Check the receipt footer
        first: it is your own wording.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="setup-export"
          className={btn}
          disabled={busy}
          onClick={() => void exportIt()}
        >
          Save setup template
        </button>
        <label className={`${btn} cursor-pointer`}>
          Load a setup template…
          <input
            data-testid="setup-import"
            type="file"
            accept=".json,application/json"
            className="sr-only"
            onChange={(e) => {
              void pick(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      {pending && (
        <div
          data-testid="setup-preview"
          className="space-y-2 rounded border border-slate-300 p-3 text-sm"
        >
          <p className="font-medium">This file will set up:</p>
          <ul className="list-disc pl-5">
            {describeTemplate(pending).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {pending.roles.length > 0 && (
            <div
              data-testid="setup-role-changes"
              className="rounded bg-amber-50 p-2 text-amber-900"
            >
              <p className="font-medium">What the roles in this file would change:</p>
              <ul className="list-disc pl-5">
                {describeRoleChanges(pending, roleTable).map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-slate-600">
            Alert rules and roles in the same places are replaced; this device&rsquo;s printer names
            and your dispenser initials are kept.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="setup-apply"
              className={btn}
              disabled={busy}
              onClick={() => void apply()}
            >
              Load it
            </button>
            <button type="button" className={btn} onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {message && (
        <p
          role={message.ok ? 'status' : 'alert'}
          data-testid="setup-message"
          className={`text-sm ${message.ok ? 'text-emerald-700' : 'text-red-700'}`}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

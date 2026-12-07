import {
  parseUgandaPhone,
  formatUgandaPhone,
  loadPatientRow,
  patientRef,
  searchPatients,
  type PatientListRow,
} from '@dawa/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { Banner, Button, FieldLabel, GlassPanel, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { addPatientBasics } from './data.js';
import { OwedErasuresBanner } from './OwedErasuresBanner.js';
import { PatientDetailsPanel } from './PatientDetails.js';
import { InfoTip } from '../ui/InfoTip.js';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Patients (retail clients), PT1. A list you can search by name or phone, a form to add one, and
 * the selected patient on the right. See `PatientDetails.tsx` for what each role sees.
 */
export function PatientsView() {
  const { user, can } = useAuth();
  const canView = can('patients.view');
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<PatientListRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<PatientListRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const seq = useRef(0);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    const mine = (seq.current += 1);
    const id = window.setTimeout(() => {
      void (async () => {
        const { db } = await getAppLedger();
        const found = await searchPatients(db, user?.id, query, { limit: 50 });
        if (mine === seq.current) setRows(found);
      })().catch((err: unknown) => setError(errorText(err)));
    }, 80);
    return () => window.clearTimeout(id);
  }, [query, user?.id, version]);

  useEffect(() => {
    if (!selectedId) {
      setSelected(null);
      return;
    }
    void (async () => {
      const { db } = await getAppLedger();
      setSelected(await loadPatientRow(db, user?.id, selectedId));
    })().catch((err: unknown) => setError(errorText(err)));
  }, [selectedId, user?.id, version]);

  return (
    <div className="space-y-5" data-area="sales" data-testid="patients-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-1">
            <h2 className="text-2xl font-bold">Patients</h2>
            <InfoTip>
              Retail clients. Health details are private: only people with permission can open them,
              and every opening is recorded.
            </InfoTip>
          </div>
        </div>
        <Button
          variant="primary"
          data-testid="patients-add"
          onClick={() => {
            setAdding(true);
            setSelectedId(null);
          }}
        >
          <Icon name="plus" size={16} />
          Add patient
        </Button>
      </div>

      <OwedErasuresBanner />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,22rem)_1fr]">
        <GlassPanel className="space-y-3 p-4">
          <div>
            <FieldLabel htmlFor="patients-search">Find by name or phone</FieldLabel>
            <input
              id="patients-search"
              data-testid="patients-search"
              className="ds-input w-full"
              autoComplete="off"
              placeholder="Jane, or 0772…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <ul
            data-testid="patients-list"
            className="divide-y divide-[var(--glass-border,rgba(0,0,0,0.08))]"
          >
            {rows.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  data-testid="patients-row"
                  aria-current={selectedId === r.id ? 'true' : undefined}
                  className="flex w-full items-center justify-between gap-2 py-2 text-left hover:underline aria-[current=true]:font-semibold"
                  onClick={() => {
                    setAdding(false);
                    setSelectedId(r.id);
                  }}
                >
                  <span>
                    <span className="block">{r.name}</span>
                    <span className="block text-xs text-fg-3">
                      {r.phone ? formatUgandaPhone(r.phone) : 'no phone'} · {patientRef(r.id)}
                    </span>
                  </span>
                  {r.consentContact && <Pill tone="ok">Contact OK</Pill>}
                </button>
              </li>
            ))}
            {rows.length === 0 && (
              <li className="py-3 text-sm text-fg-3" data-testid="patients-empty">
                {query.trim() === ''
                  ? 'No patients yet.'
                  : 'Nobody matches. Add them with the button above.'}
              </li>
            )}
          </ul>
        </GlassPanel>

        <GlassPanel className="p-5">
          {adding ? (
            <NewPatient
              onCancel={() => setAdding(false)}
              onSaved={(id) => {
                setAdding(false);
                setSelectedId(id);
                refresh();
              }}
            />
          ) : selected ? (
            <PatientDetailsPanel
              row={selected}
              onChanged={refresh}
              onErased={() => {
                setSelectedId(null);
                refresh();
              }}
            />
          ) : (
            <p className="text-sm text-fg-3" data-testid="patients-none-selected">
              Pick a patient on the left, or add a new one.
              {!canView ? ' You can see names and phone numbers.' : ''}
            </p>
          )}
        </GlassPanel>
      </div>
      {error && (
        <Banner tone="expired" role="alert">
          {error}
        </Banner>
      )}
    </div>
  );
}

function NewPatient({
  onCancel,
  onSaved,
}: {
  onCancel: () => void;
  onSaved: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState<string | null>(null);
  const check = phone.trim() === '' ? null : parseUgandaPhone(phone);
  const save = async () => {
    setError(null);
    if (name.trim() === '') return setError('A patient needs a name.');
    if (check && !check.ok) return setError(check.reason);
    try {
      onSaved(await addPatientBasics({ name, phoneE164: check?.ok ? check.e164 : null }));
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <form
      className="space-y-3"
      data-testid="new-patient"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 className="text-xl font-bold">New patient</h3>
      <p className="text-sm text-fg-3">
        Only the name is needed. Health details can be added afterwards, once the patient has agreed
        to us keeping their records.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <FieldLabel htmlFor="np-name">Name</FieldLabel>
          <input
            id="np-name"
            data-testid="np-name"
            className="ds-input w-full"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div>
          <FieldLabel htmlFor="np-phone">Phone (optional)</FieldLabel>
          <input
            id="np-phone"
            data-testid="np-phone"
            className="ds-input w-full"
            inputMode="tel"
            placeholder="0772 123 456"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          {check && !check.ok && (
            <p className="mt-1 text-xs text-[var(--st-expired-ink)]" data-testid="np-phone-error">
              {check.reason}
            </p>
          )}
          {check?.ok && <p className="mt-1 text-xs text-fg-3">Saved as {check.e164}</p>}
        </div>
      </div>
      {error && (
        <div role="alert" className="text-sm text-[var(--st-expired-ink)]">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" data-testid="np-save">
          Save patient
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

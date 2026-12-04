import {
  formatUgandaPhone,
  parseUgandaPhone,
  searchPatients,
  type PatientListRow,
} from '@dawa/core';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { Button, GlassPanel, Pill } from '../ui/components.js';
import { addPatientBasics } from './data.js';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The customer bar on Sell (F2). Typing searches the patients by name or phone; picking one links
 * the sale to them and puts their name on the label. A new person is added by name and phone
 * without leaving the till. Without `patients.lookup` it is the old free-text label, nothing more.
 */
export function SellPatientBar({
  label,
  patientId,
  inputRef,
  onChange,
  onClose,
  onPrescription,
}: {
  label: string;
  patientId: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (label: string, patientId: string | null) => void;
  onClose: () => void;
  /** Opens "Photograph prescription" (shown to people who may record prescriptions). */
  onPrescription?: () => void;
}) {
  const { user, can } = useAuth();
  const enabled = can('patients.lookup') || can('patients.view');
  const [hits, setHits] = useState<PatientListRow[]>([]);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // The highlighted result (arrow keys) and whether Escape closed the list for what is typed now.
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const typed = patientId === null ? label.trim() : '';

  useEffect(() => {
    setActive(0);
    setDismissed(false);
  }, [typed]);

  useEffect(() => {
    if (!enabled || typed.length < 2) {
      setHits([]);
      return;
    }
    const mine = (seq.current += 1);
    const id = window.setTimeout(() => {
      void (async () => {
        const { db } = await getAppLedger();
        const found = await searchPatients(db, user?.id, typed, { limit: 6 });
        if (mine === seq.current) setHits(found);
      })().catch(() => undefined);
    }, 80);
    return () => window.clearTimeout(id);
  }, [typed, enabled, user?.id]);

  const listOpen = enabled && !patientId && hits.length > 0 && !dismissed;
  const phoneCheck = newPhone.trim() === '' ? null : parseUgandaPhone(newPhone);

  const startAdd = () => {
    const looksLikePhone = /^[+\d\s()-]+$/.test(typed) && /\d{4}/.test(typed);
    setNewName(looksLikePhone ? '' : typed);
    setNewPhone(looksLikePhone ? typed : '');
    setAdding(true);
    setError(null);
  };

  const saveNew = async () => {
    setError(null);
    if (newName.trim() === '') return setError('A patient needs a name.');
    if (phoneCheck && !phoneCheck.ok) return setError(phoneCheck.reason);
    try {
      const id = await addPatientBasics({
        name: newName,
        phoneE164: phoneCheck?.ok ? phoneCheck.e164 : null,
      });
      onChange(newName.trim(), id);
      setAdding(false);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <GlassPanel className="space-y-2 px-4 py-2.5 text-xs" data-testid="pos-customer-bar">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="pos-customer" className="ds-field-label !mb-0">
          Customer (Optional):
        </label>
        <input
          ref={inputRef}
          id="pos-customer"
          type="text"
          value={label}
          onChange={(e) => onChange(e.target.value, null)}
          role="combobox"
          aria-label="Customer"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls="pos-patient-listbox"
          aria-activedescendant={listOpen ? `pos-patient-opt-${String(active)}` : undefined}
          onKeyDown={(e) => {
            if (!listOpen) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((i) => Math.min(i + 1, hits.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              const hit = hits[active];
              if (hit) {
                e.preventDefault();
                onChange(hit.name, hit.id);
              }
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setDismissed(true);
            }
          }}
          placeholder="Name or phone (leave blank for anonymous sale)"
          autoComplete="off"
          className="ds-input !min-h-9 max-sm:!min-h-11 min-w-48 flex-1 !text-xs max-sm:!text-base"
        />
        {patientId && (
          <Pill tone="ok" data-testid="pos-patient-linked">
            Patient linked
          </Pill>
        )}
        {onPrescription && can('patients.edit') && (
          <Button
            size="sm"
            className="max-sm:!min-h-11"
            data-testid="pos-photograph-rx"
            onClick={onPrescription}
          >
            Photograph prescription
          </Button>
        )}
        <Button variant="ghost" size="sm" className="max-sm:!min-h-11" onClick={onClose}>
          Done
        </Button>
      </div>
      {listOpen && (
        <ul
          role="listbox"
          id="pos-patient-listbox"
          aria-label="Matching patients"
          className="space-y-1"
          data-testid="pos-patient-hits"
        >
          {hits.map((h, i) => (
            <li
              key={h.id}
              id={`pos-patient-opt-${String(i)}`}
              role="option"
              aria-selected={i === active}
              data-testid="pos-patient-hit"
              data-active={i === active ? 'true' : undefined}
              className="flex w-full cursor-pointer items-center justify-between rounded px-2 py-1 max-sm:min-h-11 max-sm:py-2 max-sm:text-base text-left hover:bg-[var(--st-ok-soft,rgba(0,0,0,0.05))] data-[active=true]:bg-[var(--st-ok-soft,rgba(0,0,0,0.08))] data-[active=true]:font-semibold"
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(h.name, h.id);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span>{h.name}</span>
              <span className="text-fg-3">{h.phone ? formatUgandaPhone(h.phone) : 'no phone'}</span>
            </li>
          ))}
        </ul>
      )}
      {enabled && !patientId && typed.length >= 2 && !adding && (
        <Button
          size="sm"
          className="max-sm:!min-h-11"
          data-testid="pos-patient-new"
          onClick={startAdd}
        >
          + Add “{typed}” as a new patient
        </Button>
      )}
      {adding && (
        <form
          className="flex flex-wrap items-end gap-2"
          data-testid="pos-patient-form"
          onSubmit={(e) => {
            e.preventDefault();
            void saveNew();
          }}
        >
          <div>
            <label htmlFor="pos-np-name" className="ds-field-label">
              Name
            </label>
            <input
              id="pos-np-name"
              data-testid="pos-np-name"
              className="ds-input !min-h-9 max-sm:!min-h-11 !text-xs max-sm:!text-base"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="pos-np-phone" className="ds-field-label">
              Phone
            </label>
            <input
              id="pos-np-phone"
              data-testid="pos-np-phone"
              className="ds-input !min-h-9 max-sm:!min-h-11 !text-xs max-sm:!text-base"
              inputMode="tel"
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-sm:!min-h-11"
            data-testid="pos-np-save"
          >
            Save patient
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="max-sm:!min-h-11"
            onClick={() => setAdding(false)}
          >
            Cancel
          </Button>
          {(error ?? (phoneCheck && !phoneCheck.ok ? phoneCheck.reason : null)) && (
            <span role="alert" className="text-[var(--st-expired-ink)]">
              {error ?? (phoneCheck && !phoneCheck.ok ? phoneCheck.reason : '')}
            </span>
          )}
        </form>
      )}
    </GlassPanel>
  );
}

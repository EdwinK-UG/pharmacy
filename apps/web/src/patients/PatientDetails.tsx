import {
  ageYears,
  approximateDobFromAge,
  CONSENT_LABELS,
  formatUgandaPhone,
  loadPatientContacts,
  openPatientDetails,
  openPatientHistory,
  openPatientPrescriptions,
  viewPrescriptionImage,
  retainedPrescriptionNotice,
  parseUgandaPhone,
  patientRef,
  PATIENT_CONSENT_KINDS,
  PATIENT_SEXES,
  reloadPatientDetails,
  suggestAllergyClasses,
  type PatientConsentKind,
  type PatientDetails,
  type PatientListRow,
  type PatientPurchase,
  type StoredPrescription,
} from '@dawa/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { runWithApproval } from '../auth/with-approval.js';
import { getAppLedger } from '../db/client.js';
import { formatUgx, ugx } from '@dawa/core';
import { deskContext } from '../wholesale/ledger-ctx.js';
import { Icon } from '../ui/Icon.js';
import { Banner, Button, FieldLabel, Modal, Pill } from '../ui/components.js';
import { ContactPanel } from './ContactPanel.js';
import { PrescriptionFlow } from './PrescriptionFlow.js';
import {
  downloadPatientRecord,
  erasePatient,
  formatWhen,
  recordConsent,
  savePatientFields,
  todayIsoKampala,
} from './data.js';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * One patient. What shows depends on the signed-in user's permissions (decided again by the core on
 * every read and write):
 * - everyone with `patients.lookup`: name and phone, and the contact buttons;
 * - `patients.view`: health details and purchase history, each opened with a "this is recorded" step;
 * - `patients.edit`: change them and record consents;
 * - `patients.erase` (or an owner approving): erase on request.
 */
export function PatientDetailsPanel({
  row,
  onChanged,
  onErased,
}: {
  row: PatientListRow;
  onChanged: () => void;
  onErased: () => void;
}) {
  const auth = useAuth();
  const canView = auth.can('patients.view');
  const canEdit = auth.can('patients.edit');
  const [error, setError] = useState<string | null>(null);
  const [basicsName, setBasicsName] = useState(row.name);
  const [basicsPhone, setBasicsPhone] = useState(row.phone ? formatUgandaPhone(row.phone) : '');
  const [details, setDetails] = useState<PatientDetails | null>(null);
  // Bumped on every reload so the form below starts again from what is stored.
  const [detailsVersion, setDetailsVersion] = useState(0);
  const [history, setHistory] = useState<PatientPurchase[] | null>(null);
  const [contacts, setContacts] = useState<
    Array<{ channel: string; templateId: string; byUserId: string; at: string }>
  >([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [consentOpen, setConsentOpen] = useState(false);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [rxOpen, setRxOpen] = useState(false);
  const [rxList, setRxList] = useState<StoredPrescription[] | null>(null);
  /** The stored photo being looked at (a data URL), opened through the audited viewer. */
  const [rxPhoto, setRxPhoto] = useState<string | null>(null);
  const [retained, setRetained] = useState<{ count: number; until: string | null } | null>(null);

  useEffect(() => {
    setBasicsName(row.name);
    setBasicsPhone(row.phone ? formatUgandaPhone(row.phone) : '');
    setDetails(null);
    setHistory(null);
    setError(null);
    setConsentOpen(false);
    setEraseOpen(false);
    setRxOpen(false);
    setRxList(null);
    setRxPhoto(null);
  }, [row.id, row.name, row.phone]);

  useEffect(() => {
    if (!canView) return;
    void (async () => {
      const { db } = await getAppLedger();
      const users = await db.selectFrom('users').select(['id', 'display_name']).execute();
      setNames(new Map(users.map((u) => [u.id, u.display_name])));
      setContacts(await loadPatientContacts(db, auth.user?.id, row.id));
    })().catch(() => undefined);
  }, [canView, row.id, row.consentContact, auth.user?.id]);

  const phoneCheck = basicsPhone.trim() === '' ? null : parseUgandaPhone(basicsPhone);
  const basicsDirty =
    basicsName.trim() !== row.name ||
    (phoneCheck?.ok ? phoneCheck.e164 : null) !== row.phone ||
    (basicsPhone.trim() === '' && row.phone !== null);

  const saveBasics = async () => {
    setError(null);
    if (basicsName.trim() === '') return setError('A patient needs a name.');
    if (phoneCheck && !phoneCheck.ok) return setError(phoneCheck.reason);
    try {
      await savePatientFields(row.id, {
        name: basicsName.trim(),
        phone: phoneCheck?.ok ? phoneCheck.e164 : null,
      });
      onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const openDetails = async () => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      setDetails(await openPatientDetails(handle.bus, handle.db, ctx, row.id));
    } catch (err) {
      setError(errorText(err));
    }
  };

  const reload = useCallback(async () => {
    const { db } = await getAppLedger();
    setDetails(await reloadPatientDetails(db, auth.user?.id, row.id));
    setDetailsVersion((v) => v + 1);
    onChanged();
  }, [auth.user?.id, onChanged, row.id]);

  const [savedTo, setSavedTo] = useState<string | null>(null);
  const download = async () => {
    setError(null);
    try {
      setSavedTo(await downloadPatientRecord(row.id));
    } catch (err) {
      setError(errorText(err));
    }
  };

  const openHistory = async () => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      setHistory(await openPatientHistory(handle.bus, handle.db, ctx, row.id));
    } catch (err) {
      setError(errorText(err));
    }
  };

  const openRx = async () => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      setRxList(await openPatientPrescriptions(handle.bus, handle.db, ctx, row.id));
    } catch (err) {
      setError(errorText(err));
    }
  };

  /** Looks at a stored prescription photo: writes a `patient.accessed` op first (scope prescriptions). */
  const viewRxPhoto = async (prescriptionId: string) => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      const b64 = await viewPrescriptionImage(handle.bus, handle.db, ctx, prescriptionId);
      if (b64) setRxPhoto(`data:image/jpeg;base64,${b64}`);
      else setError('This prescription has no photo kept.');
    } catch (err) {
      setError(errorText(err));
    }
  };

  useEffect(() => {
    if (!eraseOpen || !canView) return;
    void (async () => {
      const { db } = await getAppLedger();
      setRetained(await retainedPrescriptionNotice(db, auth.user?.id, row.id));
    })().catch(() => undefined);
  }, [eraseOpen, canView, auth.user?.id, row.id]);

  const nameOf = (id: string | null) => (id ? (names.get(id) ?? id) : '');

  return (
    <div className="space-y-5" data-testid="patient-details">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xl font-bold" data-testid="patient-title">
            {row.name}
          </h3>
          <p className="text-xs text-fg-3">Record {patientRef(row.id)}</p>
        </div>
        <div className="flex gap-2">
          {row.consentContact && <Pill tone="ok">Can be contacted</Pill>}
          {!row.active && <Pill tone="neutral">Inactive</Pill>}
        </div>
      </div>

      <section className="space-y-2" aria-label="Name and phone">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="pd-name">Name</FieldLabel>
            <input
              id="pd-name"
              data-testid="pd-name"
              className="ds-input w-full"
              value={basicsName}
              readOnly={!canEdit}
              onChange={(e) => setBasicsName(e.target.value)}
            />
          </div>
          <div>
            <FieldLabel htmlFor="pd-phone">Phone</FieldLabel>
            <input
              id="pd-phone"
              data-testid="pd-phone"
              className="ds-input w-full"
              inputMode="tel"
              placeholder="0772 123 456"
              value={basicsPhone}
              readOnly={!canEdit}
              onChange={(e) => setBasicsPhone(e.target.value)}
              aria-invalid={phoneCheck !== null && !phoneCheck.ok}
            />
            {phoneCheck && !phoneCheck.ok && (
              <p className="mt-1 text-xs text-[var(--st-expired-ink)]" data-testid="pd-phone-error">
                {phoneCheck.reason}
              </p>
            )}
            {phoneCheck?.ok && <p className="mt-1 text-xs text-fg-3">Saved as {phoneCheck.e164}</p>}
          </div>
        </div>
        {!canEdit && (
          <p className="text-xs text-fg-3" data-testid="pd-basics-locked">
            Changing a patient’s name or number is for the pharmacist.
          </p>
        )}
        {canEdit && basicsDirty && (
          <Button
            variant="primary"
            size="sm"
            data-testid="pd-save-basics"
            onClick={() => void saveBasics()}
          >
            Save name and phone
          </Button>
        )}
      </section>

      <section className="space-y-2" aria-label="Contact">
        <h4 className="font-semibold">Contact</h4>
        <ContactPanel
          patientId={row.id}
          name={row.name}
          phoneE164={row.phone}
          contactConsent={row.consentContact}
          canRecordConsent={canEdit}
          onRecordConsent={() => {
            setConsentOpen(true);
            if (!details) void openDetails();
          }}
          onContacted={() => {
            onChanged();
            void (async () => {
              const { db } = await getAppLedger();
              if (canView) setContacts(await loadPatientContacts(db, auth.user?.id, row.id));
            })().catch(() => undefined);
          }}
        />
        {canView && contacts.length > 0 && (
          <ul className="text-xs text-fg-3" data-testid="contact-log">
            {contacts.slice(0, 5).map((c) => (
              <li key={`${c.at}-${c.channel}`}>
                Contacted via {c.channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} by{' '}
                {nameOf(c.byUserId)} on {formatWhen(c.at)}
              </li>
            ))}
          </ul>
        )}
      </section>

      {!canView && (
        <Banner tone="brand" data-testid="pd-limited">
          You can see names and phone numbers. Health details and purchase history are for the
          pharmacist.
        </Banner>
      )}

      {canView && !details && (
        <section className="space-y-2" aria-label="Health and personal details">
          <h4 className="font-semibold">Health and personal details</h4>
          <p className="text-sm text-fg-3">
            These are private health records. Opening them is written to the audit trail with your
            name and the time.
          </p>
          <Button data-testid="pd-open-details" onClick={() => void openDetails()}>
            Open health details
          </Button>
        </section>
      )}

      {canView && details && (
        <DetailsForm
          key={detailsVersion}
          details={details}
          canEdit={canEdit}
          todayIso={todayIsoKampala()}
          onSaved={() => void reload()}
          onError={setError}
        />
      )}

      {canView && details && (
        <ConsentSection
          details={details}
          canEdit={canEdit}
          nameOf={nameOf}
          forceOpen={consentOpen}
          onChanged={() => void reload()}
          onError={setError}
        />
      )}

      {canView && (
        <section className="space-y-2" aria-label="Purchase history">
          <h4 className="font-semibold">Purchase history</h4>
          {history === null ? (
            <>
              <p className="text-sm text-fg-3">
                What a person bought can show what they are treated for, so opening it is recorded.
              </p>
              <Button data-testid="pd-open-history" onClick={() => void openHistory()}>
                Show purchase history
              </Button>
            </>
          ) : history.length === 0 ? (
            <p className="text-sm text-fg-3" data-testid="pd-history-empty">
              No purchases linked to this patient yet. Pick the patient with F2 on the Sell screen.
            </p>
          ) : (
            <ul
              className="divide-y divide-[var(--glass-border,rgba(0,0,0,0.08))] text-sm"
              data-testid="pd-history"
            >
              {history.map((h) => (
                <li key={h.saleId} className="py-2">
                  <div className="flex justify-between gap-3">
                    <span className="font-medium">
                      {h.number}
                      {h.status !== 'completed' ? ` (${h.status})` : ''}
                    </span>
                    <span className="font-mono">{formatUgx(ugx(h.totalUgx))}</span>
                  </div>
                  <div className="text-xs text-fg-3">
                    {formatWhen(h.createdAt)} &middot;{' '}
                    {h.lines
                      .map((l) => `${String(l.qty)} ${l.unitLevel} ${l.productName}`)
                      .join(', ')}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {(canEdit || canView) && (
        <section className="space-y-2" aria-label="Prescriptions" data-testid="pd-prescriptions">
          <h4 className="font-semibold">Prescriptions</h4>
          {canEdit && (
            <Button data-testid="pd-photograph-rx" onClick={() => setRxOpen(true)}>
              <Icon name="camera" size={16} />
              Photograph prescription
            </Button>
          )}
          {canView &&
            (rxList === null ? (
              <div>
                <p className="mb-2 text-sm text-fg-3">
                  Prescriptions name the medicines a person takes, so opening the list is recorded.
                </p>
                <Button data-testid="pd-open-rx" onClick={() => void openRx()}>
                  Show prescriptions
                </Button>
              </div>
            ) : rxList.length === 0 ? (
              <p className="text-sm text-fg-3" data-testid="pd-rx-empty">
                No prescriptions kept for this patient yet.
              </p>
            ) : (
              <ul
                className="divide-y divide-[var(--glass-border,rgba(0,0,0,0.08))] text-sm"
                data-testid="pd-rx-list"
              >
                {rxList.map((r) => (
                  <li key={r.id} className="py-2">
                    <div className="font-medium">
                      {r.rxDate ?? 'undated'} · {r.prescriberName ?? 'prescriber not recorded'}
                      {r.status === 'fully_dispensed' ? ' · fully dispensed' : ''}
                    </div>
                    <div className="text-xs text-fg-3">
                      {r.items
                        .map((i) => `${i.drug}${i.strength ? ` ${i.strength}` : ''}`)
                        .join(', ')}{' '}
                      · supplied {String(r.timesDispensed)} of {String(1 + r.repeatsAllowed)} · kept
                      until {r.retainUntil}
                    </div>
                    {r.imageSha256 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`pd-rx-photo-${r.id}`}
                        onClick={() => void viewRxPhoto(r.id)}
                      >
                        View photo
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ))}
        </section>
      )}

      {canView && (
        <section className="space-y-2" aria-label="Copy of the record" data-testid="pd-access">
          <h4 className="font-semibold">Copy of this record</h4>
          <p className="text-sm text-fg-3">
            If the patient asks to see what we hold, save their record as a file to print or hand
            over. Saving it is recorded.
          </p>
          <Button data-testid="pd-download" onClick={() => void download()}>
            Save this patient’s record
          </Button>
          {savedTo && (
            <p className="text-xs text-fg-3" data-testid="pd-download-done">
              Saved: {savedTo}
            </p>
          )}
        </section>
      )}

      {canView && (
        <section
          className="space-y-2 border-t border-[var(--glass-border,rgba(0,0,0,0.08))] pt-4"
          aria-label="Erase"
        >
          <h4 className="font-semibold">Erase this patient</h4>
          <p className="text-sm text-fg-3">
            If the patient asks, their name, phone, address, health details and consents are removed
            from this record and from the saved history. The sales stay as business records, and
            prescription records that the law requires to be kept stay for the retention period.
          </p>
          <Button
            variant="danger"
            size="sm"
            data-testid="pd-erase"
            onClick={() => setEraseOpen(true)}
          >
            Erase on request
          </Button>
        </section>
      )}

      {rxPhoto && (
        <Modal label="Prescription photo" data-testid="pd-rx-photo-modal" className="space-y-3">
          <img
            src={rxPhoto}
            alt="The stored prescription"
            className="max-h-[75vh] w-full rounded border object-contain"
          />
          <Button data-testid="pd-rx-photo-close" onClick={() => setRxPhoto(null)}>
            Close
          </Button>
        </Modal>
      )}
      {rxOpen && (
        <PrescriptionFlow
          patient={{ id: row.id, name: row.name }}
          onSaved={() => {
            setRxList(null);
            if (details) void reload();
          }}
          onClose={() => {
            setRxOpen(false);
            setRxList(null);
          }}
        />
      )}

      {eraseOpen && (
        <EraseDialog
          row={row}
          retained={retained}
          onCancel={() => setEraseOpen(false)}
          onDone={() => {
            setEraseOpen(false);
            onErased();
          }}
        />
      )}

      {error && (
        <div role="alert" data-testid="pd-error" className="text-sm text-[var(--st-expired-ink)]">
          {error}
        </div>
      )}
    </div>
  );
}

/* Health and personal details ------------------------------------------------------------- */

function DetailsForm({
  details,
  canEdit,
  todayIso,
  onSaved,
  onError,
}: {
  details: PatientDetails;
  canEdit: boolean;
  todayIso: string;
  onSaved: () => void;
  onError: (msg: string | null) => void;
}) {
  const [sex, setSex] = useState(details.sex ?? '');
  const [dob, setDob] = useState(details.dateOfBirth ?? '');
  const [approx, setApprox] = useState(details.dobApproximate);
  const [age, setAge] = useState(
    details.dateOfBirth ? String(ageYears(details.dateOfBirth, todayIso) ?? '') : '',
  );
  const [address, setAddress] = useState(details.address ?? '');
  const [allergies, setAllergies] = useState(details.allergiesText ?? '');
  const [classes, setClasses] = useState<string[]>(details.allergyClasses);
  const [classDraft, setClassDraft] = useState('');
  const [conditions, setConditions] = useState(details.chronicConditions ?? '');
  const [notes, setNotes] = useState(details.notes ?? '');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const recordsOk = details.consents.records.granted;

  useEffect(() => {
    void getAppLedger()
      .then(({ db }) => suggestAllergyClasses(db))
      .then(setSuggestions, () => undefined);
  }, []);

  const addClass = (c: string) => {
    const t = c.trim();
    if (t !== '' && !classes.some((x) => x.toLowerCase() === t.toLowerCase())) {
      setClasses([...classes, t]);
    }
    setClassDraft('');
  };

  const changes = useMemo(() => {
    const out: Record<string, unknown> = {};
    const nul = (s: string) => (s.trim() === '' ? null : s.trim());
    if ((nul(sex) ?? null) !== details.sex) out['sex'] = nul(sex);
    const wantDob =
      approx && age.trim() !== '' ? approximateDobFromAge(Number(age), todayIso) : nul(dob);
    if (wantDob !== details.dateOfBirth) out['dateOfBirth'] = wantDob;
    if (approx !== details.dobApproximate && wantDob !== null) out['dobApproximate'] = approx;
    if (nul(address) !== details.address) out['address'] = nul(address);
    if (nul(allergies) !== details.allergiesText) out['allergiesText'] = nul(allergies);
    if (JSON.stringify(classes) !== JSON.stringify(details.allergyClasses))
      out['allergyClasses'] = classes;
    if (nul(conditions) !== details.chronicConditions) out['chronicConditions'] = nul(conditions);
    if (nul(notes) !== details.notes) out['notes'] = nul(notes);
    return out;
  }, [sex, dob, approx, age, address, allergies, classes, conditions, notes, details, todayIso]);

  const save = async () => {
    onError(null);
    try {
      await savePatientFields(details.id, changes);
      onSaved();
    } catch (err) {
      onError(errorText(err));
    }
  };

  const ro = !canEdit;
  const healthRo = ro || !recordsOk;
  return (
    <section className="space-y-3" aria-label="Health and personal details" data-testid="pd-form">
      <h4 className="font-semibold">Health and personal details</h4>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <FieldLabel htmlFor="pd-sex">Sex (optional)</FieldLabel>
          <select
            id="pd-sex"
            data-testid="pd-sex"
            className="ds-input w-full"
            disabled={ro}
            value={sex}
            onChange={(e) => setSex(e.target.value)}
          >
            <option value="">Not recorded</option>
            {PATIENT_SEXES.map((s) => (
              <option key={s} value={s}>
                {s[0]?.toUpperCase()}
                {s.slice(1)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <FieldLabel htmlFor="pd-dob">{approx ? 'Age in years' : 'Date of birth'}</FieldLabel>
          {approx ? (
            <input
              id="pd-age"
              data-testid="pd-age"
              className="ds-input w-full"
              inputMode="numeric"
              disabled={ro}
              value={age}
              onChange={(e) => setAge(e.target.value.replace(/\D/g, '').slice(0, 3))}
            />
          ) : (
            <input
              id="pd-dob"
              data-testid="pd-dob"
              className="ds-input w-full"
              type="date"
              disabled={ro}
              max={todayIso}
              value={dob}
              onChange={(e) => setDob(e.target.value)}
            />
          )}
          <label className="mt-1 flex items-center gap-2 text-xs text-fg-3">
            <input
              type="checkbox"
              data-testid="pd-age-only"
              disabled={ro}
              checked={approx}
              onChange={(e) => setApprox(e.target.checked)}
            />
            I only know the age
          </label>
        </div>
      </div>
      <div>
        <FieldLabel htmlFor="pd-address">Address (optional)</FieldLabel>
        <input
          id="pd-address"
          data-testid="pd-address"
          className="ds-input w-full"
          disabled={ro}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
      </div>

      {!recordsOk && (
        <Banner tone="low" data-testid="pd-records-needed">
          Allergies, conditions and notes can only be saved after the patient agrees to us keeping
          their records. Record that below first.
        </Banner>
      )}
      <div>
        <FieldLabel htmlFor="pd-allergies">Allergies</FieldLabel>
        <input
          id="pd-allergies"
          data-testid="pd-allergies"
          className="ds-input w-full"
          disabled={healthRo}
          value={allergies}
          onChange={(e) => setAllergies(e.target.value)}
        />
      </div>
      <div>
        <FieldLabel htmlFor="pd-class-input">Drug classes the patient reacts to</FieldLabel>
        <div className="flex flex-wrap items-center gap-2" data-testid="pd-classes">
          {classes.map((c) => (
            <Pill key={c} tone="low">
              {c}
              {!healthRo && (
                <button
                  type="button"
                  aria-label={`Remove ${c}`}
                  className="ml-1"
                  onClick={() => setClasses(classes.filter((x) => x !== c))}
                >
                  &times;
                </button>
              )}
            </Pill>
          ))}
          {!healthRo && (
            <>
              <input
                id="pd-class-input"
                data-testid="pd-class-input"
                className="ds-input !min-h-9"
                list="pd-class-list"
                placeholder="Add a class"
                value={classDraft}
                onChange={(e) => setClassDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addClass(classDraft);
                  }
                }}
                onBlur={() => addClass(classDraft)}
              />
              <datalist id="pd-class-list">
                {suggestions.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </>
          )}
        </div>
      </div>
      <div>
        <FieldLabel htmlFor="pd-conditions">Long-term conditions</FieldLabel>
        <input
          id="pd-conditions"
          data-testid="pd-conditions"
          className="ds-input w-full"
          disabled={healthRo}
          value={conditions}
          onChange={(e) => setConditions(e.target.value)}
        />
      </div>
      <div>
        <FieldLabel htmlFor="pd-notes">Notes</FieldLabel>
        <textarea
          id="pd-notes"
          data-testid="pd-notes"
          className="ds-input min-h-20 w-full"
          disabled={healthRo}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>
      {canEdit && Object.keys(changes).length > 0 && (
        <Button variant="primary" data-testid="pd-save-details" onClick={() => void save()}>
          Save details
        </Button>
      )}
    </section>
  );
}

/* Consents ---------------------------------------------------------------------------------- */

function ConsentSection({
  details,
  canEdit,
  nameOf,
  forceOpen,
  onChanged,
  onError,
}: {
  details: PatientDetails;
  canEdit: boolean;
  nameOf: (id: string | null) => string;
  forceOpen: boolean;
  onChanged: () => void;
  onError: (msg: string | null) => void;
}) {
  const [how, setHow] = useState<'verbal' | 'written' | 'on_screen'>('verbal');
  const [clearedNote, setClearedNote] = useState(false);
  const set = async (kind: PatientConsentKind, granted: boolean) => {
    onError(null);
    setClearedNote(false);
    try {
      await recordConsent(details.id, kind, granted, how);
      if (kind === 'records' && !granted) setClearedNote(true);
      onChanged();
    } catch (err) {
      onError(errorText(err));
    }
  };
  const explain: Record<PatientConsentKind, string> = {
    records:
      'Needed before allergies, conditions or notes can be saved. Without it only the name and phone are kept.',
    contact: 'Needed before the WhatsApp and SMS buttons work. Separate from the records consent.',
    cloud_reading:
      'Allows a photo of this patient’s prescription to be read by the online reader. Separate and optional.',
  };
  return (
    <section
      className="space-y-3"
      aria-label="Consents"
      data-testid="pd-consents"
      data-open={forceOpen ? '' : undefined}
    >
      <h4 className="font-semibold">Consents</h4>
      <p className="text-sm text-fg-3">
        Ask the patient, then record their answer. Each consent is separate and can be withdrawn at
        any time.
      </p>
      {canEdit && (
        <div className="flex items-center gap-2 text-sm">
          <FieldLabel htmlFor="pd-consent-how" className="!mb-0">
            Given
          </FieldLabel>
          <select
            id="pd-consent-how"
            data-testid="pd-consent-how"
            className="ds-input !min-h-9"
            value={how}
            onChange={(e) => setHow(e.target.value as typeof how)}
          >
            <option value="verbal">verbally</option>
            <option value="written">in writing</option>
            <option value="on_screen">on this screen</option>
          </select>
        </div>
      )}
      {clearedNote && (
        <Banner tone="low" data-testid="consent-cleared-note">
          Consent withdrawn: the allergies, drug classes, conditions and notes were cleared from
          this record. To also remove them from the saved history, erase the patient below.
        </Banner>
      )}
      <ul className="space-y-3">
        {PATIENT_CONSENT_KINDS.map((kind) => {
          const c = details.consents[kind];
          return (
            <li
              key={kind}
              className="flex flex-wrap items-start justify-between gap-3"
              data-testid={`consent-${kind}`}
            >
              <div className="max-w-md">
                <div className="font-medium">{CONSENT_LABELS[kind]}</div>
                <div className="text-xs text-fg-3">{explain[kind]}</div>
                <div className="mt-1 text-xs" data-testid={`consent-${kind}-state`}>
                  {c.granted
                    ? `Given — recorded by ${nameOf(c.byUserId)} on ${formatWhen(c.at)}`
                    : 'Not given'}
                </div>
              </div>
              {canEdit &&
                (c.granted ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`consent-${kind}-withdraw`}
                    onClick={() => void set(kind, false)}
                  >
                    Withdraw
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`consent-${kind}-give`}
                    onClick={() => void set(kind, true)}
                  >
                    Record consent
                  </Button>
                ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/* Erase ------------------------------------------------------------------------------------- */

function EraseDialog({
  row,
  retained,
  onCancel,
  onDone,
}: {
  row: PatientListRow;
  retained: { count: number; until: string | null } | null;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { requestApproval } = useAuth();
  const [typed, setTyped] = useState('');
  const [basis, setBasis] = useState<'patient_request' | 'consent_withdrawn' | 'other'>(
    'patient_request',
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ok = typed.trim().toLowerCase() === 'erase';
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await runWithApproval(
        requestApproval,
        (approver) => erasePatient(row.id, basis, approver).then(() => true),
        null,
        `Erase the record of ${row.name} and remove their personal data from the saved history.`,
      );
      if (done) onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal label="Erase patient" size="sm" data-testid="erase-dialog" className="space-y-3">
      <h4 className="text-lg font-bold">Erase {row.name}?</h4>
      <p className="text-sm">
        This cannot be undone. Their name, phone, address, health details and consents are removed
        from this record and from the saved history. Sales stay as business records without their
        name. Prescription records the law requires us to keep are kept until the retention period
        ends.
      </p>
      {retained && retained.count > 0 && (
        <Banner tone="low" data-testid="erase-retained">
          {String(retained.count)} prescription record{retained.count === 1 ? '' : 's'} for this
          patient will be kept until {retained.until}.
        </Banner>
      )}
      <div>
        <FieldLabel htmlFor="erase-basis">Why</FieldLabel>
        <select
          id="erase-basis"
          className="ds-input w-full"
          value={basis}
          onChange={(e) => setBasis(e.target.value as typeof basis)}
        >
          <option value="patient_request">The patient asked</option>
          <option value="consent_withdrawn">The patient withdrew consent</option>
          <option value="other">Other</option>
        </select>
      </div>
      <div>
        <FieldLabel htmlFor="erase-confirm">Type ERASE to confirm</FieldLabel>
        <input
          id="erase-confirm"
          data-testid="erase-confirm"
          className="ds-input w-full"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </div>
      {error && (
        <div role="alert" className="text-sm text-[var(--st-expired-ink)]">
          {error}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          variant="danger"
          data-testid="erase-submit"
          disabled={!ok || busy}
          onClick={() => void go()}
        >
          Erase patient
        </Button>
      </div>
    </Modal>
  );
}

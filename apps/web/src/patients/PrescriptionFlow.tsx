import {
  findSimilarPrescriptions,
  loadPatientRow,
  recordPrescription,
  reloadPatientDetails,
  type LedgerOpPayloadMap,
  type SimilarPrescription,
} from '@dawa/core';
import { CLOUD_IMAGE_LONG_EDGE, MAX_PRESCRIPTION_PHOTOS } from '@dawa/cloud-reading';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { currentReadingMode, loadCloudIdentity } from '../reading/identity.js';
import { readPrescriptionForPatient } from '../reading/prescription-read.js';
import { CloudReadError } from '../reading/policy.js';
import { resizeToJpeg } from '../reading/resize.js';
import { newReadSessionId } from '../reading/session-id.js';
import { Banner, Button, FieldLabel, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { deskContext } from '../wholesale/ledger-ctx.js';
import { archiveCopy } from './archive-copy.js';
import { blobToBase64, savePatientFields, todayIsoKampala } from './data.js';
import { RxMatchStep } from './RxMatchStep.js';
import type { ConfirmedMatch, MatchProduct } from './rx-match.js';
import {
  cartRequests,
  checklistOf,
  emptyForm,
  emptyItem,
  isCloudConsentRefusal,
  keepAsManualEntry,
  formFromCloud,
  patientFieldsFor,
  namesDiffer,
  patientSuggestions,
  payloadFromForm,
  type RxCartRequest,
  saveProblem,
  type PatientSuggestion,
  type RxForm,
  type RxItemForm,
} from './rx-form.js';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface RxPatient {
  id: string;
  name: string;
}

export type { RxCartRequest } from './rx-form.js';

/** Where to turn for DawaTill Plus: the licensed brand's own contact, never a hard-coded number. */
function contactText(): string {
  const c = __DAWA_BRAND__.contact;
  const parts = [c.phone, c.email, c.website].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' · ') : 'your DawaTill supplier';
}

const AMBER = { borderColor: 'var(--st-low-ink)', background: 'var(--st-low-soft)' } as const;

/**
 * Photograph a prescription, read it, check it, and keep it (PT1 part B, ADR-024).
 *
 * - **Capture**: camera or file, one to three photos of one prescription, resized like every other
 *   photo (`resizeToJpeg`). Photos from the Phone link would enter here: the seam is `initialFiles`
 *   (the link's relay carries `invoice` and `pack` items today; a `prescription` kind is future work).
 * - **Online reading only with consent**: the patient's "read my prescriptions online" consent must
 *   be on file, the shop must use cloud reading and the device must be online. Otherwise (or if the
 *   reader fails, or the licence has no cloud reading) the pharmacist types it with the photo beside
 *   the form. There is no offline reader for prescriptions.
 * - **Review**: photo beside editable fields; fields the reader was unsure of are amber; the s.20
 *   checklist; nothing is saved until the pharmacist confirms.
 * - **Confirm**: stores the photo locally, records the prescription, and updates the patient only with
 *   the fields the pharmacist ticks.
 */
export function PrescriptionFlow({
  patient,
  initialFiles = [],
  onClose,
  onSaved,
  onAddToCart,
  catalogue,
}: {
  patient: RxPatient | null;
  initialFiles?: File[];
  onClose: () => void;
  onSaved?: (prescriptionId: string) => void;
  /** On Sell: "Add items to cart". Receives the items that have a drug and a quantity. */
  onAddToCart?: (matches: ConfirmedMatch[], prescriptionId: string) => void;
  /** On Sell: the catalogue, for the per-line match step that comes before anything enters the cart. */
  catalogue?: {
    search: (query: string, limit: number) => Promise<ReadonlyArray<{ productId: string }>>;
    products: ReadonlyMap<string, MatchProduct>;
  };
}) {
  const { user } = useAuth();
  const [step, setStep] = useState<'capture' | 'reading' | 'review' | 'done' | 'match'>('capture');
  const [photos, setPhotos] = useState<Array<{ blob: Blob; url: string }>>([]);
  const [page, setPage] = useState(0);
  const [form, setForm] = useState<RxForm>(emptyForm);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cloudOk, setCloudOk] = useState<{ ok: boolean; why: string | null }>({
    ok: false,
    why: 'Checking…',
  });
  const [current, setCurrent] = useState<{
    address: string | null;
    dateOfBirth: string | null;
  } | null>(null);
  const [ticked, setTicked] = useState<PatientSuggestion['field'][]>([]);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [requests, setRequests] = useState<RxCartRequest[]>([]);
  const [consentGone, setConsentGone] = useState(false);
  const [similar, setSimilar] = useState<SimilarPrescription[]>([]);
  const photosRef = useRef(photos);
  photosRef.current = photos;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const today = todayIsoKampala();

  // Can the reader be used for THIS patient on THIS computer? (The Worker checks the licence.)
  useEffect(() => {
    let alive = true;
    void (async () => {
      const online = typeof navigator === 'undefined' ? true : navigator.onLine;
      if (!patient)
        return (
          alive &&
          setCloudOk({
            ok: false,
            why: 'Pick a patient first to use online reading, or enter the prescription by hand.',
          })
        );
      const { db } = await getAppLedger();
      const row = await loadPatientRow(db, user?.id, patient.id);
      if (!row?.consentCloudReading) {
        return (
          alive &&
          setCloudOk({
            ok: false,
            why: `${patient.name} has not agreed to online reading of their prescriptions, so it is entered by hand. Record their consent on their patient record if they agree.`,
          })
        );
      }
      if ((await currentReadingMode()) === 'offline') {
        return (
          alive &&
          setCloudOk({
            ok: false,
            why: 'This computer is set to offline reading, so the prescription is entered by hand.',
          })
        );
      }
      if (!online)
        return (
          alive &&
          setCloudOk({ ok: false, why: 'You are offline, so the prescription is entered by hand.' })
        );
      if (alive) setCloudOk({ ok: true, why: null });
    })().catch(
      () => alive && setCloudOk({ ok: false, why: 'Online reading is not available right now.' }),
    );
    return () => {
      alive = false;
    };
  }, [patient, user?.id]);

  useEffect(() => {
    if (!patient) return;
    void (async () => {
      const { db } = await getAppLedger();
      const d = await reloadPatientDetails(db, user?.id, patient.id);
      if (d) setCurrent({ address: d.address, dateOfBirth: d.dateOfBirth });
    })().catch(() => undefined);
  }, [patient, user?.id]);

  const addFiles = async (files: readonly File[]) => {
    setError(null);
    try {
      const room = MAX_PRESCRIPTION_PHOTOS - photos.length;
      const next: Array<{ blob: Blob; url: string }> = [];
      for (const f of files.slice(0, Math.max(0, room))) {
        const blob = await resizeToJpeg(f, CLOUD_IMAGE_LONG_EDGE.prescription);
        next.push({ blob, url: URL.createObjectURL(blob) });
      }
      setPhotos((p) => [...p, ...next]);
    } catch (err) {
      setError(errorText(err));
    }
  };

  useEffect(() => {
    if (initialFiles.length > 0) void addFiles(initialFiles);
    // Only on mount: the seam hands over the files once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every object URL is revoked when the flow closes (the ref always holds the current photos).
  useEffect(
    () => () => {
      for (const p of photosRef.current) URL.revokeObjectURL(p.url);
    },
    [],
  );

  const removePhoto = (p: { blob: Blob; url: string }) => {
    URL.revokeObjectURL(p.url);
    setPhotos((all) => all.filter((x) => x !== p));
  };

  const byHand = () => {
    setConsentGone(false);
    setForm(emptyForm());
    setStep('review');
  };

  const readOnline = async () => {
    setConsentGone(false);
    setError(null);
    setNotice(null);
    setStep('reading');
    try {
      const identity = await loadCloudIdentity();
      if (!identity) throw new CloudReadError('licence_invalid', 'No licence is installed');
      if (!patient) throw new CloudReadError('consent_required', 'No patient is selected');
      // The consent is read from the ledger before the upload and again after the answer.
      const r = await readPrescriptionForPatient(
        photos.map((p) => p.blob),
        newReadSessionId(),
        identity,
        { id: patient.id, actorUserId: user?.id },
      );
      // `source` follows the result: a read that arrived is `cloud`; everything else is `manual`.
      setForm(formFromCloud(r));
      setStep('review');
    } catch (err) {
      const code = err instanceof CloudReadError ? err.code : 'network';
      setNotice(
        code === 'consent_required' || code === 'consent_withdrawn'
          ? `${patient?.name ?? 'The patient'} has not agreed (or has just withdrawn their agreement) to online reading. Nothing was read or kept. Enter the prescription by hand; the photo is beside the form.`
          : code === 'not_entitled' || code === 'allowance_exhausted'
            ? `Online reading is part of DawaTill Plus. To add it, contact ${contactText()}. You can enter this prescription by hand now.`
            : 'Online reading did not work this time. Enter the prescription by hand; the photo is beside the form.',
      );
      setForm(emptyForm());
      setStep('review');
    }
  };

  const set = <K extends keyof RxForm>(k: K, v: RxForm[K]) => {
    setForm((f) => ({ ...f, [k]: v, amber: f.amber.filter((a) => a !== k) }));
  };
  const setItem = (key: string, k: keyof RxItemForm, v: string) =>
    setForm((f) => ({
      ...f,
      items: f.items.map((i) =>
        i.key === key ? { ...i, [k]: v, amber: i.amber.filter((a) => a !== k) } : i,
      ),
    }));

  const checklist = useMemo(() => checklistOf(form, today), [form, today]);
  const suggestions = useMemo(() => patientSuggestions(form, current), [form, current]);
  const problem = saveProblem(form);
  const drugsKey = form.items.map((i) => i.drug.trim().toLowerCase()).join('|');
  const nameClash = namesDiffer(form.patientName, patient?.name ?? null);

  // Before Confirm: has this patient already got a prescription that looks like this one?
  useEffect(() => {
    if (step !== 'review' || !patient) return;
    let alive = true;
    void (async () => {
      const { db } = await getAppLedger();
      const found = await findSimilarPrescriptions(db, user?.id, {
        patientId: patient.id,
        rxDate: form.rxDate.trim() === '' ? null : form.rxDate.trim(),
        prescriberName: form.prescriberName,
        drugs: form.items.map((i) => i.drug),
      });
      if (alive) setSimilar(found);
    })().catch(() => alive && setSimilar([]));
    return () => {
      alive = false;
    };
    // drugsKey stands for the drugs list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, patient, user?.id, form.rxDate, form.prescriberName, drugsKey]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      const first = photos[0];
      const jpegBase64 = first ? await blobToBase64(await archiveCopy(first.blob)) : null;
      const prescriptionId = `rx-${crypto.randomUUID()}`;
      const payload: Omit<LedgerOpPayloadMap['prescription.recorded'], 'imageSha256'> = (({
        imageSha256: _unused,
        ...rest
      }) => rest)(
        payloadFromForm(form, {
          prescriptionId,
          patientId: patient?.id ?? null,
          imageSha256: null,
          nowIso: new Date().toISOString(),
          todayIso: today,
        }),
      );
      // The photo and the record are written in one transaction.
      await recordPrescription(handle.bus, ctx, payload, jpegBase64);
      // The patient record changes only by what the pharmacist ticked.
      if (patient && ticked.length > 0) {
        await savePatientFields(patient.id, patientFieldsFor(ticked, form, today));
      }
      setSavedId(prescriptionId);
      setRequests(cartRequests(form));
      onSaved?.(prescriptionId);
      setStep('done');
    } catch (err) {
      // Consent was withdrawn after the read arrived: the command layer refuses a cloud-sourced record.
      if (isCloudConsentRefusal(err)) setConsentGone(true);
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  /** Consent was withdrawn after the read: drop what was read, keep the photos, type it by hand. */
  const keepAsManual = () => {
    const fresh = keepAsManualEntry();
    setForm(fresh.form);
    setTicked(fresh.ticked);
    setConsentGone(false);
    setNotice(
      `${patient?.name ?? 'The patient'} withdrew their agreement to online reading. What was read online was cleared; the photo is beside the form. Enter the prescription by hand.`,
    );
  };

  const photo = photos[Math.min(page, photos.length - 1)];

  return (
    <Modal
      label="Prescription"
      data-testid="rx-flow"
      className="!max-w-[min(72rem,96vw)] space-y-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xl font-bold">Prescription{patient ? ` for ${patient.name}` : ''}</h3>
        <Button variant="ghost" size="sm" data-testid="rx-close" onClick={onClose}>
          Close
        </Button>
      </div>

      {step === 'capture' && (
        <div className="space-y-3" data-testid="rx-capture">
          <p className="text-sm text-fg-3">
            Take a photo of the prescription (up to {MAX_PRESCRIPTION_PHOTOS}). It is kept on this
            computer with the record. Nothing is saved until you confirm it.
          </p>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            capture="environment"
            multiple
            className="hidden"
            data-testid="rx-file"
            onChange={(e) => {
              void addFiles(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              data-testid="rx-take"
              onClick={() => fileRef.current?.click()}
              disabled={photos.length >= MAX_PRESCRIPTION_PHOTOS}
            >
              <Icon name="camera" size={16} />
              {photos.length === 0 ? 'Take or choose a photo' : 'Add another photo'}
            </Button>
          </div>
          {photos.length > 0 && (
            <div className="flex flex-wrap gap-2" data-testid="rx-thumbs">
              {photos.map((p, i) => (
                <div key={p.url} className="relative">
                  <img
                    src={p.url}
                    alt={`Prescription photo ${String(i + 1)}`}
                    className="h-28 rounded border"
                  />
                  <button
                    type="button"
                    aria-label={`Remove photo ${String(i + 1)}`}
                    className="absolute right-1 top-1 inline-flex h-11 w-11 items-center justify-center rounded bg-black/60 text-lg text-white"
                    onClick={() => removePhoto(p)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {cloudOk.why && (
            <Banner tone="brand" data-testid="rx-cloud-why">
              {cloudOk.why}
            </Banner>
          )}
          {cloudOk.ok && (
            <p className="text-xs text-fg-3" data-testid="rx-cloud-note">
              {patient?.name} agreed to online reading. The photo is sent over the internet to the
              DawaTill reader (processed by Google or DeepSeek) only to be read, and is not kept by
              us.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              data-testid="rx-read"
              disabled={!cloudOk.ok || photos.length === 0}
              onClick={() => void readOnline()}
            >
              Read online
            </Button>
            <Button data-testid="rx-by-hand" onClick={byHand}>
              Enter by hand
            </Button>
          </div>
          {error && (
            <div role="alert" className="text-sm text-[var(--st-expired-ink)]">
              {error}
            </div>
          )}
        </div>
      )}

      {step === 'reading' && (
        <p className="py-8 text-center text-sm" role="status" data-testid="rx-reading">
          Reading the prescription…
        </p>
      )}

      {step === 'review' && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,26rem)_1fr]" data-testid="rx-review">
          <div className="space-y-2 lg:sticky lg:top-0 lg:self-start">
            {photo ? (
              <>
                <img
                  src={photo.url}
                  alt="The prescription"
                  className="max-h-[70vh] w-full rounded border object-contain"
                  data-testid="rx-photo"
                />
                {photos.length > 1 && (
                  <div className="flex gap-2">
                    {photos.map((p, i) => (
                      <Button
                        key={p.url}
                        size="sm"
                        variant={i === page ? 'primary' : 'secondary'}
                        onClick={() => setPage(i)}
                      >
                        Photo {i + 1}
                      </Button>
                    ))}
                  </div>
                )}
                {photos.length > 1 && (
                  <p className="text-xs text-fg-3">Only the first photo is kept with the record.</p>
                )}
              </>
            ) : (
              <p className="text-sm text-fg-3">No photo: keep the paper prescription.</p>
            )}
          </div>

          <div className="space-y-4">
            {notice && (
              <Banner tone="low" data-testid="rx-notice">
                {notice}
              </Banner>
            )}
            {form.source === 'cloud' && (
              <Banner tone="brand" data-testid="rx-amber-note">
                Read online. Check every field against the photo: amber ones the reader was not sure
                of. Nothing is saved until you confirm.
                {form.readerNotes.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 text-xs">
                    {form.readerNotes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                )}
              </Banner>
            )}

            {nameClash && (
              <Banner tone="low" data-testid="rx-name-mismatch">
                The name on the prescription (“{form.patientName.trim()}”) is different from the
                patient selected ({patient?.name}). Check you have the right patient before you
                save.
              </Banner>
            )}

            <fieldset className="grid gap-3 sm:grid-cols-3">
              <legend className="font-semibold">Prescriber</legend>
              <Field
                id="rx-prescriber-name"
                label="Name"
                value={form.prescriberName}
                amber={form.amber.includes('prescriberName')}
                onChange={(v) => set('prescriberName', v)}
              />
              <Field
                id="rx-prescriber-qual"
                label="Qualification"
                value={form.prescriberQualification}
                amber={form.amber.includes('prescriberQualification')}
                onChange={(v) => set('prescriberQualification', v)}
              />
              <Field
                id="rx-prescriber-address"
                label="Address"
                value={form.prescriberAddress}
                amber={form.amber.includes('prescriberAddress')}
                onChange={(v) => set('prescriberAddress', v)}
              />
            </fieldset>
            <fieldset className="grid gap-3 sm:grid-cols-4">
              <legend className="font-semibold">Date and patient</legend>
              <Field
                id="rx-date"
                label="Date"
                type="date"
                value={form.rxDate}
                amber={form.amber.includes('rxDate')}
                onChange={(v) => set('rxDate', v)}
              />
              <Field
                id="rx-patient-name"
                label="Patient name"
                value={form.patientName}
                amber={form.amber.includes('patientName')}
                onChange={(v) => set('patientName', v)}
              />
              <Field
                id="rx-patient-age"
                label="Age"
                value={form.patientAge}
                amber={form.amber.includes('patientAge')}
                onChange={(v) => set('patientAge', v.replace(/\D/g, '').slice(0, 3))}
              />
              <Field
                id="rx-patient-address"
                label="Patient address"
                value={form.patientAddress}
                amber={form.amber.includes('patientAddress')}
                onChange={(v) => set('patientAddress', v)}
              />
            </fieldset>

            <div className="space-y-2">
              <h4 className="font-semibold">Medicines</h4>
              {form.items.map((it, idx) => (
                <div
                  key={it.key}
                  className="grid gap-2 rounded border p-2 sm:grid-cols-4"
                  data-testid="rx-item"
                >
                  {(
                    [
                      ['drug', 'Medicine'],
                      ['strength', 'Strength'],
                      ['form', 'Form'],
                      ['dose', 'Dose'],
                      ['frequency', 'How often'],
                      ['duration', 'For how long'],
                      ['quantity', 'Total quantity'],
                      ['repeats', 'Repeats'],
                    ] as const
                  ).map(([k, label]) => (
                    <Field
                      key={k}
                      id={`rx-${it.key}-${k}`}
                      label={label}
                      value={it[k]}
                      amber={it.amber.includes(k)}
                      testId={`rx-item-${String(idx)}-${k}`}
                      onChange={(v) => setItem(it.key, k, v)}
                    />
                  ))}
                  {form.items.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setForm((f) => ({ ...f, items: f.items.filter((x) => x.key !== it.key) }))
                      }
                    >
                      Remove line
                    </Button>
                  )}
                </div>
              ))}
              <Button
                size="sm"
                data-testid="rx-add-item"
                onClick={() => setForm((f) => ({ ...f, items: [...f.items, emptyItem()] }))}
              >
                <Icon name="plus" size={14} />
                Add a medicine
              </Button>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <Field
                id="rx-repeats"
                label="Repeats allowed"
                value={form.repeatsAllowed}
                onChange={(v) => set('repeatsAllowed', v.replace(/\D/g, ''))}
                testId="rx-repeats"
              />
              <Field
                id="rx-interval"
                label="Days between repeats"
                value={form.repeatIntervalDays}
                onChange={(v) => set('repeatIntervalDays', v.replace(/\D/g, ''))}
                testId="rx-interval"
              />
              <Field
                id="rx-notes"
                label="Notes"
                value={form.notes}
                onChange={(v) => set('notes', v)}
              />
            </div>

            <section
              className="space-y-2 rounded border p-3"
              aria-label="Validity checklist"
              data-testid="rx-checklist"
            >
              <h4 className="font-semibold">Is it a valid prescription? (s.20)</h4>
              <p className="text-xs text-fg-3">
                This is a checklist to help you. It does not stop you saving: you decide.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="rx-tick-indelible"
                  checked={form.indelible}
                  onChange={(e) => set('indelible', e.target.checked)}
                />
                I checked it is in ink or printed (indelible)
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="rx-tick-signed"
                  checked={form.signed}
                  onChange={(e) => set('signed', e.target.checked)}
                />
                It is signed by the prescriber
                {form.readerSawSignature && (
                  <span className="text-xs text-fg-3">
                    (the reader saw a signature; please check)
                  </span>
                )}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="rx-tick-not-supplied"
                  checked={form.notSupplied}
                  onChange={(e) => set('notSupplied', e.target.checked)}
                />
                I checked the paper has no “supplied” or endorsement mark (not already dispensed)
              </label>
              {similar.length > 0 && (
                <Banner tone="low" data-testid="rx-possible-duplicate">
                  Possible duplicate: this patient already has a similar prescription (
                  {similar
                    .map(
                      (x) =>
                        `${x.reasons.join(', ')}: supplied ${String(x.timesDispensed)} of ${String(
                          1 + x.repeatsAllowed,
                        )}`,
                    )
                    .join('; ')}
                  ). Check the paper before you save it again.
                </Banner>
              )}
              <ul className="space-y-1 text-sm">
                {checklist.map((r) => (
                  <li
                    key={r.id}
                    data-testid={`rx-check-${r.id}`}
                    data-ok={r.ok ? 'true' : 'false'}
                    className="flex gap-2"
                  >
                    <span aria-hidden>{r.ok ? '✔' : '✖'}</span>
                    <span className="sr-only">{r.ok ? 'Met: ' : 'Not met: '}</span>
                    <span>
                      {r.label}
                      {!r.ok && (
                        <span className="ml-2 text-xs text-[var(--st-low-ink)]">{r.hint}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            {suggestions.length > 0 && (
              <section
                className="space-y-2 rounded border p-3"
                aria-label="Update the patient record"
                data-testid="rx-patient-updates"
              >
                <h4 className="font-semibold">Update {patient?.name}’s record?</h4>
                <p className="text-xs text-fg-3">
                  Tick only what you want to change. Nothing is changed unless you tick it.
                </p>
                {suggestions.map((s) => (
                  <label key={s.field} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      data-testid={`rx-update-${s.field}`}
                      checked={ticked.includes(s.field)}
                      onChange={(e) =>
                        setTicked((t) =>
                          e.target.checked ? [...t, s.field] : t.filter((x) => x !== s.field),
                        )
                      }
                    />
                    {s.label}: {s.current} → {s.proposed}
                  </label>
                ))}
              </section>
            )}

            {consentGone && (
              <Banner tone="expired" role="alert" data-testid="rx-consent-gone">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {patient?.name ?? 'The patient'} has withdrawn their agreement to online
                    reading, so this prescription cannot be saved as read online.
                  </span>
                  <Button size="sm" data-testid="rx-keep-manual" onClick={keepAsManual}>
                    Keep as manual entry
                  </Button>
                </div>
              </Banner>
            )}
            {error && (
              <div
                role="alert"
                data-testid="rx-error"
                className="text-sm text-[var(--st-expired-ink)]"
              >
                {error}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                data-testid="rx-confirm"
                disabled={busy || problem !== null}
                onClick={() => void confirm()}
              >
                Confirm and save the prescription
              </Button>
              <Button onClick={onClose}>Cancel (nothing is saved)</Button>
              {problem && <span className="text-xs text-[var(--st-low-ink)]">{problem}</span>}
            </div>
          </div>
        </div>
      )}

      {step === 'match' && catalogue && savedId && (
        <RxMatchStep
          requests={requests}
          search={catalogue.search}
          products={catalogue.products}
          onBack={() => setStep('done')}
          onConfirm={(matches) => {
            onAddToCart?.(matches, savedId);
            onClose();
          }}
        />
      )}

      {step === 'done' && (
        <div className="space-y-3" data-testid="rx-done">
          <Banner tone="ok">Prescription saved.</Banner>
          <div className="flex flex-wrap gap-2">
            {onAddToCart && catalogue && savedId && requests.length > 0 && (
              <Button
                variant="primary"
                data-testid="rx-add-to-cart"
                onClick={() => setStep('match')}
              >
                Add items to cart
              </Button>
            )}
            <Button data-testid="rx-finish" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  amber = false,
  type = 'text',
  testId,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  amber?: boolean;
  type?: string;
  testId?: string;
}) {
  return (
    <div>
      <FieldLabel htmlFor={id}>
        {label}
        {amber && <span className="ml-1 text-xs text-[var(--st-low-ink)]">check</span>}
      </FieldLabel>
      <input
        id={id}
        type={type}
        data-testid={testId ?? id}
        data-amber={amber ? 'true' : undefined}
        className="ds-input w-full"
        style={amber ? AMBER : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

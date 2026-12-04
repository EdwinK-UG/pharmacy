/**
 * The s.20 validity checklist for a prescription (PLAN §1.3, Cap. 206 s.20): indelible, dated,
 * signed; prescriber name, qualification and address; patient name and address; total amount and
 * dose; not already fully dispensed; repeats only if their number and interval are stated.
 *
 * It is ADVICE for the pharmacist on the review screen, not a rule. Every regulatory rule is an
 * owner setting that is off by default (PLAN §3.1 principle 6), so nothing here blocks saving or
 * selling; the pharmacist ticks what they have seen. "Indelible" cannot be judged from text, so the
 * pharmacist ticks it themselves (`PrescriptionDraft.indelible`).
 */

export const PRESCRIPTION_RETENTION_YEARS = 5;

export interface DraftItem {
  drug: string;
  dose: string;
  quantity: number | null;
}

export interface PrescriptionDraft {
  rxDate: string | null;
  signed: boolean;
  indelible: boolean;
  prescriberName: string;
  prescriberQualification: string;
  prescriberAddress: string;
  patientName: string;
  patientAddress: string;
  items: readonly DraftItem[];
  repeatsAllowed: number;
  repeatIntervalDays: number | null;
  /**
   * The pharmacist's tick: "there is no dispensed or endorsed mark on the paper". A new capture is
   * never assumed unsupplied: the software has no record of a paper prescription it has not seen
   * before (repeat dispensing from a stored record is not built yet).
   */
  notAlreadySupplied: boolean;
  /** Times this prescription has been supplied already (0 for a new one). */
  timesDispensed: number;
}

export type ChecklistId =
  | 'indelible'
  | 'dated'
  | 'signed'
  | 'prescriber'
  | 'patient'
  | 'totals'
  | 'not_fully_dispensed'
  | 'repeats';

export interface ChecklistRow {
  id: ChecklistId;
  label: string;
  ok: boolean;
  /** What to look at when it is not ok. */
  hint: string;
}

const filled = (s: string): boolean => s.trim() !== '';

export function checkPrescription(d: PrescriptionDraft, todayIso: string): ChecklistRow[] {
  const dated = d.rxDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(d.rxDate) && d.rxDate <= todayIso;
  const prescriberOk =
    filled(d.prescriberName) && filled(d.prescriberQualification) && filled(d.prescriberAddress);
  const totalsOk =
    d.items.length > 0 &&
    d.items.every((i) => filled(i.drug) && filled(i.dose) && i.quantity !== null && i.quantity > 0);
  const fully = d.timesDispensed >= 1 + d.repeatsAllowed || !d.notAlreadySupplied;
  const repeatsOk = d.repeatsAllowed === 0 || (d.repeatIntervalDays ?? 0) > 0;
  return [
    {
      id: 'indelible',
      label: 'Written in ink or printed (indelible)',
      ok: d.indelible,
      hint: 'Look at the photo or the paper: pencil is not valid.',
    },
    {
      id: 'dated',
      label: 'Dated',
      ok: dated,
      hint:
        d.rxDate && d.rxDate > todayIso
          ? 'The date is in the future.'
          : 'Enter the date written on it.',
    },
    {
      id: 'signed',
      label: 'Signed by the prescriber',
      ok: d.signed,
      hint: 'Tick it only if you can see the signature.',
    },
    {
      id: 'prescriber',
      label: 'Prescriber name, qualification and address',
      ok: prescriberOk,
      hint: 'All three are needed.',
    },
    {
      id: 'patient',
      label: 'Patient name and address',
      ok: filled(d.patientName) && filled(d.patientAddress),
      hint: 'Both are needed (they go in the Prescription Book).',
    },
    {
      id: 'totals',
      label: 'Total amount and dose for every item',
      ok: totalsOk,
      hint: 'Each medicine needs a dose and a total quantity.',
    },
    {
      id: 'not_fully_dispensed',
      label: 'Not already fully dispensed (no supplied or endorsed mark on the paper)',
      ok: !fully,
      hint: 'Tick it only if the paper shows no supplied or endorsed mark.',
    },
    {
      id: 'repeats',
      label: 'Repeats: number and interval stated',
      ok: repeatsOk,
      hint: 'Repeats are valid only if the interval is stated too.',
    },
  ];
}

/** The date `years` after `isoDate` (same month and day; 29 Feb becomes 28 Feb). */
export function retainUntil(isoDate: string, years = PRESCRIPTION_RETENTION_YEARS): string {
  const y = Number(isoDate.slice(0, 4)) + years;
  const md = isoDate.slice(5, 10);
  const safe = md === '02-29' ? '02-28' : md;
  return `${String(y).padStart(4, '0')}-${safe}`;
}

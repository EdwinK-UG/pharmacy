import type {
  CloudField,
  CloudPrescriptionItem,
  CloudPrescriptionResponse,
} from '@dawa/cloud-reading';
import { parseIsoDate, toNumber } from './sanity.js';

/**
 * Turns the model's answer for a prescription into the app's shape (PT1 part B, ADR-024).
 *
 * The answer is DATA from an image that can say anything, so this is a whitelist: only the known
 * fields are read, every string is trimmed and capped, numbers must be whole and sensible, the
 * date must be a real date, and anything the model was unsure of is `uncertain` (amber in the app,
 * never silently filled in). Unknown keys, extra text and anything that looks like an instruction
 * to us are dropped, not passed on.
 */

/** Below this the app shows the value amber. */
export const RX_CONFIDENCE_OK = 0.85;
const MAX_TEXT = 200;
const MAX_ITEMS = 30;
const MAX_NOTES = 8;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function conf(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

/** Control characters (tab, newline and the rest below space, and DEL) become spaces. */
function stripControl(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    out += c < 32 || c === 127 ? ' ' : ch;
  }
  return out;
}

function cleanText(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = stripControl(v).replace(/\s+/g, ' ').trim();
  return s === '' ? null : s.slice(0, MAX_TEXT);
}

function out<T>(value: T | null, c: number, force = false): CloudField<T> {
  if (value === null) return { value: null, confidence: 0, uncertain: false };
  return { value, confidence: c, uncertain: force || c < RX_CONFIDENCE_OK };
}

/** The model answers each field as `{ "v": value, "c": confidence }`; a bare value is accepted too. */
function raw(v: unknown): { v: unknown; c: number } {
  if (isRec(v) && 'v' in v) return { v: v['v'], c: conf(v['c']) };
  return { v, c: 0.6 };
}

function textField(v: unknown): CloudField<string> {
  const r = raw(v);
  return out(cleanText(r.v), r.c);
}

function wholeField(v: unknown, max: number, notes: string[], what: string): CloudField<number> {
  const r = raw(v);
  const n = toNumber(r.v);
  if (n === null) return out<number>(null, 0);
  // A fraction, a negative or an absurd number is not a count of tablets or years: it is left blank
  // with a note (never passed on to the form), so Confirm cannot fail on a value nobody typed.
  if (!Number.isInteger(n) || n < 0 || n > max) {
    notes.push(`The ${what} could not be read as a sensible number. Enter it by hand.`);
    return out<number>(null, 0);
  }
  return out(n, r.c);
}

function dateField(v: unknown, nowMs: number, notes: string[]): CloudField<string> {
  const r = raw(v);
  const d = parseIsoDate(r.v);
  if (d === null) {
    if (cleanText(r.v) !== null) notes.push('The date on the prescription could not be read.');
    return out<string>(null, 0);
  }
  const future = Date.parse(`${d}T00:00:00Z`) > nowMs + 36 * 3600 * 1000;
  if (future) notes.push(`The date ${d} is in the future. Check it on the prescription.`);
  return out(d, r.c, future);
}

function itemOf(v: unknown, notes: string[]): CloudPrescriptionItem | null {
  if (!isRec(v)) return null;
  const item: CloudPrescriptionItem = {
    drug: textField(v['drug']),
    strength: textField(v['strength']),
    form: textField(v['form']),
    dose: textField(v['dose']),
    frequency: textField(v['frequency']),
    duration: textField(v['duration']),
    quantity: wholeField(v['quantity'], 10_000, notes, 'quantity'),
    repeats: wholeField(v['repeats'], 24, notes, 'number of repeats'),
  };
  // A row with no drug and no quantity is not an item (a heading, a scribble).
  return item.drug.value === null && item.quantity.value === null ? null : item;
}

export type PrescriptionRead = Omit<CloudPrescriptionResponse, 'kind' | 'meta'>;

export function normalizePrescription(answer: Rec, nowMs: number): PrescriptionRead {
  const notes: string[] = [];
  const prescriber = isRec(answer['prescriber']) ? answer['prescriber'] : {};
  const patient = isRec(answer['patient']) ? answer['patient'] : {};
  const items = (Array.isArray(answer['items']) ? answer['items'] : [])
    .slice(0, MAX_ITEMS)
    .map((i) => itemOf(i, notes))
    .filter((i): i is CloudPrescriptionItem => i !== null);
  if (Array.isArray(answer['items']) && answer['items'].length > MAX_ITEMS) {
    notes.push(`Only the first ${String(MAX_ITEMS)} items are shown. Check the rest by hand.`);
  }
  if (items.length === 0) notes.push('No medicine lines were found. Enter them by hand.');
  const modelNotes = (Array.isArray(answer['notes']) ? answer['notes'] : [])
    .map(cleanText)
    .filter((n): n is string => n !== null)
    .slice(0, MAX_NOTES);
  return {
    prescriber: {
      name: textField(prescriber['name']),
      qualification: textField(prescriber['qualification']),
      address: textField(prescriber['address']),
    },
    date: dateField(answer['date'], nowMs, notes),
    patient: {
      name: textField(patient['name']),
      age: wholeField(patient['age'], 130, notes, 'age'),
      address: textField(patient['address']),
    },
    items,
    // Only a plain "yes" counts. Anything else, including a model that says "no", is "unclear":
    // the pharmacist looks at the photo and decides.
    signature: answer['signature'] === 'yes' ? 'yes' : 'unclear',
    notes: [...notes, ...modelNotes],
  };
}

/** Pages of one prescription: the first page that has anything wins for the header, items add up. */
export function mergePrescriptionPages(pages: PrescriptionRead[]): PrescriptionRead {
  const first = pages[0];
  if (!first) throw new Error('No pages to merge');
  const pick = <T>(f: (p: PrescriptionRead) => CloudField<T>): CloudField<T> =>
    pages.map(f).find((x) => x.value !== null) ?? f(first);
  return {
    prescriber: {
      name: pick((p) => p.prescriber.name),
      qualification: pick((p) => p.prescriber.qualification),
      address: pick((p) => p.prescriber.address),
    },
    date: pick((p) => p.date),
    patient: {
      name: pick((p) => p.patient.name),
      age: pick((p) => p.patient.age),
      address: pick((p) => p.patient.address),
    },
    items: pages.flatMap((p) => p.items).slice(0, MAX_ITEMS),
    signature: pages.some((p) => p.signature === 'yes') ? 'yes' : 'unclear',
    notes: [...new Set(pages.flatMap((p) => p.notes))].slice(0, MAX_NOTES),
  };
}

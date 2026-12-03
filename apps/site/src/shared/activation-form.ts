/**
 * The activation-request form: one set of rules used by the page (to help the person while they
 * type) and by the Pages Function (which is the one that actually decides). Pure functions, no
 * browser or Cloudflare APIs, so both sides and the tests can import it.
 *
 * Business contact data only: no patient or customer information is ever asked for.
 */

export const REQUEST_CODE_PREFIX = 'DAWA-REQ-';

export const HEARD_FROM = [
  'friend_or_colleague',
  'pharmacy_supplier',
  'whatsapp',
  'facebook',
  'search',
  'event',
  'other',
] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];

export const HEARD_FROM_LABELS: Record<HeardFrom, string> = {
  friend_or_colleague: 'A friend or colleague',
  pharmacy_supplier: 'A supplier or wholesaler',
  whatsapp: 'WhatsApp',
  facebook: 'Facebook or social media',
  search: 'Searching on the internet',
  event: 'An event or visit',
  other: 'Somewhere else',
};

export const LIMITS = {
  requestCode: 4000,
  name: 120,
  place: 100,
  phone: 24,
  email: 254,
  ndaLicenceNo: 60,
  notes: 1500,
  computersMax: 50,
} as const;

export interface ActivationFormValue {
  requestCode: string;
  pharmacyName: string;
  town: string;
  district: string;
  contactName: string;
  phone: string;
  email: string;
  ndaLicenceNo: string;
  computers: number;
  heardFrom: HeardFrom | '';
  notes: string;
  consent: true;
}

export type FieldName = keyof ActivationFormValue | 'logo';
export type FieldErrors = Partial<Record<FieldName, string>>;

export type ValidationResult =
  | { ok: true; value: ActivationFormValue }
  | { ok: false; errors: FieldErrors };

/** Removes spaces, line breaks and zero-width characters that creep in when a code is pasted. */
export function cleanRequestCode(raw: string): string {
  return raw.replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Checks the SHAPE of an activation request code (prefix, base64url body, a sensible length, and
 * the JSON inside having the expected parts). The signature itself is checked on the server with
 * @dawa/licensing; this keeps the page small and still catches a half-copied code at once.
 */
export function checkRequestCodeShape(code: string): string | null {
  if (!code) return 'Please paste the activation request code from the app.';
  if (!code.startsWith(REQUEST_CODE_PREFIX)) {
    return `The code should start with ${REQUEST_CODE_PREFIX}. Please copy it again from the app.`;
  }
  const body = code.slice(REQUEST_CODE_PREFIX.length);
  if (body.length < 100 || body.length > LIMITS.requestCode) {
    return 'This code looks cut short or too long. Please copy the whole code again.';
  }
  if (!BASE64URL.test(body)) {
    return 'This code has characters that should not be there. Please copy it again.';
  }
  try {
    const padded = body.replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))) as {
      r?: { v?: unknown; pubKey?: unknown };
      s?: unknown;
    };
    if (json.r?.v !== 1 || typeof json.r.pubKey !== 'string' || typeof json.s !== 'string') {
      return 'This does not look like a DawaTill activation request code.';
    }
  } catch {
    return 'This code looks damaged. Please copy it again from the app.';
  }
  return null;
}

function text(input: Record<string, unknown>, key: string, max: number): string {
  const v = input[key];
  return typeof v === 'string'
    ? v
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max + 1)
    : '';
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

/** Validates and cleans the form. Never throws. */
export function validateActivationForm(input: Record<string, unknown>): ValidationResult {
  const errors: FieldErrors = {};

  const requestCode = cleanRequestCode(
    typeof input['requestCode'] === 'string' ? input['requestCode'] : '',
  );
  const codeProblem = checkRequestCodeShape(requestCode);
  if (codeProblem) errors.requestCode = codeProblem;

  const pharmacyName = text(input, 'pharmacyName', LIMITS.name);
  if (!pharmacyName) errors.pharmacyName = 'Please enter the name of your pharmacy.';
  else if (pharmacyName.length > LIMITS.name) errors.pharmacyName = 'That name is too long.';

  const town = text(input, 'town', LIMITS.place);
  if (!town) errors.town = 'Please enter your town or area.';
  else if (town.length > LIMITS.place) errors.town = 'That is too long.';

  const district = text(input, 'district', LIMITS.place);
  if (!district) errors.district = 'Please enter your district.';
  else if (district.length > LIMITS.place) errors.district = 'That is too long.';

  const contactName = text(input, 'contactName', LIMITS.name);
  if (!contactName) errors.contactName = 'Please enter the name of the person we should speak to.';
  else if (contactName.length > LIMITS.name) errors.contactName = 'That name is too long.';

  const phone = text(input, 'phone', LIMITS.phone);
  const phoneDigits = phone.replace(/\D/g, '');
  if (!phone) errors.phone = 'Please enter a phone number (WhatsApp is best).';
  else if (!/^[+\d][\d\s()-]*$/.test(phone) || phoneDigits.length < 9 || phoneDigits.length > 15) {
    errors.phone = 'Please enter a phone number we can reach, for example 0700 000 000.';
  }

  const email = text(input, 'email', LIMITS.email);
  if (!email) errors.email = 'Please enter your e-mail address.';
  else if (email.length > LIMITS.email || !EMAIL.test(email)) {
    errors.email = 'That e-mail address does not look right.';
  }

  const ndaLicenceNo = text(input, 'ndaLicenceNo', LIMITS.ndaLicenceNo);
  if (ndaLicenceNo.length > LIMITS.ndaLicenceNo) errors.ndaLicenceNo = 'That is too long.';

  const rawComputers = input['computers'];
  const computers =
    typeof rawComputers === 'number'
      ? rawComputers
      : typeof rawComputers === 'string' && /^\d{1,3}$/.test(rawComputers.trim())
        ? Number(rawComputers.trim())
        : NaN;
  if (!Number.isInteger(computers) || computers < 1 || computers > LIMITS.computersMax) {
    errors.computers = `Please enter how many computers will use it (1 to ${String(LIMITS.computersMax)}).`;
  }

  const rawHeard = typeof input['heardFrom'] === 'string' ? input['heardFrom'] : '';
  const heardFrom = (HEARD_FROM as readonly string[]).includes(rawHeard)
    ? (rawHeard as HeardFrom)
    : '';
  if (rawHeard !== '' && heardFrom === '') errors.heardFrom = 'Please choose one of the options.';

  const rawNotes = input['notes'];
  const notes = typeof rawNotes === 'string' ? rawNotes.replace(/\r\n?/g, '\n').trim() : '';
  if (notes.length > LIMITS.notes)
    errors.notes = `Please keep this under ${String(LIMITS.notes)} characters.`;

  const consent =
    input['consent'] === true || input['consent'] === 'on' || input['consent'] === 'true';
  if (!consent) errors.consent = 'Please tick the box so we may contact you about this request.';

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      requestCode,
      pharmacyName,
      town,
      district,
      contactName,
      phone,
      email,
      ndaLicenceNo,
      computers,
      heardFrom,
      notes,
      consent: true,
    },
  };
}

/** The text sent through WhatsApp as an alternative to the form (also fine to paste into an SMS). */
export function whatsappMessage(v: Partial<Record<FieldName, string | number>>): string {
  const line = (label: string, value: string | number | undefined) =>
    value === undefined || value === '' ? null : `${label}: ${String(value)}`;
  return [
    'Hello, I would like to activate DawaTill.',
    '',
    line('Pharmacy', v.pharmacyName),
    line('Town or area', v.town),
    line('District', v.district),
    line('Contact person', v.contactName),
    line('Phone', v.phone),
    line('E-mail', v.email),
    line('NDA premises licence no.', v.ndaLicenceNo),
    line('Computers', v.computers),
    '',
    'Activation request code:',
    cleanRequestCode(typeof v.requestCode === 'string' ? v.requestCode : ''),
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

/** Reads `#code=DAWA-REQ-...` from a URL fragment ('' when there is none). */
export function codeFromHash(hash: string): string {
  const m = /(?:^#|&)code=([^&]+)/.exec(hash);
  if (!m?.[1]) return '';
  let raw = m[1];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* keep it as is */
  }
  const cleaned = cleanRequestCode(raw);
  return cleaned.startsWith(REQUEST_CODE_PREFIX) ? cleaned.slice(0, LIMITS.requestCode + 20) : '';
}

/** The pharmacy logo (optional): pictures only, never SVG (it can carry scripts), at most 2 MB. */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export type LogoType = 'image/png' | 'image/jpeg' | 'image/webp';
export const LOGO_EXTENSIONS: Record<LogoType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * What the picture REALLY is, from its first bytes (the file name and the type the browser claims
 * mean nothing: anyone can rename a file). Returns null for anything that is not a PNG, JPEG or WebP.
 */
export function sniffLogoType(bytes: Uint8Array): LogoType | null {
  const at = (i: number) => bytes[i] ?? -1;
  if (
    bytes.length >= 8 &&
    at(0) === 0x89 &&
    at(1) === 0x50 &&
    at(2) === 0x4e &&
    at(3) === 0x47 &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    at(0) === 0x52 && // R
    at(1) === 0x49 && // I
    at(2) === 0x46 && // F
    at(3) === 0x46 && // F
    at(8) === 0x57 && // W
    at(9) === 0x45 && // E
    at(10) === 0x42 && // B
    at(11) === 0x50 // P
  ) {
    return 'image/webp';
  }
  return null;
}

/** A friendly message when the chosen file is obviously wrong (size or declared type), else null. */
export function checkLogoMeta(size: number, declaredType: string): string | null {
  if (size === 0) return null; // no file chosen
  if (size > LOGO_MAX_BYTES)
    return 'This picture is bigger than 2 MB. Please choose a smaller one.';
  if (declaredType && !['image/png', 'image/jpeg', 'image/webp'].includes(declaredType)) {
    return 'Please choose a PNG, JPEG or WebP picture.';
  }
  return null;
}

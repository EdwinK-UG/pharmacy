/**
 * Uganda phone numbers (PLAN §13: patient contact data). Pure functions, no database.
 *
 * A number is stored in **E.164** (`+256` and nine digits), never as typed. People type `0772 123 456`,
 * `772123456`, `+256 772 123456` or `256772123456`; all four become `+256772123456`.
 *
 * Valid national numbers (nine digits after the country code):
 * - mobile: `7xxxxxxxx` (MTN, Airtel, Lycamobile, Africell and others all sit in the `7` range);
 * - landline: `3xxxxxxxx` or `4xxxxxxxx` (for example Kampala `41…` and `31…`).
 * Anything else, including numbers of other countries, is refused with a reason a person can act on.
 */

export type PhoneParseResult =
  | { ok: true; e164: string; kind: 'mobile' | 'landline' }
  | { ok: false; reason: string };

const COUNTRY_CODE = '256';

export function parseUgandaPhone(input: string): PhoneParseResult {
  const raw = input.trim();
  if (raw === '') return { ok: false, reason: 'Enter a phone number.' };
  if (!/^[+\d\s().-]+$/.test(raw)) {
    return { ok: false, reason: 'A phone number has digits only (spaces and + are fine).' };
  }
  const hasPlus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (hasPlus || digits.startsWith('00')) {
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (!digits.startsWith(COUNTRY_CODE)) {
      return { ok: false, reason: 'Only Uganda numbers (+256) can be saved here.' };
    }
    digits = digits.slice(COUNTRY_CODE.length);
  } else if (digits.startsWith(COUNTRY_CODE) && digits.length === COUNTRY_CODE.length + 9) {
    digits = digits.slice(COUNTRY_CODE.length);
  } else if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length !== 9) {
    return {
      ok: false,
      reason: 'A Uganda number has 10 digits with the leading 0, for example 0772 123 456.',
    };
  }
  const first = digits[0];
  if (first === '7') return { ok: true, e164: `+${COUNTRY_CODE}${digits}`, kind: 'mobile' };
  if (first === '3' || first === '4') {
    return { ok: true, e164: `+${COUNTRY_CODE}${digits}`, kind: 'landline' };
  }
  return {
    ok: false,
    reason: 'That does not look like a Uganda mobile (07…) or landline (03…, 04…) number.',
  };
}

export function isValidE164Uganda(value: string): boolean {
  if (!/^\+256\d{9}$/.test(value)) return false;
  const r = parseUgandaPhone(value);
  return r.ok && r.e164 === value;
}

/** `+256772123456` shown as `0772 123 456`. Anything that is not a stored number is returned as is. */
export function formatUgandaPhone(e164: string): string {
  if (!/^\+256\d{9}$/.test(e164)) return e164;
  const n = e164.slice(4);
  return `0${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
}

/** Digits only, no plus: the form `https://wa.me/<number>` and bare `tel:` links want. */
export function phoneDigits(e164: string): string {
  return e164.replace(/\D/g, '');
}

/** Digits a person may type while searching: last digits of the national number match. */
export function phoneSearchDigits(query: string): string {
  const d = query.replace(/\D/g, '');
  if (d.startsWith(COUNTRY_CODE) && d.length > 3) return d.slice(COUNTRY_CODE.length);
  return d.startsWith('0') ? d.slice(1) : d;
}

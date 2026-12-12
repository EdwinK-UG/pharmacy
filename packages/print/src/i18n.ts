/**
 * Print text catalogue (i18n-ready, English first).
 *
 * Every fixed word a receipt or label prints lives here, keyed by role, so a locale is one object.
 * PLAN §4.5: Luganda and other languages arrive in a later phase with pharmacist-reviewed
 * translations. Nothing in this file is clinical advice: the standard warnings are the three the
 * plan lists, and the dose text itself is generated from the counter shorthand by the caller.
 */

/** The standard label warnings (PLAN §4.5). A line carries the codes it wants printed. */
export const WARNING_CODES = ['keep_out_of_reach', 'shake_well', 'complete_course'] as const;
export type WarningCode = (typeof WARNING_CODES)[number];

/** Printed on every label unless the dispenser clears it. */
export const DEFAULT_WARNINGS: readonly WarningCode[] = ['keep_out_of_reach'];

export interface PrintMessages {
  locale: string;
  receipt: {
    tel: string;
    tin: string;
    receipt: string;
    cashier: string;
    subtotal: string;
    discount: string;
    rounding: string;
    total: string;
    change: string;
    doseHeading: string;
    thanks: string;
  };
  /**
   * How each payment method reads on paper (review R4-S1). The till stores codes like `momo_mtn`;
   * the customer sees the name. A method missing here prints as it was given.
   */
  paymentMethods: Record<string, string>;
  label: {
    patient: string;
    qty: string;
    date: string;
    dispensedBy: string;
    continued: string;
    continuedNext: string;
    tearOffHeading: string;
    cutHere: string;
  };
  warnings: Record<WarningCode, string>;
}

export const EN_MESSAGES: PrintMessages = {
  locale: 'en',
  receipt: {
    tel: 'Tel',
    tin: 'TIN',
    receipt: 'Receipt',
    cashier: 'Cashier',
    subtotal: 'Subtotal',
    discount: 'Discount',
    rounding: 'Rounding',
    total: 'TOTAL',
    change: 'CHANGE',
    doseHeading: 'DOSAGE INSTRUCTIONS',
    thanks: 'Thank you. Get well soon!',
  },
  paymentMethods: {
    cash: 'Cash',
    momo_mtn: 'MTN MoMo',
    momo_airtel: 'Airtel Money',
    card: 'Card',
    credit: 'On account',
    insurance: 'Insurance',
  },
  label: {
    patient: 'Patient',
    qty: 'Qty',
    date: 'Date',
    dispensedBy: 'Dispensed by',
    continued: 'continued',
    continuedNext: 'continued on next label',
    tearOffHeading: 'TAKE-HOME DOSE INSTRUCTIONS',
    cutHere: 'tear here',
  },
  warnings: {
    keep_out_of_reach: 'Keep out of reach of children',
    shake_well: 'Shake well',
    complete_course: 'Complete the course',
  },
};

const CATALOGUE = new Map<string, PrintMessages>([[EN_MESSAGES.locale, EN_MESSAGES]]);

/**
 * Registers a locale (for example a reviewed Luganda pack in a later phase). Unknown locales fall
 * back to English at print time: a missing translation must never stop a receipt printing.
 */
export function registerPrintMessages(messages: PrintMessages): void {
  CATALOGUE.set(messages.locale, messages);
}

export function resolveMessages(locale?: string | null): PrintMessages {
  if (!locale) return EN_MESSAGES;
  return CATALOGUE.get(locale) ?? CATALOGUE.get(locale.split('-')[0] ?? '') ?? EN_MESSAGES;
}

/** A payment method's printed name: the locale's word, else English, else the method as given. */
export function paymentMethodText(method: string, messages: PrintMessages): string {
  const own = Object.hasOwn(messages.paymentMethods, method)
    ? messages.paymentMethods[method]
    : undefined;
  const en = Object.hasOwn(EN_MESSAGES.paymentMethods, method)
    ? EN_MESSAGES.paymentMethods[method]
    : undefined;
  return own ?? en ?? method;
}

/** The printed text of each warning code, in the order given, without duplicates. */
export function warningTexts(
  codes: readonly WarningCode[] | undefined,
  messages: PrintMessages,
): string[] {
  const wanted = codes ?? DEFAULT_WARNINGS;
  const seen = new Set<WarningCode>();
  const out: string[] = [];
  for (const code of WARNING_CODES) {
    if (wanted.includes(code) && !seen.has(code)) {
      seen.add(code);
      out.push(messages.warnings[code]);
    }
  }
  return out;
}

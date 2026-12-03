import { parseDosageShorthand } from '@dawa/core';
import { makeWatermark, type TenantIdentity } from '@dawa/licensing';
import type {
  ReceiptDocument,
  ReceiptLineItem,
  ReceiptOptions,
  ReceiptPaymentItem,
  WarningCode,
} from '@dawa/print';
import { testStamp } from '../test-build.js';
import { DEFAULT_PRINT_SETTINGS, type PrintSettings } from './print-settings.js';

/** What a cart line needs to be printed. A subset of the POS cart line. */
export interface PrintableCartLine {
  /** The catalogue product: batch-split lines of one product share one dose label. */
  productId?: string;
  brandName: string;
  strengthLabel: string;
  genericName?: string | null;
  dosageForm: string;
  unitName: string;
  /** Base units in one `unitName`, and the base unit's name (for one label per FEFO split). */
  unitBaseQty?: number;
  baseUnitName?: string | undefined;
  qty: number;
  unitPriceUgx: number;
  discountUgx: number;
  /** The counter shorthand as typed, e.g. `1x3x5`. */
  dosageShorthand: string;
  /** Instruction text stored with the line when it was entered (used if the shorthand is gone). */
  labelInstructions: string | null;
  labelWarnings?: readonly WarningCode[] | undefined;
}

/** "ml" for liquids, otherwise the dosage form ("tablet", "capsule"...), as in the dose text. */
export function doseUnitWord(dosageForm: string): string {
  return dosageForm === 'syrup' || dosageForm === 'suspension' ? 'ml' : dosageForm;
}

/**
 * The dose text printed on a label: always generated from the 1x3x5 shorthand (so what the
 * pharmacist typed is what prints). Falls back to the stored text only when there is no valid
 * shorthand. Never free-typed clinical content (HANDOFF §4 rule 8).
 */
export function doseInstructionsFor(line: PrintableCartLine): string | null {
  const parsed = parseDosageShorthand(line.dosageShorthand, doseUnitWord(line.dosageForm));
  return parsed?.instructions ?? line.labelInstructions?.trim() ?? null;
}

/**
 * "Name or phone" is one free field at the counter. Only a name goes on a label: a phone number
 * is customer data that has no business on a pack (HANDOFF §4 rule 11). A bare number prints
 * nothing, and a number typed after a name ("Mary 0772 123 456", "Mary (0701-234567)") is cut off
 * so only "Mary" prints. Any run of seven or more digits, with the spaces, dashes, dots,
 * brackets and leading + people type inside a number, counts as a phone number.
 */
export function patientNameFrom(customerLabel: string): string | null {
  const cleaned = customerLabel
    .replace(/\+?\d(?:[\s().-]{0,2}\d){6,}/g, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:/\-–]+|[\s,;:/\-–]+$/g, '');
  return /\p{L}/u.test(cleaned) ? cleaned : null;
}

export interface BuildReceiptInput {
  tenant: TenantIdentity;
  /** The verified licence id (null when none): written into the document's metadata. */
  licenceId?: string | null;
  receiptNumber: string;
  issuedAtIso: string;
  cashierName: string;
  customerLabel: string;
  settings: PrintSettings;
  lines: readonly PrintableCartLine[];
  subtotalUgx: number;
  discountUgx: number;
  roundingUgx: number;
  totalUgx: number;
  payments: readonly ReceiptPaymentItem[];
  changeUgx: number;
}

/**
 * The printed sale. Pharmacy identity comes from the single tenant source only (`tenant.ts`, the
 * verified licence from M11): trading name, legal name and address always, TIN only if set.
 */
export function buildReceiptDocument(input: BuildReceiptInput): ReceiptDocument {
  const lines: ReceiptLineItem[] = input.lines.map((l) => ({
    productId: l.productId ?? null,
    name: `${l.brandName} ${l.strengthLabel}`.trim(),
    genericName: l.genericName ?? null,
    qty: l.qty,
    unitLabel: l.unitName,
    ...(l.unitBaseQty !== undefined && l.baseUnitName
      ? { baseQty: l.unitBaseQty, baseUnitLabel: l.baseUnitName }
      : {}),
    unitPriceUgx: l.unitPriceUgx,
    lineTotalUgx: l.qty * l.unitPriceUgx - l.discountUgx,
    labelInstructions: doseInstructionsFor(l),
    // "Keep out of reach of children" always prints; the dispenser adds Shake well / Complete the course.
    warnings: ['keep_out_of_reach', ...(l.labelWarnings ?? [])],
  }));
  return {
    tradingName: input.tenant.tradingName,
    legalName: input.tenant.legalName,
    address: input.tenant.address,
    tin: input.tenant.tin,
    watermark: input.licenceId
      ? makeWatermark(
          input.licenceId,
          'receipt',
          input.receiptNumber,
          Date.parse(input.issuedAtIso),
        )
      : null,
    // "TEST — NOT FOR SALE" on every receipt, and so on every label and slip made from it (ADR-016).
    stamp: testStamp(),
    receiptNumber: input.receiptNumber,
    issuedAtIso: input.issuedAtIso,
    cashierName: input.cashierName,
    patientName: patientNameFrom(input.customerLabel),
    dispenserInitials: input.settings.dispenserInitials || null,
    lines,
    subtotalUgx: input.subtotalUgx,
    discountUgx: input.discountUgx,
    roundingUgx: input.roundingUgx,
    totalUgx: input.totalUgx,
    payments: input.payments,
    changeUgx: input.changeUgx,
  };
}

/**
 * With a label printer the labels carry the dose and the receipt keeps a compact copy as backup;
 * without one the receipt carries tear-off slips (PLAN §9.6 "Budget" setup).
 */
export function receiptOptionsFor(settings: PrintSettings, poweredBy = true): ReceiptOptions {
  const d = DEFAULT_PRINT_SETTINGS;
  return {
    dose: settings.labelSize === 'off' ? 'tearOff' : 'list',
    ...(poweredBy ? {} : { poweredBy: false }),
    // Printer-model settings (PRINT1), only when they differ from the old fixed behaviour.
    ...(settings.receiptCols !== d.receiptCols ? { cols: settings.receiptCols } : {}),
    ...(settings.receiptCodePage !== d.receiptCodePage
      ? { codePage: settings.receiptCodePage }
      : {}),
    ...(settings.receiptCut !== d.receiptCut ? { cut: settings.receiptCut } : {}),
    ...(settings.cashDrawer !== d.cashDrawer ? { drawer: settings.cashDrawer } : {}),
    ...(settings.receiptFooter !== '' ? { footer: settings.receiptFooter } : {}),
  };
}

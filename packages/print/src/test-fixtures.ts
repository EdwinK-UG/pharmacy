import type { LabelDocument } from './label.js';
import type { ReceiptDocument } from './receipt.js';

/** Titanium pilot identity: no TIN. Mirrors `brand/*.json` (the tenant source until M11). */
export const PILOT = {
  tradingName: 'Titanium Family Medicare',
  legalName: 'TITANIUM FAMILY MEDICARE LIMITED',
  address: 'Masanafu, Sentema Road, Kampala',
  tin: null,
} as const;

/** Two dispensed items (one with extra warnings) and one plain item. Fixed instants, no TIN. */
export const pilotReceipt: ReceiptDocument = {
  ...PILOT,
  receiptNumber: 'RCP-T1-000042',
  issuedAtIso: '2026-11-28T09:15:00.000Z', // 12:15 in Kampala
  cashierName: 'Counter Cashier',
  patientName: 'Nakato Sarah',
  dispenserInitials: 'EK',
  lines: [
    {
      name: 'Amoxicillin 500mg',
      genericName: 'Amoxicillin',
      qty: 15,
      unitLabel: 'capsule',
      unitPriceUgx: 400,
      lineTotalUgx: 6000,
      labelInstructions: 'Take 1 capsule 3 times a day for 5 days',
      warnings: ['keep_out_of_reach', 'complete_course'],
    },
    {
      name: 'Panadol 500mg',
      genericName: 'Paracetamol',
      qty: 10,
      unitLabel: 'tablet',
      unitPriceUgx: 250,
      lineTotalUgx: 2500,
      labelInstructions: 'Take 2 tablets 3 times a day for 5 days',
    },
    {
      name: 'Surgical gloves (box)',
      qty: 1,
      unitLabel: 'box',
      unitPriceUgx: 12000,
      lineTotalUgx: 12000,
    },
  ],
  subtotalUgx: 20500,
  discountUgx: 500,
  roundingUgx: 0,
  totalUgx: 20000,
  payments: [
    { method: 'cash', amountUgx: 15000 },
    { method: 'mobile money', amountUgx: 10000, ref: 'MM123456' },
  ],
  changeUgx: 5000,
};

/** A pharmacy that does have a TIN and phone, no patient, no initials (a write-in line). */
export const taxedReceipt: ReceiptDocument = {
  tradingName: 'Dawa Demo Pharmacy',
  legalName: 'DAWA DEMO PHARMACY LIMITED',
  address: 'Plot 12, Kampala Road, Kampala',
  phone: '+256 700 000 000',
  tin: '1000123456',
  receiptNumber: 'RCP-T1-000001',
  issuedAtIso: '2026-01-05T21:30:00.000Z', // 00:30 on 06/01 in Kampala
  cashierName: 'Cashier 1',
  lines: [
    {
      name: 'Coartem 20/120mg',
      genericName: 'Artemether/Lumefantrine',
      qty: 24,
      unitLabel: 'tablet',
      unitPriceUgx: 1500,
      lineTotalUgx: 36000,
      labelInstructions: 'Take 4 tablets twice a day for 3 days',
      warnings: ['keep_out_of_reach', 'shake_well', 'complete_course'],
    },
  ],
  subtotalUgx: 36000,
  discountUgx: 0,
  roundingUgx: -50,
  totalUgx: 35950,
  payments: [{ method: 'cash', amountUgx: 40000 }],
  changeUgx: 4050,
};

/** A deliberately long dose and name: must flow onto a continuation label, never be cut. */
export const longDoseLabel: LabelDocument = {
  ...PILOT,
  patientName: 'Namukasa Florence Kyomuhendo',
  itemName: 'Amoxicillin + Clavulanic acid 625mg',
  genericName: 'Amoxicillin/Clavulanic acid',
  instructions:
    'Take 1 tablet 3 times a day for 14 days, at the start of a meal, with a full glass of water',
  qty: 42,
  unitLabel: 'tablet',
  issuedAtIso: '2026-11-28T09:15:00.000Z',
  dispenserInitials: 'EK',
  warnings: ['keep_out_of_reach', 'complete_course'],
  receiptNumber: 'RCP-T1-000043',
};

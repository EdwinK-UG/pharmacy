import { GuidedSaleRecordedPayloadSchema } from './guided-sale/record.js';
import { VoiceSaleRecordedPayloadSchema } from './voice-sale/record.js';
import { PUBLIC_KEY_FORMAT, SIGNATURE_FORMAT, WRAPPED_KEY_FORMAT } from './op-signing.js';
import { z } from 'zod';
import { HASH_FORMAT } from './credentials.js';
import { isValidE164Uganda } from './phone.js';
import { PERMISSIONS, ROLES } from './permissions.js';
import { PRODUCT_KINDS } from './product-kind.js';
import { parseSettingValue, ReturnExcessSchema } from './settings.js';
import { StockCountSchema, StockSeenSchema } from './stock-review-metadata.js';

const safeInt = z.number().int().safe();

export const BatchStatusSchema = z.enum([
  'available',
  'quarantined',
  'recalled',
  'expired',
  'damaged',
]);

export const MovementTypeSchema = z.enum([
  'receive',
  'sale',
  'refund',
  'adjust',
  'transfer_in',
  'transfer_out',
  'return_supplier',
  'expire_writeoff',
  'damage',
  'dispose',
]);

export const PaymentMethodSchema = z.enum([
  'cash',
  'momo_mtn',
  'momo_airtel',
  'card',
  'credit',
  'insurance',
]);

export const RegulatoryClassSchema = z.enum([
  'OTC',
  'ClassC',
  'ClassB',
  'ClassA',
  'Controlled',
  'Unclassified',
]);

export const BarcodeSymbologySchema = z.enum([
  'EAN13',
  'EAN8',
  'UPCA',
  'GS1_DATAMATRIX',
  'CODE128',
  'CUSTOM',
]);

export const LocationKindSchema = z.enum([
  'shelf',
  'fridge',
  'controlled_cupboard',
  'bulk_store',
  'quarantine',
]);

export const ProductKindSchema = z.enum(PRODUCT_KINDS);

export const GenericUpsertedPayloadSchema = z.object({
  genericId: z.string().min(1),
  fields: z.object({
    innName: z.string().min(1).optional(),
    synonyms: z.array(z.string().min(1)).optional(),
  }),
});

export const ProductUpsertedPayloadSchema = z.object({
  productId: z.string().min(1),
  fields: z.object({
    genericId: z.string().nullable().optional(),
    brandName: z.string().min(1).optional(),
    strengthValue: z.string().nullable().optional(),
    strengthUnit: z.string().nullable().optional(),
    dosageForm: z.string().nullable().optional(),
    route: z.string().nullable().optional(),
    manufacturer: z.string().nullable().optional(),
    ndaRegNo: z.string().nullable().optional(),
    regClass: RegulatoryClassSchema.optional(),
    /** What the product is; absent means a medicine (every product made before P1b). */
    kind: ProductKindSchema.optional(),
    isControlled: z.boolean().optional(),
    coldChain: z.boolean().optional(),
    storageNote: z.string().nullable().optional(),
    therapeuticClass: z.string().nullable().optional(),
    lasaFlag: z.boolean().optional(),
    active: z.boolean().optional(),
    vatCode: z.string().nullable().optional(),
    efrisCommodityCode: z.string().nullable().optional(),
  }),
});

/** Why a product was taken off the shelf list: always a few real words, never blank. */
const LifecycleReasonSchema = z.string().trim().min(3).max(300);

/** A product with no history at all is removed: it disappears for good (the op stays in the ledger). */
export const ProductRemovedPayloadSchema = z.object({
  productId: z.string().min(1),
  reason: LifecycleReasonSchema,
});

/** A product with history is discontinued: hidden from selling and receiving, history intact. */
export const ProductDiscontinuedPayloadSchema = z.object({
  productId: z.string().min(1),
  reason: LifecycleReasonSchema,
  /** Stock on hand (base units) the person was shown and confirmed; recorded for the audit trail. */
  stockOnHandBase: safeInt.nonnegative().optional(),
});

export const ProductReactivatedPayloadSchema = z.object({
  productId: z.string().min(1),
  reason: LifecycleReasonSchema,
});

export const ProductUnitUpsertedPayloadSchema = z.object({
  productId: z.string().min(1),
  level: z.string().min(1),
  name: z.string().min(1),
  baseQty: safeInt.positive(),
  sellPriceUgx: safeInt.nonnegative(),
  barcode: z.string().nullable().optional(),
  splittable: z.boolean(),
});

export const ProductBarcodeUpsertedPayloadSchema = z.object({
  barcodeId: z.string().min(1),
  productId: z.string().min(1),
  code: z.string().min(1),
  symbology: BarcodeSymbologySchema,
  unitLevel: z.string().min(1),
});

export const SupplierUpsertedPayloadSchema = z.object({
  supplierId: z.string().min(1),
  fields: z.object({
    name: z.string().min(1).optional(),
    tin: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
    returnPolicyMonths: safeInt.nonnegative().nullable().optional(),
    active: z.boolean().optional(),
  }),
});

export const LocationUpsertedPayloadSchema = z.object({
  locationId: z.string().min(1),
  fields: z.object({
    branchId: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    kind: LocationKindSchema.optional(),
    active: z.boolean().optional(),
  }),
});

export const BatchReceivedPayloadSchema = z.object({
  batchId: z.string().min(1),
  productId: z.string().min(1),
  batchNo: z.string().min(1),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  gtin: z.string().nullable().optional(),
  supplierId: z.string().nullable().optional(),
  costPerBaseUnit: safeInt.nonnegative(),
  receivedAt: z.string().min(1),
  locationId: z.string().nullable().optional(),
  qtyBase: safeInt.positive(),
  movementId: z.string().min(1),
  refType: z.string().nullable().optional(),
  refId: z.string().nullable().optional(),
  /** True when `batchNo` was made up by the app (no number on the invoice or pack). */
  batchAuto: z.boolean().optional(),
  stockCount: StockCountSchema.optional(),
  stockSeen: StockSeenSchema.optional(),
});

export const BatchStatusChangedPayloadSchema = z.object({
  batchId: z.string().min(1),
  status: BatchStatusSchema,
  reason: z.string().nullable().optional(),
});

export const StockMovedPayloadSchema = z.object({
  movementId: z.string().min(1),
  batchId: z.string().min(1),
  productId: z.string().min(1),
  qtyBase: safeInt.refine((v) => v !== 0, 'qtyBase must be non-zero'),
  movementType: MovementTypeSchema,
  refType: z.string().nullable().optional(),
  refId: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  stockCount: StockCountSchema.optional(),
  stockSeen: StockSeenSchema.optional(),
});

export const SaleLinePayloadSchema = z.object({
  lineId: z.string().min(1),
  productId: z.string().min(1),
  batchId: z.string().nullable(),
  movementId: z.string().min(1),
  unitLevel: z.string().min(1),
  qty: safeInt.positive(),
  qtyBase: safeInt.positive(),
  unitPriceUgx: safeInt.nonnegative(),
  discountUgx: safeInt.nonnegative(),
  discountReason: z.string().nullable().optional(),
  costBaseUgx: safeInt.nonnegative(),
  labelInstructions: z.string().nullable().optional(),
});

export const SalePaymentPayloadSchema = z.object({
  paymentId: z.string().min(1),
  method: PaymentMethodSchema,
  amountUgx: safeInt.nonnegative(),
  ref: z.string().nullable().optional(),
});

export const SaleCompletedPayloadSchema = z.object({
  saleId: z.string().min(1),
  number: z.string().min(1),
  channel: z.enum(['retail', 'wholesale']),
  cashierId: z.string().min(1),
  customerId: z.string().nullable().optional(),
  /** A retail patient picked on Sell (F2). Kept apart from `customerId` (a wholesale account or a typed label). */
  patientId: z.string().min(1).nullable().optional(),
  shiftId: z.string().nullable().optional(),
  subtotalUgx: safeInt.nonnegative(),
  discountUgx: safeInt.nonnegative(),
  taxUgx: safeInt.nonnegative(),
  totalUgx: safeInt.nonnegative(),
  roundingUgx: safeInt,
  createdAt: z.string().min(1),
  efrisFdn: z.string().nullable().optional(),
  lines: z.array(SaleLinePayloadSchema).min(1),
  payments: z.array(SalePaymentPayloadSchema).min(1),
  /** Kept only when `compliance.logOverrides` is on (stripped otherwise). */
  complianceOverrides: z
    .array(z.object({ ruleId: z.string().min(1), reason: z.string().nullable().optional() }))
    .optional(),
  stockSeen: StockSeenSchema.optional(),
});

export const SaleRefundedPayloadSchema = z.object({
  refundId: z.string().min(1),
  originalSaleId: z.string().min(1),
  reason: z.string().min(1),
  createdAt: z.string().min(1),
  /**
   * The open shift whose till paid the refund, so a closed Z-report never changes afterwards
   * (final review A, item 7). Optional: ops written before it was added have none, and are then
   * netted in the sale's own shift as before.
   */
  shiftId: z.string().min(1).nullable().optional(),
  lines: z
    .array(
      z.object({
        movementId: z.string().min(1),
        batchId: z.string().min(1),
        productId: z.string().min(1),
        qtyBase: safeInt.positive(),
      }),
    )
    .min(1),
  stockSeen: StockSeenSchema.optional(),
});

export const SaleVoidedPayloadSchema = z.object({
  voidId: z.string().min(1),
  originalSaleId: z.string().min(1),
  reason: z.string().min(1),
  voidedAt: z.string().min(1),
  /** The open shift in which the void happened (see `sale.refunded`). Optional on old ops. */
  shiftId: z.string().min(1).nullable().optional(),
  lines: z.array(
    z.object({
      movementId: z.string().min(1),
      originalMovementId: z.string().min(1).optional(),
      batchId: z.string().nullable(),
      productId: z.string().min(1),
      qtyBase: safeInt.positive(),
    }),
  ),
  stockSeen: StockSeenSchema.optional(),
});

export const ShiftOpenedPayloadSchema = z.object({
  shiftId: z.string().min(1),
  userId: z.string().min(1),
  openingFloatUgx: safeInt.nonnegative(),
  openedAt: z.string().min(1),
});

export const ShiftClosedPayloadSchema = z.object({
  shiftId: z.string().min(1),
  closedAt: z.string().min(1),
  countedCashUgx: safeInt.nonnegative(),
  expectedCashUgx: safeInt.nonnegative(),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
function isoDateOrNull() {
  return isoDate.nullable();
}

export const GrnLinePayloadSchema = z.object({
  lineId: z.string().min(1),
  movementId: z.string().min(1),
  batchId: z.string().min(1),
  productId: z.string().min(1),
  description: z.string().min(1),
  packText: z.string().nullable().optional(),
  invoicedQty: safeInt.nonnegative(),
  receivedQty: safeInt.nonnegative(),
  freeQty: safeInt.nonnegative().default(0),
  unitLevel: z.string().min(1),
  unitBaseQty: safeInt.positive(),
  qtyBaseReceived: safeInt.nonnegative(),
  unitCostUgx: safeInt.nonnegative(),
  costPerBaseUnitUgx: safeInt.nonnegative(),
  lineTotalUgx: safeInt.nonnegative(),
  batchNo: z.string().min(1),
  /** True when `batchNo` was made up by the app because the invoice and the pack had none. */
  batchAuto: z.boolean().optional(),
  expiryDate: isoDate,
  gtin: z.string().nullable().optional(),
  locationId: z.string().nullable().optional(),
  discrepancyReason: z.enum(['short', 'damaged', 'wrong_item', 'over']).nullable().optional(),
  verified: z.boolean().default(true),
  newSellPriceUgx: safeInt.nonnegative().nullable().optional(),
});

export const GrnPostedPayloadSchema = z.object({
  grnId: z.string().min(1),
  grnNo: z.string().min(1),
  supplierId: z.string().min(1),
  invoiceNo: z.string().min(1),
  invoiceDate: isoDate,
  subtotalUgx: safeInt.nonnegative(),
  discountUgx: safeInt.nonnegative().default(0),
  taxUgx: safeInt.nonnegative().default(0),
  totalUgx: safeInt.nonnegative(),
  payableId: z.string().min(1),
  dueDate: isoDate.nullable().optional(),
  verifiedBy: z.string().min(1),
  postedAt: z.string().min(1),
  lines: z.array(GrnLinePayloadSchema).min(1),
  stockSeen: StockSeenSchema.optional(),
});

export const SupplierAliasLearnedPayloadSchema = z.object({
  aliasId: z.string().min(1),
  supplierId: z.string().min(1),
  supplierCode: z.string().nullable().optional(),
  normalizedDescription: z.string().min(1),
  productId: z.string().min(1),
  unitLevel: z.string().min(1),
  createdAt: z.string().min(1),
});

export const SupplierTemplateSavedPayloadSchema = z.object({
  templateId: z.string().min(1),
  supplierId: z.string().min(1),
  name: z.string().min(1),
  sourceKind: z.enum(['csv', 'xlsx', 'pdf', 'ocr']),
  columnMapJson: z.string().min(2),
  updatedAt: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// M07 wholesale desk (PLAN §10)
// ---------------------------------------------------------------------------------------------

export const CustomerTypeSchema = z.enum([
  'pharmacy',
  'drug_shop',
  'clinic',
  'hospital',
  'ngo',
  'individual',
  'other',
]);

export const PriceListKindSchema = z.enum(['retail', 'wholesale', 'contract']);

/** A person's signature on an op they wrote (ADR-035); optional in version 1 payloads. */
export const OpSignatureSchema = z.string().regex(SIGNATURE_FORMAT).optional();

/** A person's signing key: the public half, and the secret half wrapped under their password. */
export const SigningKeySchema = z
  .object({
    publicKey: z.string().regex(PUBLIC_KEY_FORMAT),
    wrapped: z.string().regex(WRAPPED_KEY_FORMAT),
  })
  .optional();

/** A settings change. The value is validated against the key's own schema (settings.ts). */
export const SettingChangedPayloadSchema = z
  .object({
    /** The writer's own signature, once they have a signing key (ADR-035). */
    signature: OpSignatureSchema,
    key: z.string().min(1),
    value: z.union([z.string(), safeInt, z.boolean()]),
  })
  .superRefine((p, ctx) => {
    try {
      parseSettingValue(p.key, p.value);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : 'invalid setting value',
      });
    }
  });

/** Every field is optional: no identifier (licence, TIN) is ever required (PLAN §3.1 #6). */
export const CustomerUpsertedPayloadSchema = z.object({
  customerId: z.string().min(1),
  createdAt: z.string().min(1).optional(),
  fields: z.object({
    name: z.string().min(1).optional(),
    type: CustomerTypeSchema.optional(),
    contactName: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
    route: z.string().nullable().optional(),
    tin: z.string().nullable().optional(),
    licenceNo: z.string().nullable().optional(),
    licenceExpiry: isoDateOrNull().optional(),
    priceListId: z.string().nullable().optional(),
    creditLimitUgx: safeInt.nonnegative().nullable().optional(),
    termsDays: safeInt.nonnegative().max(365).optional(),
    minShelfLifeMonths: safeInt.nonnegative().max(120).nullable().optional(),
    repUserId: z.string().nullable().optional(),
    active: z.boolean().optional(),
  }),
});

export const PriceListUpsertedPayloadSchema = z.object({
  priceListId: z.string().min(1),
  fields: z.object({
    name: z.string().min(1).optional(),
    kind: PriceListKindSchema.optional(),
    active: z.boolean().optional(),
  }),
});

/** Sets (or, with `priceUgx: null`, removes) one quantity-break price. Changes are ledger ops. */
export const PriceListItemSetPayloadSchema = z.object({
  priceListId: z.string().min(1),
  productId: z.string().min(1),
  unitLevel: z.string().min(1),
  minQty: safeInt.positive(),
  priceUgx: safeInt.nonnegative().nullable(),
});

export const WholesaleInvoiceLinePayloadSchema = z.object({
  lineId: z.string().min(1),
  productId: z.string().min(1),
  /** Required: every wholesale invoice line carries batch and expiry (PLAN §10.2). */
  batchId: z.string().min(1),
  batchNo: z.string().min(1),
  expiryDate: isoDate,
  movementId: z.string().min(1),
  unitLevel: z.string().min(1),
  qty: safeInt.positive(),
  qtyBase: safeInt.positive(),
  unitPriceUgx: safeInt.nonnegative(),
  discountUgx: safeInt.nonnegative(),
  costBaseUgx: safeInt.nonnegative(),
  /** Business note when short-dated stock was deliberately included (not a compliance log). */
  shelfLifeOverrideReason: z.string().nullable().optional(),
});

export const SignedOrderModeCaptureSchema = z.enum(['lpo_photo', 'signature', 'reference']);

export const SignedOrderCapturePayloadSchema = z.object({
  signedOrderId: z.string().min(1),
  mode: SignedOrderModeCaptureSchema,
  ref: z.string().nullable().optional(),
  purchaserName: z.string().nullable().optional(),
  purchaserAddress: z.string().nullable().optional(),
  occupation: z.string().nullable().optional(),
  purpose: z.string().nullable().optional(),
});

export const WholesaleInvoiceIssuedPayloadSchema = z.object({
  documentId: z.string().min(1),
  saleId: z.string().min(1),
  /** `INV-<device>-<seq>` (Q08). */
  number: z.string().min(1),
  /** Delivery note issued together with the invoice. */
  deliveryNoteNo: z.string().min(1),
  /** NULL for walk-in cash sales (credit then is not allowed). */
  customerId: z.string().nullable(),
  /** Buyer name printed on the invoice. "Walk-in" is allowed for cash sales. */
  customerName: z.string().min(1),
  cashierId: z.string().min(1),
  shiftId: z.string().nullable().optional(),
  subtotalUgx: safeInt.nonnegative(),
  discountUgx: safeInt.nonnegative(),
  taxUgx: safeInt.nonnegative(),
  totalUgx: safeInt.nonnegative(),
  createdAt: z.string().min(1),
  dueDate: isoDateOrNull().optional(),
  lines: z.array(WholesaleInvoiceLinePayloadSchema).min(1),
  /** Money received at the desk (never `credit`). */
  payments: z.array(
    z.object({
      paymentId: z.string().min(1),
      method: PaymentMethodSchema.exclude(['credit']),
      amountUgx: safeInt.positive(),
      ref: z.string().nullable().optional(),
    }),
  ),
  /** The balance sold on account. payments + creditUgx must equal totalUgx exactly. */
  creditUgx: safeInt.nonnegative(),
  /** Signed order, captured only when `wholesale.signedOrder` is not `off` (stripped otherwise). */
  signedOrder: SignedOrderCapturePayloadSchema.optional(),
  /** Set by the command bus when `wholesale.signedOrder = follow_up`. */
  signedOrderFollowUp: z
    .object({ signedOrderId: z.string().min(1), dueBy: z.string().min(1) })
    .optional(),
  /** Kept only when `compliance.logOverrides` is on (stripped otherwise). */
  complianceOverrides: z
    .array(z.object({ ruleId: z.string().min(1), reason: z.string().nullable().optional() }))
    .optional(),
  stockSeen: StockSeenSchema.optional(),
});

export const WholesalePaymentReceivedPayloadSchema = z.object({
  paymentId: z.string().min(1),
  customerId: z.string().min(1),
  method: PaymentMethodSchema.exclude(['credit']),
  amountUgx: safeInt.positive(),
  ref: z.string().nullable().optional(),
  receivedAt: z.string().min(1),
  /**
   * The open shift whose till took a cash payment, so expected cash includes it (final review A,
   * item 8). Required by the command layer for cash; optional here so old ops still replay.
   */
  shiftId: z.string().min(1).nullable().optional(),
  /** How the payment settles open invoices. Any remainder stays as customer credit. */
  allocations: z.array(z.object({ documentId: z.string().min(1), amountUgx: safeInt.positive() })),
});

export const WholesaleReturnLinePayloadSchema = z.object({
  lineId: z.string().min(1),
  /** The `sale_lines.id` of the invoice line being returned. */
  originalLineId: z.string().min(1),
  /** New quarantined batch (same product, batch no and expiry) that receives the goods. */
  quarantineBatchId: z.string().min(1),
  movementId: z.string().min(1),
  unitLevel: z.string().min(1),
  qty: safeInt.positive(),
  qtyBase: safeInt.positive(),
  /** Credit value of this line, computed by the command layer (returnLineCreditUgx). */
  creditUgx: safeInt.nonnegative(),
});

export const WholesaleReturnPostedPayloadSchema = z.object({
  creditNoteId: z.string().min(1),
  /** `CN-<device>-<seq>` (Q08). */
  number: z.string().min(1),
  originalDocumentId: z.string().min(1),
  customerId: z.string().nullable(),
  /** A return reason is required (PLAN §10.4). */
  reason: z.string().trim().min(1),
  createdAt: z.string().min(1),
  /**
   * Money paid back to the customer now (Q23). With `excessHandling = pay_back` it equals the part
   * of the credit that the invoice no longer owes; with `account_credit` it is 0 and that part
   * stays as credit on the customer account. The name is historical: see `refundMethod`.
   */
  cashRefundUgx: safeInt.nonnegative().default(0),
  /**
   * Q23: pay the excess back, or keep it as account credit. Absent means the owner's setting
   * `wholesale.returnExcess` (default pay back); the command layer stamps the resolved value.
   * A walk-in has no account, so it is always `pay_back`.
   */
  excessHandling: ReturnExcessSchema.optional(),
  /** How the money was paid back: cash from the till (default) or the original non-cash method. */
  refundMethod: PaymentMethodSchema.exclude(['credit']).optional(),
  /**
   * The open shift whose till paid the cash refund, so the Z-report nets it out (PLAN §10.4).
   * Without it the refund cannot be attributed to a till.
   */
  shiftId: z.string().nullable().optional(),
  /**
   * Part of the credit that reduces the original invoice's outstanding amount. Computed by the
   * command layer and carried in the payload so replays and syncs never depend on op order.
   * Absent on ops written before M08 (the projection then derives it).
   */
  appliedToInvoiceUgx: safeInt.nonnegative().optional(),
  lines: z.array(WholesaleReturnLinePayloadSchema).min(1),
  stockSeen: StockSeenSchema.optional(),
});

export const WholesaleSignedOrderReceivedPayloadSchema = z.object({
  signedOrderId: z.string().min(1),
  ref: z.string().nullable().optional(),
  receivedAt: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// M08 alerts & notifications (PLAN §8)
// ---------------------------------------------------------------------------------------------

export const AlertSeveritySchema = z.enum(['info', 'warning', 'critical']);
export const AlertKindSchema = z.enum(['expiry', 'low_stock', 'backup']);
export const NotificationChannelSchema = z.enum(['in_app', 'email', 'sms']);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Alert after `days` before expiry. The tightest lead reached decides the severity. */
export const ExpiryLeadSchema = z.object({
  days: safeInt.min(0).max(3650),
  severity: AlertSeveritySchema,
});

const ruleScope = {
  scopeType: z.enum(['global', 'category', 'product']),
  /** NULL for global; the category (therapeutic class) or the product id otherwise. */
  scopeId: z.string().min(1).nullable(),
  /** An inactive rule mutes that scope (a product can opt out of a global rule). */
  active: z.boolean(),
};

/**
 * An owner alert rule (PLAN §8.1). Expiry: lead times in days ("6, 3 and 1 months" = 180/90/30).
 * Stock: a fixed quantity in any unit ("below 5 boxes"), converted to base units on evaluation.
 * Days-of-cover arrives with forecasting (§8.3); `kind` is the extension point.
 */
export const AlertRuleSetPayloadSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('expiry'),
      ...ruleScope,
      params: z.object({ leads: z.array(ExpiryLeadSchema).min(1).max(12) }),
    }),
    z.object({
      kind: z.literal('stock'),
      ...ruleScope,
      params: z.object({ minQty: safeInt.nonnegative(), unitLevel: z.string().min(1) }),
    }),
  ])
  .superRefine((p, ctx) => {
    if ((p.scopeType === 'global') !== (p.scopeId === null)) {
      ctx.addIssue({
        code: 'custom',
        message: 'A global rule has no scopeId; category and product rules need one',
      });
    }
    if (p.kind === 'expiry') {
      const days = p.params.leads.map((l) => l.days);
      if (new Set(days).size !== days.length) {
        ctx.addIssue({ code: 'custom', message: 'Each expiry lead time must be different' });
      }
    }
  });

const alertData = z.record(z.string(), z.union([z.string(), safeInt, z.boolean(), z.null()]));

/**
 * An alert fires on a state change. `change` is `new` (it was not open), `escalated` (a higher
 * tier: it notifies again) or `downgraded` (a lower tier: details refresh silently, no notice).
 */
export const AlertRaisedPayloadSchema = z.object({
  alertId: z.string().min(1),
  /** One row per thing the alert is about, e.g. `expiry:<batchId>`, `low_stock:<productId>`. */
  dedupeKey: z.string().min(1),
  kind: AlertKindSchema,
  change: z.enum(['new', 'escalated', 'downgraded']),
  severity: AlertSeveritySchema,
  tier: safeInt.positive(),
  productId: z.string().nullable(),
  batchId: z.string().nullable(),
  title: z.string().min(1),
  body: z.string(),
  data: alertData,
  raisedAt: z.string().min(1),
});

export const AlertResolvedPayloadSchema = z.object({
  dedupeKey: z.string().min(1),
  resolvedAt: z.string().min(1),
  reason: z.string().nullable().optional(),
  stockCount: StockCountSchema.optional(),
  stockSeen: StockSeenSchema.optional(),
});

export const AlertReadPayloadSchema = z.object({
  alertIds: z.array(z.string().min(1)).min(1),
  userId: z.string().min(1),
  readAt: z.string().min(1),
});

/**
 * Expiry banner tiers by urgency (PLAN §8.1). `watch` = inside the outer lead time (yellow), `soon`
 * = the middle one (amber), `urgent` = the inner one, 1 month by default (red), `expired` = past
 * expiry and still in stock (deep red).
 */
export const ExpiryBannerTierSchema = z.enum(['watch', 'soon', 'urgent', 'expired']);

/** Urgency rank of each tier: a higher rank is more urgent. Stored in `expiry_acks.tier`. */
export const EXPIRY_TIER_RANK: Record<z.infer<typeof ExpiryBannerTierSchema>, number> = {
  watch: 1,
  soon: 2,
  urgent: 3,
  expired: 4,
};

/** What the person who answered the expiry banner decided to do with a batch. */
export const ExpiryAckActionSchema = z.enum([
  'return_to_supplier',
  'quarantine',
  'discount',
  'leave_on_shelf',
  'write_off',
]);

/**
 * Someone answered the expiry banner for one batch at one tier. Who and when come from the op
 * (actor and time). A batch that later reaches a MORE urgent tier needs a new answer.
 */
export const ExpiryAcknowledgedPayloadSchema = z.object({
  batchId: z.string().min(1),
  tier: ExpiryBannerTierSchema,
  action: ExpiryAckActionSchema,
  note: z.string().trim().max(200).nullable().optional(),
  acknowledgedAt: z.string().min(1),
});

export const AlertDismissedPayloadSchema = z.object({
  dedupeKey: z.string().min(1),
  userId: z.string().min(1),
  dismissedAt: z.string().min(1),
});

export const NotificationPrefsValueSchema = z.object({
  channels: z.array(NotificationChannelSchema).min(1),
  delivery: z.enum(['immediate', 'daily', 'weekly']),
  digestTime: hhmm,
  digestWeekday: safeInt.min(0).max(6),
  quietStart: hhmm.nullable(),
  quietEnd: hhmm.nullable(),
  quietAllowCritical: z.boolean(),
  minSeverity: AlertSeveritySchema,
  emailAddress: z.string().trim().email().nullable(),
});

/** Preferences are per user and per alert type; `*` is the user's default (PLAN §8.2). */
export const NotificationPrefSetPayloadSchema = z.object({
  userId: z.string().min(1),
  alertType: z.enum(['*', 'expiry', 'low_stock']),
  /** `null` removes that override, so the user's `*` default applies again. */
  prefs: NotificationPrefsValueSchema.nullable(),
});

/** Removes a rule so the next broader rule (or the built-in default) applies again. */
export const AlertRuleRemovedPayloadSchema = z.object({
  kind: z.enum(['expiry', 'stock']),
  scopeType: z.enum(['global', 'category', 'product']),
  scopeId: z.string().min(1).nullable(),
});

/**
 * A message waiting to leave the device. The op holds REFERENCES only (alert ids, or the digest
 * period): the subject and body are rendered from the alert rows at delivery time. Embedding the
 * rendered HTML would put a copy of every digest (hundreds of KB on a big catalogue) into the
 * append-only, hash-chained ledger, where it can never be removed.
 */
export const OutboxQueuedPayloadSchema = z.object({
  outboxId: z.string().min(1),
  userId: z.string().min(1),
  channel: z.enum(['email', 'sms']),
  toAddress: z.string().min(1),
  kind: z.enum(['alert', 'digest']),
  /** For a digest: how often it is sent. A digest lists the user's open alerts at delivery. */
  period: z.enum(['daily', 'weekly']).nullable().optional(),
  /** A logical message is queued once: a second request with the same key is rejected. */
  dedupeKey: z.string().min(1),
  /** The alerts an `alert` message is about (at most 100 per message; empty for a digest). */
  alertIds: z.array(z.string().min(1)).max(100),
  /** Do not send before this instant (quiet hours end, digest time). */
  notBefore: z.string().min(1),
  createdAt: z.string().min(1),
});

export const OutboxStatusChangedPayloadSchema = z.object({
  outboxId: z.string().min(1),
  /** `cancelled`: nothing left to report by the time it was due (the alerts were resolved). */
  status: z.enum(['queued', 'sent', 'failed', 'cancelled']),
  attempts: safeInt.nonnegative(),
  error: z.string().nullable(),
  /** New earliest send time (retry back-off); unchanged when absent. */
  notBefore: z.string().min(1).optional(),
  at: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// M10 users, roles & duty (PLAN §2.1, §13)
// ---------------------------------------------------------------------------------------------

export const RoleSchema = z.enum(ROLES);
export const PermissionSchema = z.enum(PERMISSIONS);
/** A scrypt hash string (credentials.ts). The PIN or password itself never enters an op. */
export const CredentialHashSchema = z.string().regex(HASH_FORMAT);

export const UserCreatedPayloadSchema = z.object({
  /** The writer's own signature, once they have a signing key (ADR-035). */
  signature: OpSignatureSchema,
  /** A new signing key, with a password only (ADR-035). */
  signingKey: SigningKeySchema,
  userId: z.string().min(1),
  displayName: z.string().trim().min(1).max(60),
  role: RoleSchema,
  /** Printed on dispensing labels ("Dispensed by"). */
  initials: z.string().trim().max(6).nullable().optional(),
  createdAt: z.string().min(1),
  pinHash: CredentialHashSchema,
  /** Required for the owner and pharmacist roles (checked by the command layer). */
  passwordHash: CredentialHashSchema.nullable().optional(),
});

export const UserUpdatedPayloadSchema = z.object({
  /** The writer's own signature, once they have a signing key (ADR-035). */
  signature: OpSignatureSchema,
  userId: z.string().min(1),
  fields: z.object({
    displayName: z.string().trim().min(1).max(60).optional(),
    role: RoleSchema.optional(),
    initials: z.string().trim().max(6).nullable().optional(),
    active: z.boolean().optional(),
  }),
});

export const UserCredentialSetPayloadSchema = z.object({
  /** The writer's own signature, once they have a signing key (ADR-035). */
  signature: OpSignatureSchema,
  /** A new signing key, with a password only (ADR-035). */
  signingKey: SigningKeySchema,
  userId: z.string().min(1),
  kind: z.enum(['pin', 'password']),
  hash: CredentialHashSchema,
  changedAt: z.string().min(1),
});

/** Replaces what one role may do. The owner role is fixed and cannot be changed. */
export const RolePermissionsSetPayloadSchema = z
  .object({
    /** The writer's own signature, once they have a signing key (ADR-035). */
    signature: OpSignatureSchema,
    role: RoleSchema.exclude(['owner']),
    allow: z.array(PermissionSchema),
    request: z.array(PermissionSchema),
  })
  .superRefine((p, ctx) => {
    const both = p.allow.filter((a) => p.request.includes(a));
    if (both.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `A permission cannot be both allowed and approval-only: ${both.join(', ')}`,
      });
    }
  });

/** A registered pharmacist signs in as the one on duty at this till (compliance.pharmacistOnDuty). */
export const DutyStartedPayloadSchema = z.object({
  dutyId: z.string().min(1),
  userId: z.string().min(1),
  startedAt: z.string().min(1),
});

export const DutyEndedPayloadSchema = z.object({
  dutyId: z.string().min(1),
  endedAt: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// M11 licensing & EULA (PLAN §14)
// ---------------------------------------------------------------------------------------------

/**
 * Installs (or renews, or activates a device on) the licence. The payload is the licence FILE as
 * issued: the command bus verifies its Ed25519 signature before accepting it, and every later
 * read verifies it again, so nothing here can be edited to change identity, dates or seats.
 */
export const LicenceInstalledPayloadSchema = z.object({
  licenceJson: z.string().min(2).max(50_000),
  installedAt: z.string().min(1),
});

/** A person accepted the end-user licence agreement (click-through, PLAN §14.3 layer 6). */
export const EulaAcceptedPayloadSchema = z.object({
  eulaVersion: z.string().min(1).max(40),
  textHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  licenceId: z.string().nullable(),
  acceptedByName: z.string().trim().min(1).max(100),
  acceptedAt: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// M12 backup & restore (PLAN §3.4, ADR-011)
// ---------------------------------------------------------------------------------------------

const sha256Tag = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/**
 * A full backup (an encrypted `.dawabak` file or a Drive snapshot) finished. This is the only
 * record the ledger keeps of a backup, and it feeds the "last backup" status and the overdue
 * alert. It holds counts and a digest, never data or key material. Op-segment uploads are not
 * ledgered (they would add an op every few minutes); their cursor is device-local.
 */
export const BackupCompletedPayloadSchema = z.object({
  backupId: z.string().min(1),
  destination: z.enum(['file', 'gdrive']),
  /** When the snapshot was taken (not when this op was written). */
  at: z.string().min(1),
  bytes: safeInt.nonnegative(),
  opCount: safeInt.nonnegative(),
  /** Digest of the backed-up content, credentials excluded (see `dbContentDigest`). */
  contentDigest: sha256Tag,
});

/**
 * The whole database was replaced from a backup. It records where the data came from, what was
 * deliberately left out (credentials) and a key check, so the owner can prove they hold the
 * backup key again if the app is closed before the owner credentials are re-created.
 * `redactedOps` maps each credential op whose payload the backup replaced with the locked
 * placeholder to the sha256 of that placeholder payload: the integrity check verifies those ops by
 * chain link plus that digest (ADR-011 §4).
 */
export const LedgerRestoredPayloadSchema = z.object({
  restoreId: z.string().min(1),
  restoredAt: z.string().min(1),
  source: z.object({
    backupId: z.string().min(1),
    destination: z.enum(['file', 'gdrive']),
    createdAt: z.string().min(1),
    deviceId: z.string().min(1),
  }),
  contentDigest: sha256Tag,
  opCount: safeInt.nonnegative(),
  /** `sha256("dawa-bak-keycheck-v1" || dataKey)`: proves possession of the backup key, nothing else. */
  keyCheck: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * The non-secret key wraps from the backup header (the data key wrapped under the passphrase and
   * under the recovery key, with their Argon2id settings). They let the owner prove they hold the
   * backup key after an interrupted restore even if this PC's local keyset is gone (ADR-011 §5).
   */
  keyring: z.object({
    kdf: z.object({
      alg: z.literal('argon2id'),
      m: safeInt.positive(),
      t: safeInt.positive(),
      p: safeInt.positive(),
      salt: z.string().min(1),
    }),
    wraps: z.object({
      passphrase: z.object({ nonce: z.string().min(1), ct: z.string().min(1) }),
      recovery: z.object({ nonce: z.string().min(1), ct: z.string().min(1) }),
    }),
    rkid: z.string().min(1),
  }),
  redactedOps: z
    .record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/))
    .refine((r) => Object.keys(r).length <= 20_000, 'too many redacted ops'),
});

// ---------------------------------------------------------------------------------------------
// P1 pilot onboarding: opening stock count (see docs/adr/017-opening-stock-count.md)
// ---------------------------------------------------------------------------------------------

/**
 * One counted line of an opening stock count: a new batch with an opening movement, in one op.
 * `qtyBase` is the quantity in base units; `unitLevel` and `unitQty` keep how it was entered
 * ("3 boxes") and must agree with the product's unit (checked by the command bus).
 * `countedAt` is when the quantity was OBSERVED on the shelf: units sold before then were already
 * gone from the shelf, units sold after it were not (the count reconciles them differently).
 */
export const OpeningStockCountedPayloadSchema = z.object({
  entryId: z.string().min(1),
  /** Counting happens shelf by shelf; the first entry of a section opens it. */
  sectionId: z.string().min(1),
  sectionLabel: z.string().trim().max(60).nullable().optional(),
  productId: z.string().min(1),
  batchId: z.string().min(1),
  movementId: z.string().min(1),
  batchNo: z.string().min(1),
  batchAuto: z.boolean().optional(),
  expiryDate: isoDate,
  /** 0 when the cost is not known (cost is optional at the shelf). */
  costPerBaseUnit: safeInt.nonnegative(),
  qtyBase: safeInt.positive(),
  unitLevel: z.string().min(1),
  unitQty: safeInt.positive(),
  gtin: z.string().nullable().optional(),
  locationId: z.string().nullable().optional(),
  /** P1d: who counted it on a phone (the importer is the ledger actor). Absent for a count made on this PC. */
  counterName: z.string().trim().max(60).nullable().optional(),
  /** P1d: the content hash of the phone count file this line came from. */
  importFileHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .optional(),
  /** ISO-8601 UTC, like every sale's `createdAt` (it is compared with them as text). */
  countedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/),
  stockSeen: StockSeenSchema.optional(),
});

/** Takes one counted line back (a wrong entry) before its section is finished. */
export const OpeningStockVoidedPayloadSchema = z.object({
  entryId: z.string().min(1),
  /** The reversing movement. */
  movementId: z.string().min(1),
  reason: z.string().trim().max(200).nullable().optional(),
  voidedAt: z.string().min(1),
  stockSeen: StockSeenSchema.optional(),
});

/** Closes a section: its lines can no longer be edited (use a stock adjustment from then on). */
export const OpeningSectionFinishedPayloadSchema = z.object({
  sectionId: z.string().min(1),
  finishedAt: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// PT1 patients (retail clients), consent, access log and erasure (ADR-024)
// ---------------------------------------------------------------------------------------------

export const PATIENT_SEXES = ['female', 'male', 'other'] as const;
export const PatientSexSchema = z.enum(PATIENT_SEXES);

/** What a person agreed to. Each is its own, separate, opt-in record (DPPA 2019). */
export const PATIENT_CONSENT_KINDS = ['records', 'contact', 'cloud_reading'] as const;
export const PatientConsentKindSchema = z.enum(PATIENT_CONSENT_KINDS);
export type PatientConsentKind = (typeof PATIENT_CONSENT_KINDS)[number];

/** Fields that are DPPA "special personal data" (health). Saving them needs the records consent. */
export const PATIENT_HEALTH_FIELDS = [
  'allergiesText',
  'allergyClasses',
  'chronicConditions',
  'notes',
] as const;
export type PatientHealthField = (typeof PATIENT_HEALTH_FIELDS)[number];

/** Every field is optional on an update; a name is needed to create. Phone is E.164 or null. */
export const PatientFieldsSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  phone: z
    .string()
    .refine(isValidE164Uganda, 'Phone must be a Uganda number in +256 format')
    .nullable()
    .optional(),
  sex: PatientSexSchema.nullable().optional(),
  dateOfBirth: isoDateOrNull().optional(),
  /** True when only an age was known and the date of birth is an estimate. */
  dobApproximate: z.boolean().optional(),
  address: z.string().trim().max(200).nullable().optional(),
  allergiesText: z.string().trim().max(500).nullable().optional(),
  /** Drug-class tags (free tags; the screen suggests the classes already in the catalogue). */
  allergyClasses: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  chronicConditions: z.string().trim().max(500).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  active: z.boolean().optional(),
});

export const PatientUpsertedPayloadSchema = z.object({
  patientId: z.string().min(1),
  createdAt: z.string().min(1).optional(),
  fields: PatientFieldsSchema,
});

/** A consent was given or withdrawn. Who and when are the op's actor and `recordedAt`. */
export const PatientConsentRecordedPayloadSchema = z.object({
  patientId: z.string().min(1),
  kind: PatientConsentKindSchema,
  granted: z.boolean(),
  how: z.enum(['verbal', 'written', 'on_screen']),
  recordedAt: z.string().min(1),
});

/**
 * The "Add a phone or another computer" code was shown (ADR-025 §6, #88): it hands over the means to
 * read every op, so who showed it, when, and what it issued is on the record. No secret material.
 */
export const SyncDeviceCodeShownPayloadSchema = z.object({
  shownAt: z.string().min(1),
  /** The pharmacy's sync key was made just now (the first device code on this pharmacy). */
  keyCreated: z.boolean(),
  /** A pairing token was registered with the cloud (false when the cloud could not be reached). */
  pairingIssued: z.boolean(),
});

/**
 * The owner removed a device in the app (ADR-026), or a device retired itself: the signed notice
 * was taken by the cloud, which blocks that device. The vendor's licence revision follows.
 */
export const SyncDeviceRemovedPayloadSchema = z.object({
  deviceId: z.string().min(1),
  pubKey: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.enum(['lost', 'broken', 'replaced', 'retired']),
  /**
   * Its last change the cloud holds: changes it made after this are refused everywhere. 0 for a
   * retirement (recorded before it sends its last changes, this one included).
   */
  lastSeq: z.number().int().min(0),
  removedAt: z.string().min(1),
  /**
   * A newer device removing an older one (ADR-026): `requested` starts the 24-hour wait (it is
   * removed from `removedAt` unless cancelled), `cancelled` stops it. Absent: removed now.
   */
  stage: z.enum(['requested', 'cancelled']).optional(),
});

/** Health details or purchase history were opened on screen. One op per opening, no values. */
export const PatientAccessedPayloadSchema = z.object({
  patientId: z.string().min(1),
  scope: z.enum(['health', 'history', 'prescriptions', 'export']),
  at: z.string().min(1),
});

/**
 * A receipt printed again from the till (ADR-034): which sale, when, and whether its labels went
 * with it. Who did it is the op's actor. The record itself is the point (audit view); no
 * projection holds it.
 */
export const ReceiptReprintedPayloadSchema = z.object({
  saleId: z.string().min(1),
  receiptNumber: z.string().min(1),
  at: z.string().min(1),
  labels: z.boolean(),
});

/** "Contacted via WhatsApp/SMS by user at time". The message text is never stored. */
export const PatientContactedPayloadSchema = z.object({
  patientId: z.string().min(1),
  channel: z.enum(['whatsapp', 'sms']),
  templateId: z.string().min(1).max(40),
  at: z.string().min(1),
});

/**
 * Erasure on request (DPPA). The patient row is anonymised; every earlier `patient.upserted` op of
 * this patient has its payload replaced by an empty-field placeholder. `scrubbedOps` maps each such
 * op to the sha256 of its canonical placeholder payload. `scrubbedOpLinks` records the original
 * hash and previous link when this device could verify the original contents. Older erases carry
 * only placeholder digests (ADR-024 section 6).
 */
export const PatientErasedPayloadSchema = z.object({
  patientId: z.string().min(1),
  erasedAt: z.string().min(1),
  basis: z.enum(['patient_request', 'consent_withdrawn', 'other']),
  scrubbedOps: z
    .record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/))
    .refine((r) => Object.keys(r).length <= 100_000, 'too many scrubbed ops'),
  scrubbedOpLinks: z
    .record(
      z.string().min(1),
      z.strictObject({
        hash: z.string().regex(/^[0-9a-f]{64}$/),
        prevHash: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .refine((r) => Object.keys(r).length <= 100_000, 'too many scrubbed op links')
    .optional(),
});

// ---------------------------------------------------------------------------------------------
// PT1 part B: prescriptions (ADR-024)
// ---------------------------------------------------------------------------------------------

const rxText = z.string().trim().max(200).nullable().optional();

export const PrescriptionItemSchema = z.object({
  drug: z.string().trim().min(1).max(200),
  strength: rxText,
  form: rxText,
  dose: rxText,
  frequency: rxText,
  duration: rxText,
  /** Total to supply, a whole number as written. */
  quantity: safeInt.nonnegative().max(100_000).nullable().optional(),
  repeats: safeInt.nonnegative().max(24).nullable().optional(),
  /** The catalogue product the pharmacist matched it to, when they did. */
  productId: z.string().min(1).nullable().optional(),
});

/**
 * A prescription the pharmacist confirmed (nothing is saved before that). `source` says whether
 * the online reader filled the form first; a `cloud` one needs the patient's cloud-reading consent
 * (checked in the command layer). The photo itself is not in the op: `imageSha256` names a JPEG in
 * the local image store (a ledger must not carry photos; ADR-024 section 8).
 */
export const PrescriptionRecordedPayloadSchema = z.object({
  prescriptionId: z.string().min(1),
  patientId: z.string().min(1).nullable().optional(),
  recordedAt: z.string().min(1),
  source: z.enum(['cloud', 'manual']),
  imageSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .optional(),
  rxDate: isoDateOrNull().optional(),
  prescriberName: rxText,
  prescriberQualification: rxText,
  prescriberAddress: rxText,
  /** The patient as written on the prescription (kept for the Prescription Book, s.13(4)(b)). */
  patientName: rxText,
  patientAge: safeInt.nonnegative().max(130).nullable().optional(),
  patientAddress: rxText,
  signed: z.boolean(),
  repeatsAllowed: safeInt.nonnegative().max(24),
  repeatIntervalDays: safeInt.positive().max(365).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  items: z.array(PrescriptionItemSchema).min(1).max(30),
  /** What the pharmacist ticked on the s.20 checklist when confirming. */
  checklist: z.object({
    indelible: z.boolean(),
    dated: z.boolean(),
    signed: z.boolean(),
    prescriber: z.boolean(),
    patient: z.boolean(),
    totals: z.boolean(),
    notFullyDispensed: z.boolean(),
    repeatsStated: z.boolean(),
  }),
});

/** One supply against a prescription (the sale that dispensed it). */
export const PrescriptionDispensedPayloadSchema = z.object({
  prescriptionId: z.string().min(1),
  saleId: z.string().min(1).nullable().optional(),
  at: z.string().min(1),
});

/**
 * The catalogue products the person confirmed for prescription lines (the match step on Sell).
 * Nothing is matched silently: each entry is a line the person picked a product for.
 */
export const PrescriptionItemsMatchedPayloadSchema = z.object({
  prescriptionId: z.string().min(1),
  matches: z
    .array(z.object({ lineNo: safeInt.positive().max(30), productId: z.string().min(1) }))
    .min(1)
    .max(30),
});

export const OP_PAYLOAD_SCHEMAS = {
  'backup.completed': BackupCompletedPayloadSchema,
  'ledger.restored': LedgerRestoredPayloadSchema,
  'ledger.started_over': z.object({
    resetId: z.string().min(1),
    ownerName: z.string().min(1).max(60),
    at: z.string().min(1),
    backupChecksum: z.union([
      z.string().regex(/^(sha256:)?[a-f0-9]{64}$/),
      z.literal('none (test)'),
    ]),
  }),
  'licence.installed': LicenceInstalledPayloadSchema,
  'eula.accepted': EulaAcceptedPayloadSchema,
  'generic.upserted': GenericUpsertedPayloadSchema,
  'product.upserted': ProductUpsertedPayloadSchema,
  'product.removed': ProductRemovedPayloadSchema,
  'product.discontinued': ProductDiscontinuedPayloadSchema,
  'product.reactivated': ProductReactivatedPayloadSchema,
  'product_unit.upserted': ProductUnitUpsertedPayloadSchema,
  'product_barcode.upserted': ProductBarcodeUpsertedPayloadSchema,
  'supplier.upserted': SupplierUpsertedPayloadSchema,
  'location.upserted': LocationUpsertedPayloadSchema,
  'batch.received': BatchReceivedPayloadSchema,
  'batch.status_changed': BatchStatusChangedPayloadSchema,
  'stock.moved': StockMovedPayloadSchema,
  'opening_stock.counted': OpeningStockCountedPayloadSchema,
  'opening_stock.voided': OpeningStockVoidedPayloadSchema,
  'opening_section.finished': OpeningSectionFinishedPayloadSchema,
  'sale.completed': SaleCompletedPayloadSchema,
  'sale.refunded': SaleRefundedPayloadSchema,
  'sale.voided': SaleVoidedPayloadSchema,
  'shift.opened': ShiftOpenedPayloadSchema,
  'shift.closed': ShiftClosedPayloadSchema,
  'grn.posted': GrnPostedPayloadSchema,
  'supplier.alias_learned': SupplierAliasLearnedPayloadSchema,
  'supplier.template_saved': SupplierTemplateSavedPayloadSchema,
  'setting.changed': SettingChangedPayloadSchema,
  'customer.upserted': CustomerUpsertedPayloadSchema,
  'patient.upserted': PatientUpsertedPayloadSchema,
  'patient.consent_recorded': PatientConsentRecordedPayloadSchema,
  'patient.accessed': PatientAccessedPayloadSchema,
  'sync.device_code_shown': SyncDeviceCodeShownPayloadSchema,
  'sync.device_removed': SyncDeviceRemovedPayloadSchema,
  'patient.contacted': PatientContactedPayloadSchema,
  'patient.erased': PatientErasedPayloadSchema,
  'prescription.recorded': PrescriptionRecordedPayloadSchema,
  'prescription.dispensed': PrescriptionDispensedPayloadSchema,
  'prescription.items_matched': PrescriptionItemsMatchedPayloadSchema,
  'price_list.upserted': PriceListUpsertedPayloadSchema,
  'price_list_item.set': PriceListItemSetPayloadSchema,
  'wholesale.invoice_issued': WholesaleInvoiceIssuedPayloadSchema,
  'wholesale.payment_received': WholesalePaymentReceivedPayloadSchema,
  'wholesale.return_posted': WholesaleReturnPostedPayloadSchema,
  'wholesale.signed_order_received': WholesaleSignedOrderReceivedPayloadSchema,
  'alert_rule.set': AlertRuleSetPayloadSchema,
  'alert_rule.removed': AlertRuleRemovedPayloadSchema,
  'alert.raised': AlertRaisedPayloadSchema,
  'alert.resolved': AlertResolvedPayloadSchema,
  'alert.read': AlertReadPayloadSchema,
  'alert.dismissed': AlertDismissedPayloadSchema,
  'expiry.acknowledged': ExpiryAcknowledgedPayloadSchema,
  'notification_pref.set': NotificationPrefSetPayloadSchema,
  'outbox.queued': OutboxQueuedPayloadSchema,
  'outbox.status_changed': OutboxStatusChangedPayloadSchema,
  'user.created': UserCreatedPayloadSchema,
  'user.updated': UserUpdatedPayloadSchema,
  'user.credential_set': UserCredentialSetPayloadSchema,
  'role.permissions_set': RolePermissionsSetPayloadSchema,
  'duty.started': DutyStartedPayloadSchema,
  'duty.ended': DutyEndedPayloadSchema,
  /** Guided sale (experimental, docs/design/guided-sale/PLAN.md §6.2). No projection. */
  'guided_sale.recorded': GuidedSaleRecordedPayloadSchema,
  /** Voice sale (experimental, ADR-038). No projection. */
  'voice_sale.recorded': VoiceSaleRecordedPayloadSchema,
  /** A receipt printed again (ADR-034). No projection: the audit view reads the op. */
  'receipt.reprinted': ReceiptReprintedPayloadSchema,
} as const;

export type LedgerOpType = keyof typeof OP_PAYLOAD_SCHEMAS;

export type LedgerOpPayloadMap = {
  [K in LedgerOpType]: z.infer<(typeof OP_PAYLOAD_SCHEMAS)[K]>;
};

export interface Op<T extends LedgerOpType = LedgerOpType> {
  id: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
  seq: number;
  hlc: string;
  actorUserId: string;
  approverUserId?: string | null;
  type: T;
  payload: LedgerOpPayloadMap[T];
  schemaVersion: number;
  prevHash: string;
  hash: string;
}

export function validateOpPayload<T extends LedgerOpType>(
  type: T,
  payload: unknown,
): LedgerOpPayloadMap[T] {
  const schema = OP_PAYLOAD_SCHEMAS[type];
  return schema.parse(payload) as LedgerOpPayloadMap[T];
}

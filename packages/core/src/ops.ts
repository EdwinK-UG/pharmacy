import { z } from 'zod';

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
});

export const SaleRefundedPayloadSchema = z.object({
  refundId: z.string().min(1),
  originalSaleId: z.string().min(1),
  reason: z.string().min(1),
  createdAt: z.string().min(1),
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
});

export const SaleVoidedPayloadSchema = z.object({
  voidId: z.string().min(1),
  originalSaleId: z.string().min(1),
  reason: z.string().min(1),
  voidedAt: z.string().min(1),
  lines: z.array(
    z.object({
      movementId: z.string().min(1),
      originalMovementId: z.string().min(1).optional(),
      batchId: z.string().nullable(),
      productId: z.string().min(1),
      qtyBase: safeInt.positive(),
    }),
  ),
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

export const OP_PAYLOAD_SCHEMAS = {
  'generic.upserted': GenericUpsertedPayloadSchema,
  'product.upserted': ProductUpsertedPayloadSchema,
  'product_unit.upserted': ProductUnitUpsertedPayloadSchema,
  'product_barcode.upserted': ProductBarcodeUpsertedPayloadSchema,
  'supplier.upserted': SupplierUpsertedPayloadSchema,
  'location.upserted': LocationUpsertedPayloadSchema,
  'batch.received': BatchReceivedPayloadSchema,
  'batch.status_changed': BatchStatusChangedPayloadSchema,
  'stock.moved': StockMovedPayloadSchema,
  'sale.completed': SaleCompletedPayloadSchema,
  'sale.refunded': SaleRefundedPayloadSchema,
  'sale.voided': SaleVoidedPayloadSchema,
  'shift.opened': ShiftOpenedPayloadSchema,
  'shift.closed': ShiftClosedPayloadSchema,
  'grn.posted': GrnPostedPayloadSchema,
  'supplier.alias_learned': SupplierAliasLearnedPayloadSchema,
  'supplier.template_saved': SupplierTemplateSavedPayloadSchema,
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

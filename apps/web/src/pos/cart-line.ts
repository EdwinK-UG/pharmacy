import { isNonMedicine } from '@dawa/core';
import type { WarningCode } from '@dawa/print';
import type { CartLine, PosProductRecord, PosUnitOption } from './RetailPos.js';

/**
 * What a line keeps when it is rebuilt. Changing the quantity, the unit or the batch allocation
 * (FEFO may split one line into several) re-creates the line, but the dose shorthand, the stored
 * instructions AND the ticked label warnings belong to the ITEM, not to the allocation. Dropping
 * the warnings silently changes what prints on the pack: a patient-facing fault (M09 review).
 */
export function preservedLineMeta(
  previous:
    | Pick<
        CartLine,
        | 'dosageShorthand'
        | 'labelInstructions'
        | 'suggestedBaseQty'
        | 'labelWarnings'
        | 'voiceProduct'
      >
    | undefined,
): Pick<
  CartLine,
  'dosageShorthand' | 'labelInstructions' | 'suggestedBaseQty' | 'labelWarnings' | 'voiceProduct'
> {
  const warnings: WarningCode[] | undefined = previous?.labelWarnings;
  return {
    ...(previous?.voiceProduct ? { voiceProduct: previous.voiceProduct } : {}),
    dosageShorthand: previous?.dosageShorthand ?? '',
    labelInstructions: previous?.labelInstructions ?? null,
    suggestedBaseQty: previous?.suggestedBaseQty ?? null,
    ...(warnings ? { labelWarnings: [...warnings] } : {}),
  };
}

export interface BuildCartLineInput {
  lineKey: string;
  prod: Pick<
    PosProductRecord,
    'id' | 'brandName' | 'strengthValue' | 'strengthUnit' | 'dosageForm'
  > &
    Partial<Pick<PosProductRecord, 'kind'>>;
  unit: PosUnitOption;
  qty: number;
  batch: {
    batchId: string | null;
    batchNo: string | null;
    expiryDate: string | null;
    costBaseUgx: number;
  };
  unallocatedNegative: boolean;
  /** The line being replaced (quantity, unit or allocation changed), if any. */
  preserved: Parameters<typeof preservedLineMeta>[0];
}

/** A POS cart line from a product, a unit and one batch allocation. */
export function buildCartLine(input: BuildCartLineInput): CartLine {
  const { prod, unit, batch } = input;
  return {
    lineKey: input.lineKey,
    productId: prod.id,
    brandName: prod.brandName,
    strengthLabel: prod.strengthValue ? `${prod.strengthValue} ${prod.strengthUnit}`.trim() : '',
    dosageForm: prod.dosageForm,
    ...(isNonMedicine(prod.kind) ? { nonMedicine: true } : {}),
    unitLevel: unit.level,
    unitName: unit.name,
    unitBaseQty: unit.baseQty,
    unitPriceUgx: unit.sellPriceUgx,
    qty: input.qty,
    discountUgx: 0,
    batchId: batch.batchId,
    batchNo: batch.batchNo,
    expiryDate: batch.expiryDate,
    costBaseUgx: batch.costBaseUgx,
    ...preservedLineMeta(input.preserved),
    unallocatedNegative: input.unallocatedNegative,
  };
}

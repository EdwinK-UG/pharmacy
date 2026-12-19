import { z } from 'zod';

/**
 * The audit record of one voice sale: the `voice_sale.recorded` op (ADR-038).
 *
 * Written once, best effort, right after `sale.completed` and never in the way of it.
 * Holds ONLY structured ids, integer quantities, match rank, and fixed-enum flags:
 * NO audio, NO transcript, NO spoken words, NO patient data, NO prices.
 * Reject extra keys before remote ingestion stores the original ledger bytes.
 */
export const VOICE_SALE_RECORD_MAX_LINES = 40;

export const VOICE_SALE_FLAGS = [
  'quantity_unclear',
  'no_quantity',
  'close_match',
  'sound_alike',
  'context_child',
  'context_pregnant',
  'context_breastfeeding',
  'context_elderly',
  'duration_without_regimen',
  'fraction_not_allowed',
  'unit_unavailable',
  'non_splittable',
  'rx_only',
  'regimen_parsed',
] as const;

export const VoiceSaleFlagSchema = z.enum(VOICE_SALE_FLAGS);
export type VoiceSaleFlag = z.infer<typeof VoiceSaleFlagSchema>;

export const VoiceSaleInputSchema = z.enum(['typed', 'on_device_speech']);
export type VoiceSaleInput = z.infer<typeof VoiceSaleInputSchema>;

const identifier = z
  .string()
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
export const VoiceSaleRecordedLineSchema = z.strictObject({
  productId: identifier,
  /** Base units understood from speech/text before dispenser edits, or null if none was heard. */
  heardQtyBase: z.number().int().min(0).max(1_000_000).nullable(),
  /** Final base units added to the cart after confirmation. */
  finalQtyBase: z.number().int().min(1).max(1_000_000),
  finalUnitLevel: z
    .string()
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
  productChanged: z.boolean(),
  qtyChanged: z.boolean(),
  /** 1 = top match, 2 or 3 = chosen alternative, null = picked manually outside top 3. */
  matchRank: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(),
  flags: z.array(VoiceSaleFlagSchema.refine((flag) => !flag.startsWith('context_'))).max(16),
  /** Approving pharmacist/owner user id when an approval prompt ran, else null. */
  approverUserId: identifier.nullable(),
});

export type VoiceSaleRecordedLine = z.infer<typeof VoiceSaleRecordedLineSchema>;

export const VoiceSaleRecordedPayloadSchema = z.strictObject({
  saleId: identifier,
  at: z.iso.datetime(),
  input: VoiceSaleInputSchema,
  lines: z.array(VoiceSaleRecordedLineSchema).min(1).max(VOICE_SALE_RECORD_MAX_LINES),
});

export type VoiceSaleRecordedPayload = z.infer<typeof VoiceSaleRecordedPayloadSchema>;

/** Pending voice-sale line metadata held in memory until `sale.completed`. No words or transcript. */
export interface VoiceSaleDraftLine {
  productId: string;
  heardQtyBase: number | null;
  finalQtyBase: number;
  finalUnitLevel: string;
  productChanged: boolean;
  qtyChanged: boolean;
  matchRank: 1 | 2 | 3 | null;
  flags: readonly VoiceSaleFlag[];
  approverUserId: string | null;
}

export interface VoiceSaleDraftRecord {
  input: VoiceSaleInput;
  lines: VoiceSaleDraftLine[];
}

/**
 * Builds and validates a `voice_sale.recorded` payload.
 * Drops any unknown fields, deduplicates flags, and caps at 40 lines.
 */
export function buildVoiceSaleRecord(input: {
  saleId: string;
  at: string;
  draft: VoiceSaleDraftRecord;
}): VoiceSaleRecordedPayload {
  const cleanLines = input.draft.lines.slice(0, VOICE_SALE_RECORD_MAX_LINES).map((line) => ({
    productId: line.productId,
    heardQtyBase: line.heardQtyBase === null ? null : Math.max(0, Math.trunc(line.heardQtyBase)),
    finalQtyBase: Math.max(1, Math.trunc(line.finalQtyBase)),
    finalUnitLevel: line.finalUnitLevel,
    productChanged: Boolean(line.productChanged),
    qtyChanged: Boolean(line.qtyChanged),
    matchRank: line.matchRank,
    flags: [...new Set(line.flags)].filter(
      (f): f is VoiceSaleFlag =>
        (VOICE_SALE_FLAGS as readonly string[]).includes(f) && !f.startsWith('context_'),
    ),
    approverUserId: line.approverUserId ?? null,
  }));

  return VoiceSaleRecordedPayloadSchema.parse({
    saleId: input.saleId,
    at: input.at,
    input: input.draft.input,
    lines: cleanLines,
  });
}

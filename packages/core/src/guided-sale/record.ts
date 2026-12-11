import { z } from 'zod';
import { GUIDED_STEP_IDS, type GuidedStepId } from './step-ids.js';

/**
 * The record of one guided sale: the `guided_sale.recorded` op (PLAN §6.2).
 *
 * Written once, right after `sale.completed`, and never in the way of it. It holds how the guide
 * was used, for the owner's coaching report: no patient id, no names, no free text, no prices.
 * Who was guided is the op's own actor.
 */
export const GUIDED_RECORD_MAX_SUGGESTIONS = 50;

export const GuidedStepStateSchema = z.enum(['done', 'auto', 'skipped']);
export type GuidedStepState = z.infer<typeof GuidedStepStateSchema>;

const stepsShape = Object.fromEntries(
  GUIDED_STEP_IDS.map((id) => [id, GuidedStepStateSchema]),
) as Record<GuidedStepId, typeof GuidedStepStateSchema>;

export const GuidedSuggestionOutcomeSchema = z.enum(['added', 'dismissed', 'shown']);
export type GuidedSuggestionOutcome = z.infer<typeof GuidedSuggestionOutcomeSchema>;

export const GuidedSaleRecordedPayloadSchema = z
  .object({
    saleId: z.string().min(1).max(80),
    at: z.string().min(1).max(40),
    mode: z.enum(['full', 'light']),
    ruleId: z.string().min(1).max(64).nullable(),
    ruleSource: z.enum(['sample', 'custom']).nullable(),
    steps: z.object(stepsShape).strict(),
    /** How many danger signs were ticked (which ones is not kept). */
    dangerSigns: z.number().int().min(0).max(20),
    referred: z.boolean(),
    suggestions: z
      .array(
        z
          .object({
            ruleId: z.string().min(1).max(64),
            productId: z.string().min(1).max(80),
            kind: z.enum(['recommend', 'add_on']),
            outcome: GuidedSuggestionOutcomeSchema,
            /** The pharmacist who approved a prescription-only suggestion, when someone else did. */
            approverUserId: z.string().min(1).max(80).nullable(),
          })
          .strict(),
      )
      .max(GUIDED_RECORD_MAX_SUGGESTIONS),
    followUp: z.enum(['none', 'come_back', 'referred']).nullable(),
  })
  .strict();

export type GuidedSaleRecordedPayload = z.infer<typeof GuidedSaleRecordedPayloadSchema>;

/** What the panel collected for the current customer. */
export interface GuidedSaleDraft {
  ruleId: string | null;
  ruleSource: 'sample' | 'custom' | null;
  /** Steps the dispenser ticked by hand. */
  ticked: ReadonlySet<GuidedStepId>;
  dangerSigns: number;
  suggestions: ReadonlyArray<{
    ruleId: string;
    productId: string;
    kind: 'recommend' | 'add_on';
    outcome: GuidedSuggestionOutcome;
    approverUserId: string | null;
  }>;
  followUp: 'none' | 'come_back' | null;
}

export function emptyGuidedSaleDraft(): GuidedSaleDraft {
  return {
    ruleId: null,
    ruleSource: null,
    ticked: new Set(),
    dangerSigns: 0,
    suggestions: [],
    followUp: null,
  };
}

/**
 * Step states for the record. A hand tick is `done`. Otherwise a step the app can see is `auto`:
 * recommend when an item was added from a recommendation (or the customer was referred), add-on
 * when an add-on was added, close because the sale completed, follow-up when the customer was
 * referred or a follow-up was chosen. Everything else is `skipped`.
 */
export function guidedStepStates(
  draft: GuidedSaleDraft,
  saleCompleted: boolean,
): Record<GuidedStepId, GuidedStepState> {
  const referred = draft.dangerSigns > 0;
  const added = (kind: 'recommend' | 'add_on') =>
    draft.suggestions.some((s) => s.kind === kind && s.outcome === 'added');
  const autoOf: Record<GuidedStepId, boolean> = {
    greet: false,
    ask: false,
    recommend: added('recommend') || referred,
    counsel: false,
    close: saleCompleted,
    add_on: added('add_on'),
    follow_up: referred || draft.followUp === 'come_back',
  };
  return Object.fromEntries(
    GUIDED_STEP_IDS.map((id) => [
      id,
      draft.ticked.has(id) ? 'done' : autoOf[id] ? 'auto' : 'skipped',
    ]),
  ) as Record<GuidedStepId, GuidedStepState>;
}

/** Builds the op payload for a completed sale. */
export function buildGuidedSaleRecord(input: {
  draft: GuidedSaleDraft;
  saleId: string;
  at: string;
  mode: 'full' | 'light';
}): GuidedSaleRecordedPayload {
  const { draft } = input;
  const referred = draft.dangerSigns > 0;
  return GuidedSaleRecordedPayloadSchema.parse({
    saleId: input.saleId,
    at: input.at,
    mode: input.mode,
    ruleId: draft.ruleId,
    ruleSource: draft.ruleId ? draft.ruleSource : null,
    steps: guidedStepStates(draft, true),
    dangerSigns: Math.min(20, Math.max(0, Math.trunc(draft.dangerSigns))),
    referred,
    suggestions: draft.suggestions.slice(0, GUIDED_RECORD_MAX_SUGGESTIONS).map((s) => ({
      ruleId: s.ruleId,
      productId: s.productId,
      kind: s.kind,
      outcome: s.outcome,
      approverUserId: s.approverUserId,
    })),
    followUp: referred ? 'referred' : draft.followUp,
  });
}

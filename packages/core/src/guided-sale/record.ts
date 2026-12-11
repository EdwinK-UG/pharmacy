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
/** How many conditions the dispenser can pick for one customer. */
export const GUIDED_MAX_CONDITIONS = 4;

export const GuidedStepStateSchema = z.enum(['done', 'auto', 'skipped']);
export type GuidedStepState = z.infer<typeof GuidedStepStateSchema>;

const stepsShape = Object.fromEntries(
  GUIDED_STEP_IDS.map((id) => [id, GuidedStepStateSchema]),
) as Record<GuidedStepId, typeof GuidedStepStateSchema>;

export const GuidedSuggestionOutcomeSchema = z.enum(['added', 'dismissed', 'shown']);
export type GuidedSuggestionOutcome = z.infer<typeof GuidedSuggestionOutcomeSchema>;

/**
 * The first test build (before conditions could be combined) wrote one `ruleId` and `ruleSource`.
 * Those records still read: they become a one-item `conditions` list. Like the other op schemas,
 * unknown fields are dropped rather than refused, so an older or newer device never breaks a replay.
 */
function upgradeOlderShape(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  if (r['conditions'] !== undefined) return raw;
  const ruleId = r['ruleId'];
  const source = r['ruleSource'];
  const conditions =
    typeof ruleId === 'string' && ruleId.length > 0
      ? [{ ruleId, source: source === 'custom' ? 'custom' : 'sample' }]
      : [];
  return { ...r, conditions };
}

const GuidedSaleRecordedObjectSchema = z
  .object({
    saleId: z.string().min(1).max(80),
    at: z.string().min(1).max(40),
    mode: z.enum(['full', 'light']),
    /** The conditions the dispenser picked, in the order picked. */
    conditions: z
      .array(
        z
          .object({ ruleId: z.string().min(1).max(64), source: z.enum(['sample', 'custom']) }),
      )
      .max(GUIDED_MAX_CONDITIONS),
    steps: z.object(stepsShape),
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
          }),
      )
      .max(GUIDED_RECORD_MAX_SUGGESTIONS),
    followUp: z.enum(['none', 'come_back', 'referred']).nullable(),
  });

export const GuidedSaleRecordedPayloadSchema = z.preprocess(
  upgradeOlderShape,
  GuidedSaleRecordedObjectSchema,
);

export type GuidedSaleRecordedPayload = z.infer<typeof GuidedSaleRecordedObjectSchema>;

/** What the panel collected for the current customer. */
export interface GuidedSaleDraft {
  conditions: ReadonlyArray<{ ruleId: string; source: 'sample' | 'custom' }>;
  /** The step the full guide is showing (an index into the steps). Not recorded. */
  currentStep: number;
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
    conditions: [],
    currentStep: 0,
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
    conditions: draft.conditions
      .slice(0, GUIDED_MAX_CONDITIONS)
      .map((c) => ({ ruleId: c.ruleId, source: c.source })),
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

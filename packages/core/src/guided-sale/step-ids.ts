/**
 * The seven guided-sale step ids, on their own so the ledger op schema (loaded with the till) does
 * not pull in the step texts, which only the guided-sale screens need.
 */
export const GUIDED_STEP_IDS = [
  'greet',
  'ask',
  'recommend',
  'counsel',
  'close',
  'add_on',
  'follow_up',
] as const;

export type GuidedStepId = (typeof GUIDED_STEP_IDS)[number];

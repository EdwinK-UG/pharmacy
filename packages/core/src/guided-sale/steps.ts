/**
 * The guided-sale checklist (docs/design/guided-sale/PLAN.md §1, row 1).
 *
 * The steps follow the S&S Mall conversation: greet, find out what is wrong (history), recommend,
 * upsell, follow up or refer, close. "Counsel" is the explanation to the patient that the
 * conversation asks for separately (PLAN §1, row 11). Close comes last because finishing the sale
 * ends the guide for that customer: the add-on and follow-up have to come before payment.
 * Nothing here is ever required to sell.
 */
import type { GuidedStepId } from './step-ids.js';

export interface GuidedStepInfo {
  id: GuidedStepId;
  label: string;
  /** One line for the dispenser: what the step is. */
  hint: string;
  /** Ticks itself when the app can tell (an item added from a suggestion, the sale finished). */
  auto: boolean;
}

export const GUIDED_STEPS: readonly GuidedStepInfo[] = [
  {
    id: 'greet',
    label: 'Greet',
    hint: 'Greet the customer and ask how you can help.',
    auto: false,
  },
  {
    id: 'ask',
    label: 'Ask',
    hint: 'Ask what the problem is, who it is for, how long, and what was taken already. Then pick the condition.',
    auto: false,
  },
  {
    id: 'recommend',
    label: 'Recommend',
    hint: 'Offer an option from the guideline, or refer if there is a danger sign.',
    auto: true,
  },
  {
    id: 'add_on',
    label: 'Add-on',
    hint: 'Offer anything else that helps with this condition.',
    auto: true,
  },
  {
    id: 'counsel',
    label: 'Counsel',
    hint: 'Explain how to take it and what to expect. Use the patient summary.',
    auto: false,
  },
  {
    id: 'follow_up',
    label: 'Follow up',
    hint: 'Say when to come back, or refer to a health facility.',
    auto: false,
  },
  {
    id: 'close',
    label: 'Close',
    hint: 'Agree the plan, then take payment.',
    auto: true,
  },
];

export const GUIDED_STEP_LABELS: Readonly<Record<GuidedStepId, string>> =
  /*#__PURE__*/ Object.fromEntries(GUIDED_STEPS.map((s) => [s.id, s.label])) as Record<
    GuidedStepId,
    string
  >;

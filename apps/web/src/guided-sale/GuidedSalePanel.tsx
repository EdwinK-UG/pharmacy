/**
 * Guided sale at the counter (experimental; docs/design/guided-sale/PLAN.md §4).
 *
 * Loaded on demand by the till only when the owner has switched the feature on and this person's
 * mode is full or light. It reads the catalogue the till already holds; the one extra read is the
 * list of products with an NDA number, done once per catalogue version.
 *
 * The full guide shows one step at a time. At the Ask step the dispenser types the condition or the
 * complaints and picks one or more conditions; the later steps follow what was picked. The light
 * guide shows only the condition search, the danger signs, the suggestions and the summary.
 *
 * What it never does: diagnose, give doses, show margins, record the patient, or add an item
 * without the dispenser pressing Add. A prescription-only suggestion needs a pharmacist's approval
 * before it goes into the cart. Any danger sign hides the suggestions and shows a referral.
 */
import {
  activeRules,
  buildCounsellingSummary,
  combineConditions,
  counsellingSummaryText,
  findConditions,
  GUIDED_MAX_CONDITIONS,
  GUIDED_STEPS,
  guidedStepStates,
  indexGuideProducts,
  parseRuleLibrary,
  suggestionsForConditions,
  TEST_ONLY_LABEL,
  type CombinedConditions,
  type GuidedSaleDraft,
  type GuideSuggestion,
  type LibraryRule,
  type SuggestionKind,
} from '@dawa/core/guided-sale';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { getAppLedger } from '../db/client.js';
import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';
import { Banner, Button, GlassPanel, Input, Modal, Pill } from '../ui/components.js';
import {
  getGuidedDraft,
  resetGuidedDraft,
  subscribeGuidedDraft,
  updateGuidedDraft,
} from './draft-store.js';

export interface GuidedSalePanelProps {
  mode: 'full' | 'light';
  userId: string;
  cart: readonly CartLine[];
  productsById: ReadonlyMap<string, PosProductRecord>;
  catalogVersion: number;
  ruleLibraryJson: string;
  onAddProduct: (productId: string) => void;
  requestApproval: (req: ApprovalRequest) => Promise<ApprovalOutcome | null>;
}

/** How many matches the condition search lists at once. */
const MAX_MATCHES_SHOWN = 6;
const LAST_STEP = GUIDED_STEPS.length - 1;
const ASK_STEP = Math.max(
  0,
  GUIDED_STEPS.findIndex((s) => s.id === 'ask'),
);

/** Products with an NDA number, read once per catalogue version (the catalogue omits the column). */
const ndaCache: { version: number; ids: Promise<ReadonlySet<string>> } = {
  version: -1,
  ids: Promise.resolve(new Set()),
};

function ndaRegisteredIds(catalogVersion: number): Promise<ReadonlySet<string>> {
  if (ndaCache.version !== catalogVersion) {
    ndaCache.version = catalogVersion;
    ndaCache.ids = getAppLedger()
      .then(({ db }) =>
        db
          .selectFrom('products')
          .select('id')
          .where('nda_reg_no', 'is not', null)
          .where('nda_reg_no', '!=', '')
          .execute(),
      )
      .then((rows) => new Set(rows.map((r) => r.id)) as ReadonlySet<string>)
      .catch(() => {
        ndaCache.version = -1;
        return new Set<string>();
      });
  }
  return ndaCache.ids;
}

function sourceLine(r: LibraryRule): string {
  const s = r.rule.source;
  return s ? `${s.guideline} ${s.edition}, section ${s.section}` : 'No source given';
}

function setOutcome(
  d: GuidedSaleDraft,
  s: GuideSuggestion,
  outcome: 'added' | 'dismissed' | 'shown',
  approverUserId: string | null = null,
): GuidedSaleDraft {
  const rest = d.suggestions.filter((x) => !(x.ruleId === s.ruleId && x.productId === s.productId));
  const prev = d.suggestions.find((x) => x.ruleId === s.ruleId && x.productId === s.productId);
  // "shown" never overwrites an answer the dispenser already gave.
  if (outcome === 'shown' && prev) return d;
  if (rest.length >= 50) return d;
  return {
    ...d,
    suggestions: [
      ...rest,
      { ruleId: s.ruleId, productId: s.productId, kind: s.kind, outcome, approverUserId },
    ],
  };
}

export default function GuidedSalePanel(props: GuidedSalePanelProps) {
  const {
    mode,
    userId,
    cart,
    productsById,
    catalogVersion,
    ruleLibraryJson,
    onAddProduct,
    requestApproval,
  } = props;
  const draft = useSyncExternalStore(subscribeGuidedDraft, getGuidedDraft, getGuidedDraft);
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState('');
  const [dangerTicks, setDangerTicks] = useState<ReadonlySet<number>>(new Set());
  const [ndaIds, setNdaIds] = useState<ReadonlySet<string> | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // A new person at the till starts a new customer.
  useEffect(() => {
    resetGuidedDraft();
    setDangerTicks(new Set());
    setQuery('');
  }, [userId]);

  // The cart was cleared without a sale (the till takes the draft itself on a sale).
  const cartEmpty = cart.length === 0;
  const [hadItems, setHadItems] = useState(!cartEmpty);
  useEffect(() => {
    if (!cartEmpty) {
      setHadItems(true);
    } else if (hadItems) {
      setHadItems(false);
      setDangerTicks(new Set());
      setQuery('');
      const d = getGuidedDraft();
      if (d.conditions.length > 0 || d.ticked.size > 0 || d.currentStep > 0) resetGuidedDraft();
    }
  }, [cartEmpty, hadItems]);

  const rules = useMemo(() => activeRules(parseRuleLibrary(ruleLibraryJson)), [ruleLibraryJson]);
  const chosen = useMemo(
    () =>
      draft.conditions
        .map((c) => rules.find((r) => r.rule.id === c.ruleId))
        .filter((r): r is LibraryRule => r !== undefined),
    [draft.conditions, rules],
  );
  const combined: CombinedConditions | null = useMemo(
    () => combineConditions(chosen.map((r) => r.rule)),
    [chosen],
  );
  const matches = useMemo(() => findConditions(query, rules), [query, rules]);

  const anyChosen = chosen.length > 0;
  useEffect(() => {
    if (!anyChosen) return;
    let live = true;
    void ndaRegisteredIds(catalogVersion).then((ids) => {
      if (live) setNdaIds(ids);
    });
    return () => {
      live = false;
    };
  }, [anyChosen, catalogVersion]);

  const referred = draft.dangerSigns > 0;
  const suggestions = useMemo(() => {
    if (chosen.length === 0 || !ndaIds || referred) return [];
    return suggestionsForConditions(
      chosen.map((r) => r.rule),
      indexGuideProducts(productsById.values()),
      { ndaRegistered: ndaIds },
    );
  }, [chosen, ndaIds, referred, productsById]);

  // Note what was shown, so the owner can see suggestions that were neither added nor put aside.
  useEffect(() => {
    if (suggestions.length === 0) return;
    updateGuidedDraft((d) => suggestions.reduce((acc, s) => setOutcome(acc, s, 'shown'), d));
  }, [suggestions]);

  const states = guidedStepStates(draft, false);
  const current = Math.min(Math.max(0, draft.currentStep), LAST_STEP);
  const step = GUIDED_STEPS[current];

  const toggleCondition = (r: LibraryRule) => {
    setDangerTicks(new Set());
    setQuery('');
    updateGuidedDraft((d) => {
      const has = d.conditions.some((c) => c.ruleId === r.rule.id);
      if (!has && d.conditions.length >= GUIDED_MAX_CONDITIONS) return d;
      const source: 'sample' | 'custom' = r.sample ? 'sample' : 'custom';
      const conditions = has
        ? d.conditions.filter((c) => c.ruleId !== r.rule.id)
        : [...d.conditions, { ruleId: r.rule.id, source }];
      return {
        ...d,
        conditions,
        dangerSigns: 0,
        suggestions: d.suggestions.filter((x) => x.outcome !== 'shown'),
      };
    });
  };

  const goTo = (i: number) =>
    updateGuidedDraft((d) => ({ ...d, currentStep: Math.min(Math.max(0, i), LAST_STEP) }));

  /** The dispenser did this step: tick it and show the next one. */
  const doneAndNext = () =>
    updateGuidedDraft((d) => {
      const at = Math.min(Math.max(0, d.currentStep), LAST_STEP);
      const id = GUIDED_STEPS[at]?.id;
      const ticked = new Set(d.ticked);
      if (id) ticked.add(id);
      return { ...d, ticked, currentStep: Math.min(at + 1, LAST_STEP) };
    });

  const toggleDanger = (i: number) => {
    const next = new Set(dangerTicks);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    setDangerTicks(next);
    updateGuidedDraft((d) => ({ ...d, dangerSigns: next.size }));
  };

  const add = useCallback(
    async (s: GuideSuggestion) => {
      let approver: string | null = null;
      if (s.rxOnly) {
        const ok = await requestApproval({
          permission: 'duty.sign_in',
          roles: ['owner', 'pharmacist'],
          title: 'Prescription-only medicine',
          detail: `${s.label} is prescription-only. A pharmacist checks the prescription and approves before it goes in the cart.`,
          confirmLabel: 'Approve',
        });
        if (!ok) return;
        approver = ok.approverUserId;
      }
      updateGuidedDraft((d) => setOutcome(d, s, 'added', approver));
      onAddProduct(s.productId);
    },
    [onAddProduct, requestApproval],
  );

  const summary = useMemo(
    () =>
      combined
        ? buildCounsellingSummary({
            conditions: combined,
            items: cart.map((l) => ({
              name: [l.brandName, l.strengthLabel].filter(Boolean).join(' '),
              labelInstructions: l.labelInstructions,
            })),
            referred,
          })
        : null,
    [combined, cart, referred],
  );

  const inCart = new Set(cart.map((l) => l.productId));

  /* Pieces ----------------------------------------------------------------------------------- */

  const conditionPicker = (
    <div className="space-y-2" data-testid="guided-conditions">
      <label className="block space-y-1">
        <span className="font-medium">What is it for?</span>
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Condition or complaints, e.g. fever, headache"
          aria-label="Condition or complaints"
          data-testid="guided-condition-search"
        />
      </label>
      {chosen.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" data-testid="guided-conditions-chosen">
          {chosen.map((r) => (
            <Pill
              key={r.rule.id}
              as="button"
              tone="ok"
              onClick={() => toggleCondition(r)}
              aria-label={`Remove ${r.rule.name}`}
              data-testid={`guided-condition-chosen-${r.rule.id}`}
            >
              {r.rule.name} ×
            </Pill>
          ))}
        </div>
      )}
      {rules.length === 0 ? (
        <p className="text-fg-3">No conditions are switched on.</p>
      ) : matches.length === 0 ? (
        <p className="text-fg-3">No condition matches. Try other words, or sell as usual.</p>
      ) : (
        <ul className="space-y-1" data-testid="guided-condition-matches">
          {matches.slice(0, MAX_MATCHES_SHOWN).map((m) => {
            const picked = draft.conditions.some((c) => c.ruleId === m.entry.rule.id);
            const full = !picked && draft.conditions.length >= GUIDED_MAX_CONDITIONS;
            return (
              <li key={m.entry.rule.id}>
                <button
                  type="button"
                  className="flex w-full items-start gap-2 rounded-lg border border-slate-300/40 px-2 py-1.5 text-left disabled:opacity-50"
                  onClick={() => toggleCondition(m.entry)}
                  disabled={full}
                  aria-pressed={picked}
                  data-testid={`guided-rule-${m.entry.rule.id}`}
                >
                  <span aria-hidden="true">{picked ? '☑' : '☐'}</span>
                  <span className="min-w-0 flex-1">
                    {m.entry.rule.name}
                    {m.matchedComplaints.length > 0 && (
                      <span className="block text-xs text-fg-3">
                        Matches: {m.matchedComplaints.join(', ')}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
          {matches.length > MAX_MATCHES_SHOWN && (
            <li className="text-xs text-fg-3">Type more to narrow the list.</li>
          )}
        </ul>
      )}
      {chosen.length > 0 && (
        <ul className="space-y-0.5 text-xs text-fg-3" data-testid="guided-rule-source">
          {chosen.map((r) => (
            <li key={r.rule.id}>
              {r.sample && !r.review && (
                <Pill tone="low" className="mr-1">
                  {TEST_ONLY_LABEL}
                </Pill>
              )}
              {r.rule.name}: {sourceLine(r)}
              {r.review ? ` · Reviewed ${r.review.at.slice(0, 10)}` : ' · Not reviewed'}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const dangerSigns = combined && combined.dangerSigns.length > 0 && (
    <fieldset data-testid="guided-danger-signs">
      <legend className="font-medium">Danger signs: refer if any</legend>
      {combined.dangerSigns.map((sign, i) => (
        <label key={sign} className="flex items-start gap-2">
          <input type="checkbox" checked={dangerTicks.has(i)} onChange={() => toggleDanger(i)} />
          <span>{sign}</span>
        </label>
      ))}
    </fieldset>
  );

  const referral = referred && (
    <Banner tone="expired" role="alert" data-testid="guided-referral">
      Refer to a health facility now. No medicine suggestions are shown when a danger sign is
      present.
    </Banner>
  );

  const needCondition = (
    <div
      className="flex flex-wrap items-center gap-2 text-fg-3"
      data-testid="guided-need-condition"
    >
      <span>Pick the condition at the Ask step first.</span>
      <Button size="sm" variant="ghost" onClick={() => goTo(ASK_STEP)}>
        Go to Ask
      </Button>
    </div>
  );

  const suggestionList = (kinds: readonly SuggestionKind[], empty: string) => {
    if (!combined) return mode === 'full' ? needCondition : null;
    if (referred) return referral;
    const list = suggestions.filter((s) => kinds.includes(s.kind));
    return (
      <div data-testid="guided-suggestions">
        <p className="font-medium">In stock and registered</p>
        {ndaIds === null ? (
          <p className="text-fg-3">Checking stock&hellip;</p>
        ) : list.length === 0 ? (
          <p className="text-fg-3">{empty}</p>
        ) : (
          <ul className="space-y-1">
            {list.map((s) => {
              const answer = draft.suggestions.find(
                (x) => x.ruleId === s.ruleId && x.productId === s.productId,
              )?.outcome;
              const added = answer === 'added' || inCart.has(s.productId);
              return (
                <li
                  key={`${s.kind}:${s.productId}`}
                  className="flex flex-wrap items-center gap-2"
                  data-testid={`guided-suggestion-${s.productId}`}
                >
                  <span className="min-w-0 flex-1">
                    {s.kind === 'add_on' && mode === 'light' ? 'Add-on: ' : ''}
                    {s.label}
                    <span className="text-fg-3">
                      {' '}
                      · {s.generic} · {s.sellableBase} in stock
                    </span>
                    {s.note && <span className="block text-xs text-fg-3">{s.note}</span>}
                  </span>
                  {s.rxOnly && <Pill tone="alerts">Rx only: pharmacist approves</Pill>}
                  {added ? (
                    <Pill tone="ok">Added</Pill>
                  ) : (
                    <>
                      <Button size="sm" variant="primary" onClick={() => void add(s)}>
                        Add
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => updateGuidedDraft((d) => setOutcome(d, s, 'dismissed'))}
                        disabled={answer === 'dismissed'}
                      >
                        {answer === 'dismissed' ? 'Put aside' : 'Not now'}
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  };

  const summaryButton = combined ? (
    <Button
      size="sm"
      variant="tonal"
      area="sales"
      onClick={() => {
        setCopied(false);
        setSummaryOpen(true);
      }}
      data-testid="guided-summary-open"
    >
      Advice summary
    </Button>
  ) : null;

  const followUpBox = (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={draft.followUp === 'come_back'}
        onChange={(e) =>
          updateGuidedDraft((d) => ({ ...d, followUp: e.target.checked ? 'come_back' : null }))
        }
        data-testid="guided-follow-up"
      />
      Asked them to come back if not better
    </label>
  );

  const stepBody = () => {
    switch (step?.id) {
      case 'ask':
        return (
          <>
            {conditionPicker}
            {combined && combined.askPrompts.length > 0 && (
              <div data-testid="guided-ask-prompts">
                <p className="font-medium">Ask</p>
                <ul className="list-disc pl-5 text-fg-2">
                  {combined.askPrompts.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ul>
              </div>
            )}
            {dangerSigns}
            {referral}
          </>
        );
      case 'recommend':
        return suggestionList(
          ['recommend'],
          'Nothing in stock matches. Sell what the customer needs as usual.',
        );
      case 'counsel':
        return combined ? (
          <>
            {combined.counsel.length > 0 && (
              <ul className="list-disc pl-5 text-fg-2" data-testid="guided-counsel">
                {combined.counsel.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
            {summaryButton}
          </>
        ) : (
          needCondition
        );
      case 'close':
        return summaryButton;
      case 'add_on':
        return suggestionList(['add_on'], 'No add-on in stock for this condition.');
      case 'follow_up':
        return (
          <>
            {referred
              ? referral
              : combined?.followUps.map((f) => (
                  <p key={f} className="text-fg-2">
                    {f}
                  </p>
                ))}
            {followUpBox}
          </>
        );
      default:
        return null;
    }
  };

  /* Layout ----------------------------------------------------------------------------------- */

  const headerDetail =
    mode === 'full'
      ? `Step ${String(current + 1)} of ${String(GUIDED_STEPS.length)}`
      : 'Light guide';

  return (
    <GlassPanel
      className="space-y-3 p-3 text-sm"
      area="sales"
      data-testid="guided-sale-panel"
      aria-label="Guided sale"
    >
      <button
        type="button"
        className="flex w-full flex-wrap items-center gap-2 text-left font-semibold"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="guided-sale-toggle"
      >
        Guided sale
        <Pill tone="neutral">Experimental</Pill>
        <span className="font-normal text-fg-3">
          {headerDetail}
          {combined ? ` · ${combined.name}` : ''}
        </span>
      </button>

      {open && mode === 'full' && step && (
        <div className="space-y-3" data-testid="guided-sale-steps">
          <ol className="flex gap-1" aria-label="Steps">
            {GUIDED_STEPS.map((s, i) => {
              const done = states[s.id] !== 'skipped';
              return (
                <li key={s.id} className="flex-1">
                  <button
                    type="button"
                    className={`block h-2 w-full rounded-full ${
                      i === current ? 'bg-teal-600' : done ? 'bg-teal-300' : 'bg-slate-400/40'
                    }`}
                    onClick={() => goTo(i)}
                    aria-label={`${String(i + 1)}. ${s.label}${done ? ', done' : ''}`}
                    aria-current={i === current ? 'step' : undefined}
                    data-testid={`guided-step-${s.id}`}
                  />
                </li>
              );
            })}
          </ol>

          <div data-testid={`guided-current-step-${step.id}`}>
            <p className="text-base font-semibold">
              {current + 1}. {step.label}
              {states[step.id] !== 'skipped' && (
                <Pill tone="ok" className="ml-2">
                  Done
                </Pill>
              )}
            </p>
            <p className="text-fg-2">{step.hint}</p>
          </div>

          <div className="space-y-2">{stepBody()}</div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => goTo(current - 1)}
              disabled={current === 0}
              data-testid="guided-step-back"
            >
              Back
            </Button>
            {current < LAST_STEP && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => goTo(current + 1)}
                data-testid="guided-step-skip"
              >
                Skip
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              className="ml-auto"
              onClick={doneAndNext}
              disabled={current === LAST_STEP && draft.ticked.has(step.id)}
              data-testid="guided-step-done"
            >
              {current < LAST_STEP ? 'Done, next' : 'Done'}
            </Button>
          </div>
        </div>
      )}

      {open && mode === 'light' && (
        <div className="space-y-2" data-testid="guided-sale-light">
          {conditionPicker}
          {dangerSigns}
          {suggestionList(
            ['recommend', 'add_on'],
            'Nothing in stock matches. Sell what the customer needs as usual.',
          )}
          {combined && (
            <div className="flex flex-wrap items-center gap-3">
              {followUpBox}
              {summaryButton}
            </div>
          )}
        </div>
      )}

      {summaryOpen && summary && (
        <Modal label="Advice summary for the customer" size="md">
          <div className="space-y-3 p-4 text-sm" data-testid="guided-summary">
            <h2 className="text-base font-semibold">{summary.heading}</h2>
            {summary.items.length > 0 && (
              <ul className="space-y-1">
                {summary.items.map((it, i) => (
                  <li key={`${it.name}-${String(i)}`}>
                    <span className="font-medium">{it.name}:</span> {it.directions}
                  </li>
                ))}
              </ul>
            )}
            {summary.advice.length > 0 && (
              <ul className="list-disc pl-5">
                {summary.advice.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            )}
            {summary.followUp && <p>{summary.followUp}</p>}
            {summary.referral && <p className="font-medium">{summary.referral}</p>}
            <p className="text-xs text-fg-3">
              Directions come from each item&apos;s label. The advice comes from the condition rules
              {chosen.some((r) => r.sample) ? ', and sample rules are for testing only' : ''}.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(counsellingSummaryText(summary))
                    .then(() => setCopied(true))
                    .catch(() => setCopied(false));
                }}
              >
                {copied ? 'Copied' : 'Copy text'}
              </Button>
              <Button size="sm" variant="primary" onClick={() => setSummaryOpen(false)}>
                Close
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </GlassPanel>
  );
}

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
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { getAppLedger } from '../db/client.js';
import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';
import { Banner, Button, GlassPanel, Input, Modal, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import {
  claimGuidedDraft,
  clearGuidedDangerSigns,
  getGuidedDraft,
  getGuidedFolded,
  getGuidedState,
  guidedDraftStarted,
  resetGuidedDraft,
  setGuidedFolded,
  subscribeGuidedDraft,
  toggleGuidedDangerSign,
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
  const counter = useSyncExternalStore(subscribeGuidedDraft, getGuidedState, getGuidedState);
  const { draft, dangerTicks, generation } = counter;
  const [open, setOpenState] = useState(() => !getGuidedFolded());
  const setOpen = (fn: (v: boolean) => boolean) =>
    setOpenState((v) => {
      const next = fn(v);
      setGuidedFolded(!next);
      return next;
    });
  const [query, setQuery] = useState('');
  const [ndaIds, setNdaIds] = useState<ReadonlySet<string> | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // A new person at the till starts a new customer; the same person coming back keeps theirs.
  useEffect(() => {
    claimGuidedDraft(userId);
  }, [userId]);

  // Another customer's notes came to the counter (new customer, park, resume, sale).
  useEffect(() => {
    setQuery('');
    setSummaryOpen(false);
  }, [generation]);

  // The cart was cleared without a sale (the till takes the draft itself on a sale).
  const cartEmpty = cart.length === 0;
  const [hadItems, setHadItems] = useState(!cartEmpty);
  useEffect(() => {
    if (!cartEmpty) {
      setHadItems(true);
    } else if (hadItems) {
      setHadItems(false);
      if (guidedDraftStarted(getGuidedDraft())) resetGuidedDraft();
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
  // Built once per catalogue change, not on every condition picked (about 30 ms on a big shop).
  const productIndex = useMemo(
    () => (anyChosen ? indexGuideProducts(productsById.values()) : null),
    [anyChosen, productsById],
  );
  const suggestions = useMemo(() => {
    if (chosen.length === 0 || !ndaIds || referred || !productIndex) return [];
    return suggestionsForConditions(
      chosen.map((r) => r.rule),
      productIndex,
      { ndaRegistered: ndaIds },
    );
  }, [chosen, ndaIds, referred, productIndex]);

  // Note what was shown, so the owner can see suggestions that were neither added nor put aside.
  useEffect(() => {
    if (suggestions.length === 0) return;
    updateGuidedDraft((d) => suggestions.reduce((acc, s) => setOutcome(acc, s, 'shown'), d));
  }, [suggestions]);

  const states = guidedStepStates(draft, false);
  const current = Math.min(Math.max(0, draft.currentStep), LAST_STEP);
  const step = GUIDED_STEPS[current];

  const toggleCondition = (r: LibraryRule) => {
    setQuery('');
    clearGuidedDangerSigns();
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

  const toggleDanger = (i: number) => toggleGuidedDangerSign(i);

  const pendingAdds = useRef(
    new Map<string, { suggestion: GuideSuggestion; approver: string | null }>(),
  );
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
      // Noted as added only once the item is really in the cart (the till can refuse it: out of
      // stock, a batch problem, a cart change in progress).
      pendingAdds.current.set(s.productId, { suggestion: s, approver });
      onAddProduct(s.productId);
    },
    [onAddProduct, requestApproval],
  );

  // Runs before the cart check below: another customer's pending adds never count for this one.
  useEffect(() => {
    pendingAdds.current.clear();
  }, [generation]);
  useEffect(() => {
    const pending = pendingAdds.current;
    if (pending.size === 0) return;
    const landed = [...pending.values()].filter((p) =>
      cart.some((l) => l.productId === p.suggestion.productId),
    );
    if (landed.length === 0) return;
    for (const p of landed) pending.delete(p.suggestion.productId);
    updateGuidedDraft((d) =>
      landed.reduce((acc, p) => setOutcome(acc, p.suggestion, 'added', p.approver), d),
    );
  }, [cart]);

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
  // Kept quiet on purpose (Ed's review, 11 Dec): one thing to read per step, no headings, no
  // borders, muted secondary text, and the search results only while there is something to pick.

  const showMatches = query.trim() !== '' || chosen.length === 0;
  const sourceSummary = chosen.length > 0 ? chosen.map(sourceLine).join('; ') : '';
  const anyUnreviewedSample = chosen.some((r) => r.sample && !r.review);

  const conditionPicker = (
    <div className="space-y-2" data-testid="guided-conditions">
      <Input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={
          chosen.length > 0 ? 'Add another condition' : 'Condition or complaints, e.g. fever'
        }
        aria-label="Condition or complaints"
        data-testid="guided-condition-search"
      />
      {chosen.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-testid="guided-conditions-chosen">
          {chosen.map((r) => (
            <Pill
              key={r.rule.id}
              as="button"
              tone="ok"
              onClick={() => toggleCondition(r)}
              aria-label={`Remove ${r.rule.name}`}
              data-testid={`guided-condition-chosen-${r.rule.id}`}
            >
              {r.rule.name}
              <Icon name="x" size={12} className="ml-1 inline" />
            </Pill>
          ))}
        </div>
      )}
      {showMatches &&
        (rules.length === 0 ? (
          <p className="text-fg-3">No conditions are switched on.</p>
        ) : matches.length === 0 ? (
          <p className="text-fg-3">No match. Try other words, or sell as usual.</p>
        ) : (
          <ul className="-mx-1" data-testid="guided-condition-matches">
            {matches.slice(0, MAX_MATCHES_SHOWN).map((m) => {
              const picked = draft.conditions.some((c) => c.ruleId === m.entry.rule.id);
              const full = !picked && draft.conditions.length >= GUIDED_MAX_CONDITIONS;
              return (
                <li key={m.entry.rule.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-ds-sm px-1 py-1.5 text-left hover:bg-[var(--hover)] disabled:opacity-50"
                    onClick={() => toggleCondition(m.entry)}
                    disabled={full}
                    aria-pressed={picked}
                    data-testid={`guided-rule-${m.entry.rule.id}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{m.entry.rule.name}</span>
                    {m.matchedComplaints.length > 0 && (
                      <span className="truncate text-xs text-fg-3">
                        {m.matchedComplaints.join(', ')}
                      </span>
                    )}
                    {picked && <Icon name="check" size={16} className="text-fg-2" />}
                  </button>
                </li>
              );
            })}
          </ul>
        ))}
    </div>
  );

  const sourceNote = chosen.length > 0 && (
    <p className="text-xs text-fg-3" data-testid="guided-rule-source">
      {anyUnreviewedSample && <span className="font-medium">{TEST_ONLY_LABEL} · </span>}
      {sourceSummary}
    </p>
  );

  const dangerSigns = combined && combined.dangerSigns.length > 0 && (
    <fieldset className="space-y-1" data-testid="guided-danger-signs">
      <legend className="mb-1 text-fg-2">Danger signs: refer if any</legend>
      {combined.dangerSigns.map((sign, i) => (
        <label key={sign} className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={dangerTicks.has(i)}
            onChange={() => toggleDanger(i)}
          />
          <span>{sign}</span>
        </label>
      ))}
    </fieldset>
  );

  const referral = referred && (
    <Banner tone="expired" role="alert" data-testid="guided-referral">
      Refer to a health facility now. No medicines are suggested when a danger sign is present.
    </Banner>
  );

  const needCondition = (
    <p className="text-fg-3" data-testid="guided-need-condition">
      Pick the condition first.{' '}
      <button type="button" className="underline" onClick={() => goTo(ASK_STEP)}>
        Go to Ask
      </button>
    </p>
  );

  const suggestionList = (kinds: readonly SuggestionKind[], empty: string) => {
    if (!combined) return mode === 'full' ? needCondition : null;
    if (referred) return referral;
    const list = suggestions.filter((s) => kinds.includes(s.kind));
    return (
      <div data-testid="guided-suggestions">
        {ndaIds === null ? (
          <p className="text-fg-3">Checking stock&hellip;</p>
        ) : list.length === 0 ? (
          <p className="text-fg-3">{empty}</p>
        ) : (
          <ul className="divide-y divide-[var(--hairline)]">
            {list.map((s, i) => {
              // A rule's note is about the generic: show it on the first product of that generic.
              const firstOfGeneric =
                list.findIndex(
                  (x) => x.ruleId === s.ruleId && x.generic === s.generic && x.note === s.note,
                ) === i;
              const answer = draft.suggestions.find(
                (x) => x.ruleId === s.ruleId && x.productId === s.productId,
              )?.outcome;
              const added = answer === 'added' || inCart.has(s.productId);
              const putAside = answer === 'dismissed';
              return (
                <li
                  key={`${s.kind}:${s.productId}`}
                  className={`flex items-center gap-2 py-1.5 ${putAside ? 'opacity-50' : ''}`}
                  data-testid={`guided-suggestion-${s.productId}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {s.label}
                    </span>
                    <span className="block truncate text-xs text-fg-3">
                      {s.generic} · {s.sellableBase} in stock
                    </span>
                    {s.rxOnly && (
                      <span className="block text-xs font-medium text-st-low-ink">
                        Rx only: a pharmacist approves
                      </span>
                    )}
                    {s.note && firstOfGeneric && (
                      <span className="block text-xs text-fg-2">{s.note}</span>
                    )}
                  </span>
                  {added ? (
                    <span className="flex items-center gap-1 text-xs text-st-ok-ink">
                      <Icon name="check" size={16} />
                      Added
                    </span>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => updateGuidedDraft((d) => setOutcome(d, s, 'dismissed'))}
                        disabled={putAside}
                        aria-label={`Not now: ${s.label}`}
                        title="Not now"
                      >
                        <Icon name="x" size={14} />
                      </Button>
                      <Button size="sm" variant="primary" onClick={() => void add(s)}>
                        Add
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {list.length > 0 && <div className="pt-1">{sourceNote}</div>}
      </div>
    );
  };

  const summaryButton = combined ? (
    <button
      type="button"
      className="text-fg-2 underline"
      onClick={() => {
        setCopied(false);
        setSummaryOpen(true);
      }}
      data-testid="guided-summary-open"
    >
      Advice summary for the customer
    </button>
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

  const plainLines = (lines: readonly string[], testId?: string) =>
    lines.length > 0 && (
      <ul className="space-y-1 text-fg-2" data-testid={testId}>
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    );

  const stepBody = () => {
    switch (step?.id) {
      case 'ask':
        return (
          <>
            {conditionPicker}
            {combined && plainLines(combined.askPrompts, 'guided-ask-prompts')}
            {dangerSigns}
            {referral}
            {sourceNote}
          </>
        );
      case 'recommend':
        return suggestionList(['recommend'], 'Nothing in stock matches. Sell as usual.');
      case 'counsel':
        return combined ? (
          <>
            {plainLines(combined.counsel, 'guided-counsel')}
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
            {referred ? referral : combined && plainLines(combined.followUps)}
            {followUpBox}
          </>
        );
      default:
        return null;
    }
  };

  /* Layout ----------------------------------------------------------------------------------- */

  const stepCount = `Step ${String(current + 1)} of ${String(GUIDED_STEPS.length)}`;
  const forWhat = combined && step?.id !== 'ask' && step?.id !== 'greet' ? combined.name : null;

  return (
    <GlassPanel
      className="space-y-3 p-3 text-sm"
      area="sales"
      data-testid="guided-sale-panel"
      aria-label="Guided sale"
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="guided-sale-toggle"
        >
          {mode === 'full' && step ? (
            <>
              <span className="font-semibold" aria-live="polite">
                {step.label}
              </span>
              <span className="sr-only">{stepCount}</span>
              {forWhat && <span className="truncate text-fg-3">{forWhat}</span>}
            </>
          ) : (
            <span className="font-semibold">Light guide</span>
          )}
        </button>
        {mode === 'full' && (
          <ol className="flex items-center" aria-label="Steps">
            {GUIDED_STEPS.map((s, i) => {
              const done = states[s.id] !== 'skipped';
              return (
                <li key={s.id}>
                  {/* The dot is small; the button around it is a full finger's width. */}
                  <button
                    type="button"
                    className="flex h-8 items-center px-1"
                    onClick={() => goTo(i)}
                    aria-label={`${String(i + 1)}. ${s.label}${done ? ', done' : ''}`}
                    aria-current={i === current ? 'step' : undefined}
                    data-testid={`guided-step-${s.id}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`block h-1.5 rounded-full transition-all ${
                        i === current
                          ? 'w-4 bg-[var(--accent)]'
                          : done
                            ? 'w-1.5 bg-[var(--accent)] opacity-60'
                            : 'w-1.5 bg-[var(--fg-3)] opacity-40'
                      }`}
                    />
                  </button>
                </li>
              );
            })}
          </ol>
        )}
        {guidedDraftStarted(draft) && (
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center text-fg-3"
            onClick={() => resetGuidedDraft()}
            title="New customer"
            aria-label="New customer: start the guide again"
            data-testid="guided-new-customer"
          >
            <Icon name="plus" size={16} />
          </button>
        )}
        <button
          type="button"
          className="flex h-8 w-8 items-center justify-center text-fg-3"
          onClick={() => setOpen((v) => !v)}
          aria-label={open ? 'Hide the guide' : 'Show the guide'}
        >
          <Icon name="chevronDown" size={16} className={open ? 'rotate-180' : ''} />
        </button>
      </div>

      {open && mode === 'full' && step && (
        <div className="space-y-3" data-testid="guided-sale-steps">
          <p className="text-fg-2" data-testid={`guided-current-step-${step.id}`}>
            {step.hint}
          </p>

          <div className="space-y-3">{stepBody()}</div>

          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => goTo(current - 1)}
              disabled={current === 0}
              aria-label="Back"
              data-testid="guided-step-back"
            >
              <Icon name="chevronDown" size={16} className="rotate-90" />
            </Button>
            {current < LAST_STEP && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-fg-3"
                onClick={() => goTo(current + 1)}
                data-testid="guided-step-skip"
              >
                Skip
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              className={current < LAST_STEP ? '' : 'ml-auto'}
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
        <div className="space-y-3" data-testid="guided-sale-light">
          {conditionPicker}
          {dangerSigns}
          {suggestionList(['recommend', 'add_on'], 'Nothing in stock matches. Sell as usual.')}
          {combined && (
            <>
              {followUpBox}
              {summaryButton}
            </>
          )}
          {!(combined && !referred && ndaIds !== null && suggestions.length > 0) && sourceNote}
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

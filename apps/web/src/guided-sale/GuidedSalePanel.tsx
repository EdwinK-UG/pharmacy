/**
 * Guided sale at the counter (experimental; docs/design/guided-sale/PLAN.md §4).
 *
 * Loaded on demand by the till only when the owner has switched the feature on and this person's
 * mode is full or light. It reads the catalogue the till already holds; the one extra read is the
 * list of products with an NDA number, done once per catalogue version.
 *
 * What it never does: diagnose, give doses, show margins, record the patient, or add an item
 * without the dispenser pressing Add. A prescription-only suggestion needs a pharmacist's approval
 * before it goes into the cart. Any danger sign hides the suggestions and shows a referral.
 */
import {
  activeRules,
  buildCounsellingSummary,
  counsellingSummaryText,
  GUIDED_STEPS,
  guidedStepStates,
  indexGuideProducts,
  isSampleRuleId,
  parseRuleLibrary,
  suggestionsForRule,
  TEST_ONLY_LABEL,
  type GuidedSaleDraft,
  type GuidedStepId,
  type GuideSuggestion,
  type LibraryRule,
} from '@dawa/core/guided-sale';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { getAppLedger } from '../db/client.js';
import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';
import { Banner, Button, GlassPanel, Modal, Pill } from '../ui/components.js';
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

function sourceLine(r: LibraryRule): string | null {
  const s = r.rule.source;
  if (!s) return null;
  return `${s.guideline} ${s.edition}, section ${s.section}`;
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
  const [open, setOpen] = useState(mode === 'full');
  const [dangerTicks, setDangerTicks] = useState<ReadonlySet<number>>(new Set());
  const [ndaIds, setNdaIds] = useState<ReadonlySet<string> | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // A new person at the till starts a new customer.
  useEffect(() => {
    resetGuidedDraft();
    setDangerTicks(new Set());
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
      if (getGuidedDraft().ruleId !== null || getGuidedDraft().ticked.size > 0) resetGuidedDraft();
    }
  }, [cartEmpty, hadItems]);

  const rules = useMemo(() => activeRules(parseRuleLibrary(ruleLibraryJson)), [ruleLibraryJson]);
  const chosen = rules.find((r) => r.rule.id === draft.ruleId) ?? null;

  useEffect(() => {
    if (!chosen) return;
    let live = true;
    void ndaRegisteredIds(catalogVersion).then((ids) => {
      if (live) setNdaIds(ids);
    });
    return () => {
      live = false;
    };
  }, [chosen, catalogVersion]);

  const referred = draft.dangerSigns > 0;
  const suggestions = useMemo(() => {
    if (!chosen || !ndaIds || referred) return [];
    return suggestionsForRule(chosen.rule, indexGuideProducts(productsById.values()), {
      ndaRegistered: ndaIds,
    });
  }, [chosen, ndaIds, referred, productsById]);

  // Note what was shown, so the owner can see suggestions that were neither added nor put aside.
  useEffect(() => {
    if (suggestions.length === 0) return;
    updateGuidedDraft((d) => suggestions.reduce((acc, s) => setOutcome(acc, s, 'shown'), d));
  }, [suggestions]);

  const states = guidedStepStates(draft, false);
  const doneCount = GUIDED_STEPS.filter((s) => states[s.id] !== 'skipped').length;

  const chooseRule = (r: LibraryRule | null) => {
    setDangerTicks(new Set());
    updateGuidedDraft((d) => ({
      ...d,
      ruleId: r?.rule.id ?? null,
      ruleSource: r ? (r.sample ? 'sample' : 'custom') : null,
      dangerSigns: 0,
      suggestions: d.suggestions.filter((x) => x.outcome !== 'shown'),
    }));
  };

  const toggleStep = (id: GuidedStepId) =>
    updateGuidedDraft((d) => {
      const ticked = new Set(d.ticked);
      if (ticked.has(id)) ticked.delete(id);
      else ticked.add(id);
      return { ...d, ticked };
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
      chosen
        ? buildCounsellingSummary({
            rule: chosen.rule,
            items: cart.map((l) => ({
              name: [l.brandName, l.strengthLabel].filter(Boolean).join(' '),
              labelInstructions: l.labelInstructions,
            })),
            referred,
          })
        : null,
    [chosen, cart, referred],
  );

  const inCart = new Set(cart.map((l) => l.productId));

  return (
    <GlassPanel
      className="space-y-3 p-3 text-sm"
      area="sales"
      data-testid="guided-sale-panel"
      aria-label="Guided sale"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="flex items-center gap-2 font-semibold"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="guided-sale-toggle"
        >
          Guided sale
          <Pill tone="neutral">Experimental</Pill>
          <span className="font-normal text-fg-3">
            {doneCount}/{GUIDED_STEPS.length} steps
            {chosen ? ` · ${chosen.rule.name}` : ''}
          </span>
        </button>
        <span className="text-fg-3">{mode === 'full' ? 'Full guide' : 'Light guide'}</span>
      </div>

      {open && (
        <>
          {mode === 'full' && (
            <ol className="grid gap-1 sm:grid-cols-2" data-testid="guided-sale-steps">
              {GUIDED_STEPS.map((step, i) => (
                <li key={step.id}>
                  <label className="flex items-start gap-2" title={step.hint}>
                    <input
                      type="checkbox"
                      checked={states[step.id] !== 'skipped'}
                      onChange={() => toggleStep(step.id)}
                      data-testid={`guided-step-${step.id}`}
                    />
                    <span>
                      {i + 1}. {step.label}
                      {states[step.id] === 'auto' && <span className="text-fg-3"> (seen)</span>}
                      <span className="block text-xs text-fg-3">{step.hint}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ol>
          )}

          <div className="flex flex-wrap items-center gap-2" data-testid="guided-sale-rules">
            <span className="text-fg-2">What is it for?</span>
            {rules.map((r) => (
              <Button
                key={r.rule.id}
                size="sm"
                variant={draft.ruleId === r.rule.id ? 'primary' : 'secondary'}
                onClick={() => chooseRule(draft.ruleId === r.rule.id ? null : r)}
                data-testid={`guided-rule-${r.rule.id}`}
              >
                {r.rule.name}
              </Button>
            ))}
            {rules.length === 0 && <span className="text-fg-3">No rules are switched on.</span>}
          </div>

          {chosen && (
            <div className="space-y-2">
              <p className="text-xs text-fg-3" data-testid="guided-rule-source">
                {chosen.sample && !chosen.review && (
                  <Pill tone="low" className="mr-1">
                    {TEST_ONLY_LABEL}
                  </Pill>
                )}
                Rule: {chosen.rule.name}
                {sourceLine(chosen) ? ` · Source: ${sourceLine(chosen)}` : ' · No source given'}
                {chosen.review ? ` · Reviewed ${chosen.review.at.slice(0, 10)}` : ' · Not reviewed'}
              </p>

              {mode === 'full' && chosen.rule.askPrompts.length > 0 && (
                <div>
                  <p className="font-medium">Ask</p>
                  <ul className="list-disc pl-5 text-fg-2">
                    {chosen.rule.askPrompts.map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                </div>
              )}

              {chosen.rule.dangerSigns.length > 0 && (
                <fieldset data-testid="guided-danger-signs">
                  <legend className="font-medium">Danger signs: refer if any</legend>
                  {chosen.rule.dangerSigns.map((sign, i) => (
                    <label key={sign} className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={dangerTicks.has(i)}
                        onChange={() => toggleDanger(i)}
                      />
                      <span>{sign}</span>
                    </label>
                  ))}
                </fieldset>
              )}

              {referred ? (
                <Banner tone="expired" role="alert" data-testid="guided-referral">
                  Refer to a health facility now. No medicine suggestions are shown when a danger
                  sign is present.
                </Banner>
              ) : (
                <div data-testid="guided-suggestions">
                  <p className="font-medium">In stock and registered</p>
                  {ndaIds === null ? (
                    <p className="text-fg-3">Checking stock&hellip;</p>
                  ) : suggestions.length === 0 ? (
                    <p className="text-fg-3">
                      Nothing in stock matches this rule. Sell what the customer needs as usual.
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {suggestions.map((s) => {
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
                              {s.kind === 'add_on' ? 'Add-on: ' : ''}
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
                                  onClick={() =>
                                    updateGuidedDraft((d) => setOutcome(d, s, 'dismissed'))
                                  }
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
              )}

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.followUp === 'come_back'}
                    onChange={(e) =>
                      updateGuidedDraft((d) => ({
                        ...d,
                        followUp: e.target.checked ? 'come_back' : null,
                      }))
                    }
                    data-testid="guided-follow-up"
                  />
                  Asked them to come back if not better
                </label>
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
              </div>
            </div>
          )}
        </>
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
              Directions come from each item's label. The advice comes from the rule
              {isSampleRuleId(chosen?.rule.id ?? '') ? ', a sample rule for testing only' : ''}.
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

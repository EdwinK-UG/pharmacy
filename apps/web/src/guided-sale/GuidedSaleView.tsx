/**
 * Owner screen for the experimental guided sale (docs/design/guided-sale/PLAN.md §5):
 * switch it on, choose who gets which guide, keep the rule library, and read the coaching report.
 * Loaded on demand from the shell; nothing here runs at the till.
 */
import {
  addDaysIso,
  formatUgx,
  genericMatchKey,
  type GuidedSaleUserMode,
  type LedgerOpPayloadMap,
  type SignInUser,
  type Ugx,
} from '@dawa/core';
import {
  copyRuleToCustom,
  CUSTOM_RULE_PREFIX,
  genericMatches,
  GUIDED_DEFAULT_ENTRY_KEY,
  GUIDED_STEP_LABELS,
  GUIDED_STEPS,
  GuidedRuleSchema,
  guideFormGroup,
  guidedSaleCoachingReport,
  libraryRules,
  newCustomRuleId,
  parseGuidedSaleUserModes,
  parseRuleLibrary,
  ruleLibraryUnreadable,
  serializeGuidedSaleUserModes,
  serializeRuleLibrary,
  taperDaysLeft,
  TEST_ONLY_LABEL,
  userEntryFor,
  type GuidedCoachingReport,
  type GuidedRule,
  type LibraryRule,
  type RuleLibraryState,
} from '@dawa/core/guided-sale';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { loadAllNdaEntries } from '../reference/nda-client.js';
import {
  Banner,
  Button,
  GlassPanel,
  Input,
  Modal,
  Pill,
  SegmentedNav,
  Table,
} from '../ui/components.js';
import { kampalaToday } from './flag.js';
import { picksToText, switchOnNeedsDefault, textToPicks } from './settings-text.js';

type Tab = 'settings' | 'rules' | 'coaching';

const MODE_TEXT: Record<GuidedSaleUserMode, string> = {
  always: 'Full guide, always',
  taper: 'Full guide, then light after the set days',
  light: 'Light guide (condition, suggestions, summary)',
  off: 'No guide',
};

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function pct(bps: number | null): string {
  return bps === null ? '–' : `${Math.round(bps / 100)}%`;
}

export function GuidedSaleView() {
  const auth = useAuth();
  const canSettings = auth.can('settings.manage');
  // Coaching is about how each person sells, so it stays with the owner (settings.manage), not
  // everyone who can open reports.
  const canCoaching = canSettings && auth.can('reports.view');
  const tabs = [
    ...(canSettings
      ? [
          { id: 'settings', label: 'Settings', testId: 'guided-tab-settings' },
          { id: 'rules', label: 'Rules', testId: 'guided-tab-rules' },
        ]
      : []),
    ...(canCoaching ? [{ id: 'coaching', label: 'Coaching', testId: 'guided-tab-coaching' }] : []),
  ];
  const [tab, setTab] = useState<Tab>(canSettings ? 'settings' : 'coaching');
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const save = useCallback(
    async (label: string, changes: LedgerOpPayloadMap['setting.changed'][]) => {
      setError(null);
      setOk(null);
      try {
        const { bus } = await getAppLedger();
        for (const payload of changes) {
          await bus.dispatch({ type: 'setting.changed', payload }, await auth.context());
        }
        await auth.refresh();
        setOk(label);
      } catch (err) {
        setError(msg(err));
      }
    },
    [auth],
  );

  if (tabs.length === 0) {
    return <p className="text-sm text-fg-2">Your role cannot open the guided sale screen.</p>;
  }

  return (
    <div className="space-y-4" data-testid="guided-sale-view">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Guided sale</h1>
        <Pill tone="neutral">Experimental</Pill>
        <SegmentedNav
          items={tabs}
          value={tab}
          onChange={(id) => setTab(id as Tab)}
          label="Guided sale"
        />
      </div>
      {error && (
        <Banner tone="expired" role="alert" data-testid="guided-error">
          {error}
        </Banner>
      )}
      {ok && (
        <Banner tone="ok" role="status">
          {ok}
        </Banner>
      )}
      {tab === 'settings' && canSettings && <SettingsTab save={save} />}
      {tab === 'rules' && canSettings && <RulesTab save={save} />}
      {tab === 'coaching' && canCoaching && <CoachingTab />}
    </div>
  );
}

type Save = (label: string, changes: LedgerOpPayloadMap['setting.changed'][]) => Promise<void>;

/* Settings ----------------------------------------------------------------------------------- */

function SettingsTab({ save }: { save: Save }) {
  const { guidedSale, service } = useAuth();
  const settings = guidedSale;
  const [users, setUsers] = useState<SignInUser[]>([]);
  const [enabled, setEnabled] = useState(settings?.enabled ?? false);
  const [enabledNote, setEnabledNote] = useState(false);
  const [defaultMode, setDefaultMode] = useState<GuidedSaleUserMode>(
    settings?.defaultMode ?? 'off',
  );
  const [taperDays, setTaperDays] = useState(String(settings?.taperDays ?? 100));
  const saved = useMemo(
    () => parseGuidedSaleUserModes(settings?.userModesJson ?? ''),
    [settings?.userModesJson],
  );
  const [modes, setModes] = useState(saved);
  useEffect(() => setModes(saved), [saved]);
  useEffect(() => {
    void service.listUsers({ activeOnly: true }).then(setUsers);
  }, [service]);
  const today = kampalaToday();
  const people = users.map((u) => u.id);
  const draftSettings = {
    enabled,
    defaultMode,
    taperDays: Number(taperDays) || 100,
    userModesJson: '',
    ruleLibraryJson: '',
  };
  const nobodyGuided =
    users.length > 0 && users.every((u) => (modes[u.id]?.mode ?? defaultMode) === 'off');

  const setPersonMode = (userId: string, mode: GuidedSaleUserMode | 'default') => {
    setModes((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => id !== userId));
      if (mode !== 'default') {
        next[userId] = {
          mode,
          // The taper counts from the day it is chosen; other modes keep no date.
          since: mode === 'taper' ? (prev[userId]?.since ?? today) : null,
        };
      }
      return next;
    });
  };

  const submit = () => {
    const days = Number(taperDays);
    const changes: LedgerOpPayloadMap['setting.changed'][] = [];
    if (enabled !== settings?.enabled) changes.push({ key: 'guidedSale.enabled', value: enabled });
    if (defaultMode !== settings?.defaultMode)
      changes.push({ key: 'guidedSale.defaultMode', value: defaultMode });
    if (days !== settings?.taperDays) changes.push({ key: 'guidedSale.taperDays', value: days });
    // Keep the day the default mode was chosen, so a default of Taper counts its days from then.
    const prevStamp = modes[GUIDED_DEFAULT_ENTRY_KEY];
    const withStamp = {
      ...modes,
      [GUIDED_DEFAULT_ENTRY_KEY]: {
        mode: defaultMode,
        since:
          defaultMode === 'taper'
            ? prevStamp?.mode === 'taper' && prevStamp.since
              ? prevStamp.since
              : today
            : null,
      },
    };
    const json = serializeGuidedSaleUserModes(withStamp);
    if (json !== (settings?.userModesJson ?? ''))
      changes.push({ key: 'guidedSale.userModes', value: json });
    if (changes.length === 0) return;
    void save('Guided sale settings saved.', changes);
  };

  return (
    <GlassPanel className="space-y-4 p-4 text-sm" data-testid="guided-settings">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            const on = e.target.checked;
            setEnabled(on);
            // Switching on with nobody given a guide would show it to no one: start from the full
            // guide for everyone, which the owner can change before saving.
            if (on && switchOnNeedsDefault(defaultMode, people, modes)) {
              setDefaultMode('always');
              setEnabledNote(true);
            }
          }}
          data-testid="guided-enabled"
        />
        <span>
          <span className="font-medium">Switch the guided sale on for this pharmacy</span>
          <span className="block text-fg-3">
            Update every device to this version first: a device on an older version stops syncing
            when it receives guided-sale records, until it is updated.
          </span>
          {enabledNote && (
            <span className="block text-fg-2" data-testid="guided-enabled-note">
              Everyone starts with the full guide. Change it below before you save.
            </span>
          )}
        </span>
      </label>
      <div className="flex flex-wrap gap-4">
        <label className="space-y-1">
          <span className="block font-medium">Guide for everyone not listed below</span>
          <select
            className="rounded border border-slate-300 px-2 py-1"
            value={defaultMode}
            onChange={(e) => setDefaultMode(e.target.value as GuidedSaleUserMode)}
            data-testid="guided-default-mode"
          >
            {(Object.keys(MODE_TEXT) as GuidedSaleUserMode[]).map((m) => (
              <option key={m} value={m}>
                {MODE_TEXT[m]}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block font-medium">Days of full guide before it goes light</span>
          <Input
            type="number"
            min={7}
            max={365}
            value={taperDays}
            onChange={(e) => setTaperDays(e.target.value)}
            className="w-24"
          />
        </label>
      </div>
      <Table>
        <thead>
          <tr>
            <th>Person</th>
            <th>Role</th>
            <th>Guide</th>
            <th>Taper</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => {
            const entry = modes[u.id] ?? userEntryFor(draftSettings, u.id, modes);
            const own = modes[u.id];
            const left = entry ? taperDaysLeft(entry, Number(taperDays) || 100, today) : null;
            return (
              <tr key={u.id} data-testid={`guided-user-${u.id}`}>
                <td>{u.displayName}</td>
                <td>{u.role}</td>
                <td>
                  <select
                    className="rounded border border-slate-300 px-2 py-1"
                    value={own?.mode ?? 'default'}
                    onChange={(e) =>
                      setPersonMode(u.id, e.target.value as GuidedSaleUserMode | 'default')
                    }
                  >
                    <option value="default">Same as everyone ({MODE_TEXT[defaultMode]})</option>
                    {(Object.keys(MODE_TEXT) as GuidedSaleUserMode[]).map((m) => (
                      <option key={m} value={m}>
                        {MODE_TEXT[m]}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="text-fg-3">
                  {entry?.mode === 'taper'
                    ? left !== null && left > 0
                      ? `Full for ${String(left)} more days (since ${entry.since ?? today})`
                      : 'Light now'
                    : ''}
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
      {enabled && nobodyGuided && (
        <Banner tone="low" data-testid="guided-nobody">
          Nobody will see the guide: everyone is set to No guide. Choose a guide above.
        </Banner>
      )}
      <p className="text-fg-3">
        The guide never switches itself off: after the set days it goes light, and you decide when
        someone no longer needs it.
      </p>
      <Button variant="primary" onClick={submit} data-testid="guided-settings-save">
        Save
      </Button>
    </GlassPanel>
  );
}

/* Rules -------------------------------------------------------------------------------------- */

interface NdaCheck {
  generic: string;
  inRegister: number;
  current: number;
  inStock: number;
}

async function checkRuleAgainstRegister(rule: GuidedRule): Promise<NdaCheck[]> {
  const [entries, { db }] = await Promise.all([loadAllNdaEntries(), getAppLedger()]);
  const today = kampalaToday();
  const products = await db
    .selectFrom('products')
    .leftJoin('generics', 'generics.id', 'products.generic_id')
    .select((eb) => [
      'products.id as id',
      'generics.inn_name as generic',
      'products.dosage_form as dosageForm',
      eb
        .selectFrom('stock_levels as sl')
        .innerJoin('batches as b', 'b.id', 'sl.batch_id')
        .select((e) => e.fn.coalesce(e.fn.sum<number>('sl.qty_base'), e.lit(0)).as('q'))
        .whereRef('sl.product_id', '=', 'products.id')
        .where('sl.qty_base', '>', 0)
        .where('b.status', '=', 'available')
        .where('b.expiry_date', '>=', today)
        .as('qty'),
    ])
    .where('products.nda_reg_no', 'is not', null)
    .where('products.nda_reg_no', '!=', '')
    .execute();
  const entryKeys = entries.map((e) => ({
    key: genericMatchKey(e.generic),
    current: e.inCurrentRegister,
  }));
  const productKeys = products.map((p) => ({
    key: genericMatchKey(p.generic ?? ''),
    form: guideFormGroup(p.dosageForm ?? ''),
    qty: Number(p.qty ?? 0),
  }));
  return [...rule.recommend, ...rule.addOns].map((pick) => {
    const k = genericMatchKey(pick.generic);
    const hits = entryKeys.filter((e) => genericMatches(k, e.key));
    return {
      generic: pick.generic,
      inRegister: hits.length,
      current: hits.filter((e) => e.current).length,
      // Counted as the counter offers them: only in the forms the pick names (oral by default).
      inStock: productKeys.filter(
        (p) => p.qty > 0 && (pick.forms ?? ['oral']).includes(p.form) && genericMatches(k, p.key),
      ).length,
    };
  });
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function RulesTab({ save }: { save: Save }) {
  const { guidedSale, user } = useAuth();
  const lib = useMemo(
    () => parseRuleLibrary(guidedSale?.ruleLibraryJson ?? ''),
    [guidedSale?.ruleLibraryJson],
  );
  const rules = useMemo(() => libraryRules(lib), [lib]);
  const [checks, setChecks] = useState<Record<string, NdaCheck[] | 'loading' | string>>({});
  const [editing, setEditing] = useState<GuidedRule | null>(null);

  const unreadable = ruleLibraryUnreadable(guidedSale?.ruleLibraryJson ?? '');
  const store = (label: string, next: RuleLibraryState) => {
    // Saving over a library this version cannot read would lose the pharmacy's own rules.
    if (unreadable) return;
    let json: string;
    try {
      json = serializeRuleLibrary(next);
    } catch (err) {
      void save('', []);
      throw err;
    }
    void save(label, [{ key: 'guidedSale.ruleLibrary', value: json }]);
  };

  const toggle = (r: LibraryRule) =>
    store(r.enabled ? 'Rule switched off.' : 'Rule switched on.', {
      ...lib,
      disabled: r.enabled
        ? [...lib.disabled, r.rule.id]
        : lib.disabled.filter((id) => id !== r.rule.id),
    });

  const markReviewed = (r: LibraryRule) =>
    store('Marked as reviewed.', {
      ...lib,
      reviewed: {
        ...lib.reviewed,
        [r.rule.id]: { by: user?.id ?? 'unknown', at: new Date().toISOString() },
      },
    });

  const remove = (r: LibraryRule) =>
    store('Rule deleted.', {
      ...lib,
      custom: lib.custom.filter((c) => c.id !== r.rule.id),
      disabled: lib.disabled.filter((id) => id !== r.rule.id),
    });

  const check = (r: LibraryRule) => {
    setChecks((c) => ({ ...c, [r.rule.id]: 'loading' }));
    checkRuleAgainstRegister(r.rule)
      .then((res) => setChecks((c) => ({ ...c, [r.rule.id]: res })))
      .catch((err: unknown) =>
        setChecks((c) => ({ ...c, [r.rule.id]: `Could not read the register: ${msg(err)}` })),
      );
  };

  return (
    <div className="space-y-3" data-testid="guided-rules">
      {unreadable && (
        <Banner tone="expired" data-testid="guided-rules-unreadable">
          The saved rules could not be read: they may be damaged, or saved by a newer version of the
          app. Every sample rule is off at the counter, and changes here are not saved. Update this
          device first.
        </Banner>
      )}
      <Banner tone="low">
        The sample rules are placeholders for testing, written from the Uganda Clinical Guidelines
        2023 section headings. They give no doses. Check each one against the guideline before using
        it with customers, then mark it reviewed, or copy it and write your own.
      </Banner>
      <div className="flex justify-end">
        <Button
          onClick={() =>
            setEditing({
              id: newCustomRuleId('new rule', lib),
              name: '',
              complaints: [],
              askPrompts: [],
              dangerSigns: [],
              recommend: [],
              addOns: [],
              counsel: [],
              followUp: null,
              source: { guideline: 'Uganda Clinical Guidelines', edition: '2023', section: '' },
            })
          }
          data-testid="guided-rule-new"
        >
          New rule
        </Button>
      </div>
      {rules.map((r) => {
        const c = checks[r.rule.id];
        return (
          <GlassPanel
            key={r.rule.id}
            className="space-y-2 p-3 text-sm"
            data-testid={`guided-rule-card-${r.rule.id}`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{r.rule.name}</span>
              {r.sample ? (
                <Pill tone="low">{TEST_ONLY_LABEL}</Pill>
              ) : (
                <Pill tone="brand">Your rule</Pill>
              )}
              {r.review ? (
                <Pill tone="ok">Reviewed {r.review.at.slice(0, 10)}</Pill>
              ) : (
                <Pill tone="neutral">Not reviewed</Pill>
              )}
              {!r.enabled && <Pill tone="neutral">Off</Pill>}
            </div>
            <p className="text-fg-3">
              Source:{' '}
              {r.rule.source
                ? `${r.rule.source.guideline} ${r.rule.source.edition}, section ${r.rule.source.section}`
                : 'none given'}
            </p>
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
              <dt className="text-fg-2">Ask</dt>
              <dd>{r.rule.askPrompts.join(' · ') || '–'}</dd>
              <dt className="text-fg-2">Danger signs (refer)</dt>
              <dd>{r.rule.dangerSigns.join(' · ') || '–'}</dd>
              <dt className="text-fg-2">Suggest</dt>
              <dd>
                {r.rule.recommend
                  .map((p) => p.generic + (p.note ? ` (${p.note})` : ''))
                  .join(' · ') || '–'}
              </dd>
              <dt className="text-fg-2">Add-ons</dt>
              <dd>
                {r.rule.addOns.map((p) => p.generic + (p.note ? ` (${p.note})` : '')).join(' · ') ||
                  '–'}
              </dd>
              <dt className="text-fg-2">Advice</dt>
              <dd>{r.rule.counsel.join(' · ') || '–'}</dd>
              <dt className="text-fg-2">Follow-up</dt>
              <dd>{r.rule.followUp ?? '–'}</dd>
            </dl>
            {c === 'loading' && <p className="text-fg-3">Reading the NDA register&hellip;</p>}
            {typeof c === 'string' && c !== 'loading' && <p className="text-red-700">{c}</p>}
            {Array.isArray(c) && (
              <ul className="text-fg-2" data-testid={`guided-nda-${r.rule.id}`}>
                {c.map((x) => (
                  <li key={x.generic}>
                    {x.generic}: {x.inRegister} products in the NDA register ({x.current} current),{' '}
                    {x.inStock} registered and in your stock
                    {x.inRegister === 0 && ' — check the generic name'}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => toggle(r)}>
                {r.enabled ? 'Switch off' : 'Switch on'}
              </Button>
              <Button size="sm" onClick={() => markReviewed(r)}>
                Mark reviewed
              </Button>
              <Button size="sm" onClick={() => check(r)}>
                Check against the NDA register
              </Button>
              {r.sample ? (
                <Button size="sm" onClick={() => setEditing(copyRuleToCustom(r.rule, lib))}>
                  Copy and edit
                </Button>
              ) : (
                <>
                  <Button size="sm" onClick={() => setEditing(r.rule)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => remove(r)}>
                    Delete
                  </Button>
                </>
              )}
            </div>
          </GlassPanel>
        );
      })}
      {editing && !unreadable && (
        <RuleEditor
          initial={editing}
          onCancel={() => setEditing(null)}
          onSave={(rule) => {
            const others = lib.custom.filter((c) => c.id !== rule.id);
            store('Rule saved.', {
              ...lib,
              custom: [...others, rule],
              reviewed: Object.fromEntries(
                // An edited rule needs a fresh review.
                Object.entries(lib.reviewed).filter(([id]) => id !== rule.id),
              ),
            });
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function RuleEditor({
  initial,
  onCancel,
  onSave,
}: {
  initial: GuidedRule;
  onCancel: () => void;
  onSave: (rule: GuidedRule) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [complaints, setComplaints] = useState(initial.complaints.join(', '));
  const [ask, setAsk] = useState(initial.askPrompts.join('\n'));
  const [danger, setDanger] = useState(initial.dangerSigns.join('\n'));
  const [recommend, setRecommend] = useState(picksToText(initial.recommend));
  const [addOns, setAddOns] = useState(picksToText(initial.addOns));
  const [counsel, setCounsel] = useState(initial.counsel.join('\n'));
  const [followUp, setFollowUp] = useState(initial.followUp ?? '');
  const [section, setSection] = useState(initial.source?.section ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const area = 'w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs';

  const submit = () => {
    let recommendPicks: GuidedRule['recommend'];
    let addOnPicks: GuidedRule['addOns'];
    try {
      recommendPicks = textToPicks(recommend);
      addOnPicks = textToPicks(addOns);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
      return;
    }
    const parsed = GuidedRuleSchema.safeParse({
      id: initial.id.startsWith(CUSTOM_RULE_PREFIX) ? initial.id : `${CUSTOM_RULE_PREFIX}rule`,
      name: name.trim(),
      complaints: complaints
        .split(/[,\n]/)
        .map((c) => c.trim())
        .filter(Boolean),
      askPrompts: lines(ask),
      dangerSigns: lines(danger),
      recommend: recommendPicks,
      addOns: addOnPicks,
      counsel: lines(counsel),
      followUp: followUp.trim() || null,
      source: section.trim()
        ? {
            guideline: initial.source?.guideline ?? 'Uganda Clinical Guidelines',
            edition: initial.source?.edition ?? '2023',
            section: section.trim(),
          }
        : null,
    });
    if (!parsed.success) {
      setProblem(
        `Check the rule: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      );
      return;
    }
    onSave(parsed.data);
  };

  return (
    <Modal label="Edit guided-sale rule" size="md">
      <div
        className="max-h-[80vh] space-y-2 overflow-auto p-4 text-sm"
        data-testid="guided-rule-editor"
      >
        <h2 className="text-base font-semibold">Rule</h2>
        <label className="block">
          Name
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block">
          Complaints that point to it, so it can be found at the counter (comma between each), e.g.
          fever, headache, chills
          <Input value={complaints} onChange={(e) => setComplaints(e.target.value)} />
        </label>
        <label className="block">
          Guideline section (Uganda Clinical Guidelines 2023), e.g. 2.5.2.1 Uncomplicated malaria
          <Input value={section} onChange={(e) => setSection(e.target.value)} />
        </label>
        <label className="block">
          Questions to ask (one per line)
          <textarea
            className={area}
            rows={3}
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
          />
        </label>
        <label className="block">
          Danger signs: refer (one per line)
          <textarea
            className={area}
            rows={3}
            value={danger}
            onChange={(e) => setDanger(e.target.value)}
          />
        </label>
        <label className="block">
          Generics to suggest (one per line, as in the NDA register; then | a note | forms, e.g.
          eye, ear. Forms default to oral)
          <textarea
            className={area}
            rows={2}
            value={recommend}
            onChange={(e) => setRecommend(e.target.value)}
          />
        </label>
        <label className="block">
          Add-on generics (one per line, written the same way)
          <textarea
            className={area}
            rows={2}
            value={addOns}
            onChange={(e) => setAddOns(e.target.value)}
          />
        </label>
        <label className="block">
          Advice for the customer (one per line, no doses: those come from the label)
          <textarea
            className={area}
            rows={3}
            value={counsel}
            onChange={(e) => setCounsel(e.target.value)}
          />
        </label>
        <label className="block">
          Follow-up
          <Input value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
        </label>
        {problem && <p className="text-red-700">{problem}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={submit} data-testid="guided-rule-save">
            Save rule
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* Coaching ----------------------------------------------------------------------------------- */

function CoachingTab() {
  const { user } = useAuth();
  const today = kampalaToday();
  const [fromDay, setFromDay] = useState(addDaysIso(today, -29));
  const [toDay, setToDay] = useState(today);
  const [report, setReport] = useState<GuidedCoachingReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const { db } = await getAppLedger();
      setReport(
        await guidedSaleCoachingReport(db, { fromDay, toDay, actorUserId: user?.id ?? null }),
      );
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }, [fromDay, toDay, user?.id]);

  useEffect(() => {
    void run();
    // Runs once on open; later runs are on the button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-3 text-sm" data-testid="guided-coaching">
      <div className="flex flex-wrap items-end gap-2">
        <label>
          From
          <Input type="date" value={fromDay} onChange={(e) => setFromDay(e.target.value)} />
        </label>
        <label>
          To
          <Input type="date" value={toDay} onChange={(e) => setToDay(e.target.value)} />
        </label>
        <Button onClick={() => void run()} disabled={busy}>
          {busy ? 'Reading…' : 'Show'}
        </Button>
      </div>
      {error && <Banner tone="expired">{error}</Banner>}
      {report && (
        <>
          <p className="text-fg-2">
            Team: {report.team.salesCount} sales, {report.team.guidedSales} with the guide,{' '}
            {formatUgx(report.team.revenueUgx as Ugx)}, prescription-only share{' '}
            {pct(report.team.rxOnlyShareBps)}.
            {report.unreadableRecords > 0 &&
              ` ${String(report.unreadableRecords)} guided-sale records could not be read.`}
          </p>
          <Table>
            <thead>
              <tr>
                <th>Person</th>
                <th className="ds-right">Sales</th>
                <th className="ds-right">With guide</th>
                <th>Steps often skipped</th>
                <th className="ds-right">Suggestions added / put aside</th>
                <th className="ds-right">Referred</th>
                <th className="ds-right">Rx-only share</th>
                <th>Sells less than the team</th>
              </tr>
            </thead>
            <tbody>
              {report.people.map((p) => (
                <tr key={p.userId} data-testid={`guided-coach-${p.userId}`}>
                  <td>{p.name}</td>
                  <td className="ds-right ds-num">{p.salesCount}</td>
                  <td className="ds-right ds-num">
                    {p.guidedSales} ({pct(p.guidedShareBps)})
                  </td>
                  <td>
                    {p.oftenSkipped.map((s) => GUIDED_STEP_LABELS[s]).join(', ') ||
                      (p.fullGuideSales > 0 ? 'None' : '–')}
                  </td>
                  <td className="ds-right ds-num">
                    {p.suggestionsAdded} / {p.suggestionsDismissed}
                  </td>
                  <td className="ds-right ds-num">{p.referrals}</td>
                  <td className="ds-right ds-num">{pct(p.rxOnlyShareBps)}</td>
                  <td>
                    {p.underSold
                      .map(
                        (g) => `${g.category} (${pct(g.personShareBps)} vs ${pct(g.teamShareBps)})`,
                      )
                      .join(', ') || '–'}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          <p className="text-xs text-fg-3">
            Steps are counted per guided sale: "{GUIDED_STEPS[0]?.label}" skipped on half of them
            shows as often skipped. These are habits to talk about, not marks.
          </p>
          <h2 className="pt-2 font-semibold">Same generic, rarely sold, in stock</h2>
          {report.alternatives.length === 0 ? (
            <p className="text-fg-3">Nothing stands out for these dates.</p>
          ) : (
            <Table>
              <thead>
                <tr>
                  <th>Generic</th>
                  <th>Sold most</th>
                  <th>In stock, rarely sold</th>
                  {!report.costsHidden && <th className="ds-right">Margin (most / rare)</th>}
                </tr>
              </thead>
              <tbody>
                {report.alternatives.map((a) => (
                  <tr key={`${a.genericName}-${a.alternative.productId}`}>
                    <td>{a.genericName}</td>
                    <td>
                      {a.bestSeller.label} ({a.bestSeller.qtyBase})
                    </td>
                    <td>
                      {a.alternative.label} ({a.alternative.qtyBase} sold,{' '}
                      {a.alternative.sellableBase} in stock)
                    </td>
                    {!report.costsHidden && (
                      <td className="ds-right ds-num">
                        {pct(a.bestSeller.marginBps)} / {pct(a.alternative.marginBps)}
                        {a.higherMargin ? ' ▲' : ''}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {report.costsHidden && (
            <p className="text-xs text-fg-3">Margins are shown only to people who can see costs.</p>
          )}
        </>
      )}
    </div>
  );
}

# Guided sale (experimental) — plan

Status: **experimental, off by default.** Branch `dev/guided-sale`, draft PR into `dev/phase-1`.
Owner of the decision to ship: Ed (product owner, pharmacist).

This plan comes from a recorded conversation between Ed and a pharmacist friend at S&S Mall
(six recordings, December 2026), and from Ed's follow-up instructions:

- build the real thing in DawaTill, not a mock-up, without disturbing the current POS;
- recommendations must come from the **Uganda Clinical Guidelines** (and dispensing guidelines),
  and any medicine suggested must go through the **National Drug Register (NDA)** data the app
  already has;
- show it to Ed first, then review it (plan vs conversation, code, and speed) before any merge.

An earlier design note on another branch (`claude/wizardly-ptolemy-ekfnt4`,
`docs/design/counter-guide/SPEC.md`, "Counter Guide") covered the same idea as a spec only. This
plan reuses its good parts (modes, cart-triggered add-ons, red flags → referral, perf budgets)
and replaces it.

---

## 1. Critical reading of the conversation

What the two pharmacists actually asked for, what this plan does with it, and where it pushes back.

| # | What was said (recording) | Reading | In v1? |
|---|---|---|---|
| 1 | A **sales process checklist** embedded in the POS: greet → find the possible diagnosis / take the medical history → recommend → close → upsell → follow up or refer (rec. 1, 00:34–01:35). | The core of the feature. Six steps were named; "find the diagnosis" and "medical history" are one step at the counter ("ask"), and "counsel" is added because rec. 5 asks for the explanation to the patient. Final order: **greet, ask, recommend, add-on, counsel, follow-up, close** (7 steps). The recording lists close before upsell and follow-up, but at the till "close" is taking payment, after which nothing more is sold or explained; so close comes last (review, 11 Dec). | Yes |
| 2 | **Activated per user** by the pharmacy owner; idea of switching it off after ~100 days of practice (rec. 1, 01:44–02:10). | Owner setting, pharmacy-wide on/off plus a mode per dispenser. | Yes |
| 3 | The friend disagreed: **keep it on all the time**, "it empowers" (rec. 1, 02:33). Later both worried that after 100 days staff **become lazy / dependent** (rec. 6). | These pull in different directions, so the owner chooses per dispenser: **Always** (full guide), **Taper** (full guide for N days, default 100, then a light guide: the condition search, danger signs and suggestions without the steps — never switched off silently), **Light**, or **Off**. Taper never goes to off by itself: the friend's "all the time" point and the dependency point are both served by a lighter guide rather than none. | Yes |
| 4 | **Recommendations from guidelines**, e.g. malaria → "have you tried Coartem?"; upsell blood supplements to prevent anaemia (rec. 1, 03:01–03:21). Ed: rules, not AI, "a system of rules built on guidelines… an algorithm" (rec. 1, 04:24). | A visible, editable **rule library**. Each rule cites its guideline section. No AI at the counter. | Yes |
| 5 | Conditions in Uganda are few and repetitive: **flu, stomach ache, malaria, typhoid** (rec. 1, 03:21–03:54). | Seed rules for exactly these (malaria, cold/flu, stomach ache, typhoid), as placeholders for Ed's review. | Yes (placeholders) |
| 6 | The system **learns sales patterns**: OTC vs prescription mix, what you under-recommend (e.g. haematinics), same-medicine alternatives in stock with better margin (PA12 vs Tylenol, both paracetamol), "depending on the stock we have" (rec. 2). | An **owner coaching report** built from sales already in the ledger: OTC vs Rx mix per person, categories a person sells less than the team, same-generic products in stock that are rarely sold (with margin for owners only), plus how often each guide step is skipped. "Learns" = statistics over the pharmacy's own sales; no model training. | Yes |
| 7 | "Still beneficial to the patient", "not doctrine" (rec. 2 01:49, rec. 3 01:55). | Suggestions are advice only; the dispenser can dismiss anything; margins never shown at the counter. | Yes |
| 8 | Ed: be careful about the system "becoming the doctor" (rec. 3, 01:22). | No diagnosis output. The dispenser picks the condition; the guide only lists questions, danger signs and guideline options. Danger signs → **refer**, and suggestions are hidden. | Yes |
| 9 | **Record the patient conversation** and let the system analyse it (rec. 3). | **Out.** No recording of any kind. Secret recording is illegal and against the Data Protection and Privacy Act; Ed himself raised consent. A consented, opt-in audio feature is listed only as a possible future item (§12). | No |
| 10 | **Profile how wealthy a client looks** (high-end vs low-end) to pick what to recommend (rec. 4). | **Out.** Ed pushed back in the recording ("this is why they put guidelines on AIs"). Nothing in the app guesses ability to pay. The dispenser can still offer a cheaper same-generic option by hand. | No |
| 11 | A **summary for the patient** that explains the treatment, why, how soon they should feel better, side effects (rec. 5). | A short **counselling summary** the dispenser reads to the patient: the condition picked, the items, the label directions exactly as on the label, the rule's counselling points, and when to come back. It invents nothing: no expected-effect times or side effects unless a pharmacist wrote them into a rule. | Yes |
| 12 | Start with the basic model and offer this as an add-on; dispensers would try it "for three days" (rec. 6). | Ships as an experimental, owner-enabled feature. Pricing/packaging is out of scope. | Partly |
| 13 | Pilot with real patients to see how fast dispensing is (rec. 3, 00:00). | The guide must not slow the till: every step is optional, nothing blocks a sale, and the panel collapses. Speed budgets in §8. | Yes |

Things the conversation did not settle (open questions, §11): step order, the taper length, what
"close" means, whether follow-up should create a reminder for the patient.

## 2. Scope of v1

At the counter (Sell screen), when the owner has switched it on for that person:

1. A **guided-sale panel** that shows the 7 steps **one at a time** (Ed's review of the first
   build, 11 Dec: a long list in front of the dispenser is too much). A progress bar shows all 7;
   "Done, next" ticks the step and shows the next, "Skip" moves on without a tick, "Back" goes back,
   and a tap on the bar jumps to a step. Steps also tick themselves where the app can tell (an item
   added from a suggestion ticks *recommend*; an add-on ticks *add-on*; finishing the sale ticks
   *close*). Nothing in the panel is required to finish a sale. The guide follows the cart:
   parking a cart parks its guide with it and opening the cart brings it back; leaving the Sell
   page and coming back keeps it; a **New customer** button starts the guide again for someone who
   buys nothing. A parked cart's guide is kept in memory only, so after a reload it starts again.
2. A **condition search** at the Ask step: the dispenser types the condition ("malaria") or what
   the customer complains of ("fever, headache"); matching conditions are listed, best match first,
   with the complaints that matched; the dispenser picks **one or more** (up to 4). An empty search
   lists every condition. The later steps follow what was picked: the questions, danger signs,
   counselling and follow-up of all picked conditions (repeated lines shown once), and their
   suggestions (a product appears once). Each rule carries a short list of **complaints** for this
   search; it is a search aid and never decides the condition. Each picked condition shows its
   **guideline source**.
3. **Danger signs**: ticking any shows "Refer" and hides the product suggestions.
4. **Suggestions** are only products that are in the pharmacy's catalogue, **in stock**, and — for
   medicines — **registered with NDA** (the product has an NDA number from the register), in the
   **dosage forms** the rule names (oral by default, so ciprofloxacin eye drops are never offered
   for typhoid). Each suggestion shows the rule's note, "Rx only" where it applies, and the rule's
   source, marked TEST ONLY while it is an unreviewed sample. Own rules name forms on each line
   (`generic | note | eye, ear`), and the owner's NDA check counts products the same way. A suggestion counts as added only once
   the item is really in the cart.
5. **Prescription-only gate**: adding a Class A, Class B or Controlled item from a suggestion needs a
   pharmacist (the `duty.sign_in` permission) — the existing approval prompt; a pharmacist signed in
   is not asked.
6. **Counselling summary** on screen, to read to the patient.
7. When the sale completes, a **record** of the guide (steps done/skipped, conditions picked, suggestions
   added/dismissed, referral) is saved as one ledger op. No patient data, no free text.

For the owner (new "Guided sale" screen, owner only):

8. **Settings**: on/off for the pharmacy; default mode; taper length; a mode per dispenser.
   Switching it on while nobody would see a guide sets the default to the full guide (the owner
   can change it before saving), and the screen warns when nobody would see the guide.
9. **Rule library**: see every rule with its source; turn rules on/off; mark a rule as reviewed by a
   pharmacist; write the pharmacy's own rules; copy a sample rule to edit it.
10. **NDA check** per rule: which registered products match each recommended generic, which are in
    stock, and stocked products that have no NDA number.
11. **Coaching report** (owner only: the screen needs `settings.manage` and `reports.view`; the core
    report itself checks `reports.view`, like the other reports) for a date range: per dispenser — guided sales, steps most often skipped,
    suggestions added vs dismissed, referrals; OTC vs prescription-only mix; categories sold less
    than the team; same-generic products in stock that are rarely sold (with margin for people who
    may see costs).

Not in v1: audio, wealth profiling, AI at the counter, patient reminders/SMS, printing the summary
(open question), doses of any kind.

## 3. Clinical sources

### 3.1 Uganda Clinical Guidelines

Every rule carries a source: guideline, edition and section. Seed rules cite the **Uganda Clinical
Guidelines 2023** (Ministry of Health, "National Guidelines for Management of Common Health
Conditions"):

| Rule | UCG 2023 section |
|---|---|
| Malaria (uncomplicated) | 2.5.2 Malaria; 2.5.2.1 Uncomplicated Malaria; 2.5.2.2 Complicated/Severe Malaria (danger signs → refer) |
| Cold & flu | 5.2.3 Coryza (Common Cold); 5.2.5 Influenza |
| Stomach ache (dyspepsia) | 6.3.2 Dyspepsia; 6.3.4 Gastritis; 6.3.5 Peptic Ulcer Disease |
| Typhoid | 2.1.9 Typhoid Fever (Enteric Fever) |
| Haematinic add-on | 11.1.1 Anaemia; 11.1.1.1 Iron Deficiency Anaemia |

Section numbers were taken from the UCG 2023 table of contents. **Every seed rule is marked
`TEST ONLY — NOT FOR CLINICAL USE` and "needs pharmacist review"** (REVIEW_GUIDE §2: no invented
clinical content; PLAN §16 rule 9). The seed rules contain only: questions to ask, which generics a
rule points to, danger signs to refer on, and non-dosing counselling prompts. **No doses,
contraindications or interactions anywhere.** Directions to the patient come only from the label
instructions the dispenser enters, as today.

Ed (or another pharmacist) checks each seed rule against the cited section and marks it reviewed,
or copies it into the pharmacy's own rule and edits it. The counter shows the "TEST ONLY" badge on
every sample rule, reviewed or not; the pharmacy's own rules show "Your pharmacy's rule".

Uganda dispensing guidelines: v1 has no separate rule for them; the counselling step follows the
existing label practice. Ed to say which document and sections he wants cited (open question).

### 3.2 National Drug Register

The app already ships an offline NDA dictionary (`packages/core/src/nda-dictionary.ts`, loaded on
demand by `apps/web/src/reference/nda-client.ts`), and products added from it keep their NDA
registration number (`products.nda_reg_no`).

Rules therefore never name brands or products. A rule names **generics** (INN), matched with the
same normal form the register import uses (`genericMatchKey`, which drops salts and orders the
parts of a combination). At the counter a suggestion is a product that:

- has that generic,
- is active and has sellable stock today (FEFO-sellable, not expired), and
- if it is a medicine, has an NDA registration number. Non-medicines (supplements, devices) do not
  need one.

The owner's rule library shows, per generic, how many register entries exist (from the NDA
dictionary, loaded only on that screen), how many of the pharmacy's products match, and which
stocked products have no NDA number, so they can be fixed in Products.

## 4. At the counter

Kept minimal (Ed's review of the second build, 11 Dec): one line to read per step, no headings or
borders inside the panel, secondary text muted, and the condition list shown only while there is
something to pick.

```
┌ Ask                                      ● ━ · · · · ·   ⌄ ┐
│ Ask what the problem is … Then pick the condition.          │
│ [ Add another condition                               ]     │
│ (Malaria ×) (Typhoid ×)                                     │
│ How long has the fever lasted?                              │
│ Has a malaria test (RDT) been done?                         │
│ Danger signs: refer if any                                  │
│ □ Unable to drink or breastfeed   □ Convulsions …           │
│ TEST ONLY · UCG 2023, section 2.5.2; … section 2.1.9        │
│ ‹                                      Skip   [Done, next]  │
└─────────────────────────────────────────────────────────────┘
```

The header holds the step name, the conditions picked (from Recommend on), the progress dots (tap
one to jump) and a chevron to fold the panel. "Step N of 7" is read out to screen readers.

Each later step shows only its own part: Recommend the options in stock (NDA-registered), one
line each with Add and a quiet × for not now; Counsel the advice lines and the patient summary; Add-on the add-ons; Follow up the
follow-up advice and "asked them to come back".

- **Modes** (resolved per person and day): `full` shows the steps one at a time; `light` shows only
  the condition search, danger signs, suggestions and summary, with no steps; `off` renders nothing.
- **Taper**: full guide for the first N days (default 100) from the date the owner set the person
  to Taper, then light. It never turns itself off. People on the default follow it too: when the
  owner saves Taper as the default, the date is stamped under the key `*` in `userModes`. That date
  is the pharmacy's, so someone added long after it starts on the light guide: give a new person
  Taper of their own to give them the full N days.
- **Rx gate** uses the shop's existing classes (`ClassA`, `ClassB`, `Controlled` = prescription-only,
  as `isPomRegClass` with scope A+B). The pharmacist-on-duty rule and the sale itself are untouched.
- The panel resets after each sale, when the cart is emptied without a sale, on New customer, and
  when the signed-in person changes. It does not reset when the dispenser leaves the Sell page.

## 5. Owner screen

A "Guided sale" desk (owner, `settings.manage`) with three tabs: **Settings**, **Rules**,
**Coaching**. It shows in the menu once the owner has turned the feature on, or on a device where
the experiment is switched on (`?experiments=guided-sale` once, stored on that device only), so
nobody sees an unfinished screen by accident.

## 6. Data model

**No migration, no new table.** Open PRs (#161, #162, #171) already compete for the next migration
number; this feature needs none.

### 6.1 Settings (existing `setting.changed` op, owner-only)

| Key | Type | Default |
|---|---|---|
| `guidedSale.enabled` | boolean | `false` |
| `guidedSale.defaultMode` | `always` \| `taper` \| `light` \| `off` | `off` |
| `guidedSale.taperDays` | integer 7–365 | `100` |
| `guidedSale.userModes` | JSON text: `{ [userId]: { mode, since } }`, plus `*` for when the default was set | `{}` |
| `guidedSale.ruleLibrary` | JSON text: `{ disabled[], reviewed{}, custom[] }` | empty |

`defaultMode` is stored as `off`, so a pharmacy that never opens the screen changes nothing. On the
owner screen, ticking "Switch on" while nobody would see a guide moves the default to the full
guide before saving, so switching on does what the owner expects.

### 6.2 One new op: `guided_sale.recorded`

Written once per guided sale, right after `sale.completed`. A customer who is referred and buys
nothing leaves no record in v1 (the record belongs to a sale); counting those referrals is listed
under §12. It is written best effort (the sale never waits for
it and never fails because of it).

```
{ saleId, at, mode: 'full'|'light',
  conditions: [{ ruleId, source: 'sample'|'custom' }] (≤ 4, in the order picked),
  steps: { greet, ask, recommend, add_on, counsel, follow_up, close: 'done'|'auto'|'skipped' },
  dangerSigns: number, referred: boolean,
  suggestions: [{ ruleId, productId, kind: 'recommend'|'add_on', outcome: 'added'|'dismissed'|'shown', approverUserId|null }] (≤ 50),
  followUp: 'none'|'come_back'|'referred'|null }
```

No patient id, no names, no free text, no prices. Who guided the sale is the op's own actor (the
signed-in dispenser), so the payload carries no user id. Permission: `sale.create`. The command bus
also refuses the op unless the owner has switched the feature on and the actor is the person who
made the sale, the sale is completed, and it has no guide recorded yet (one record per sale).
Records written before several conditions could be picked (`ruleId`, `ruleSource`) still read: they
are read as one condition. Unknown fields are dropped before the op is stored. No projection: the coaching report reads these ops through the existing
`idx_ops_type (type, hlc)` index.

### 6.3 Sync caveat

A device on an older app version that receives this op, or a setting key it does not know, stops
syncing and asks to be updated (existing behaviour of the sync engine). Both only appear once the
owner switches the feature on and assigns someone. **All devices should be updated before switching
it on**; the owner screen says so.

## 7. Integration points (small, additive)

| File | Change |
|---|---|
| `packages/core/src/settings.ts` | 5 keys, `guidedSale` section in `AppSettings`. |
| `packages/core/src/ops.ts`, `permissions.ts`, `audit.ts`, `projections.ts`, `sync-order.ts` | Register the new op (no projection). |
| `packages/core/src/guided-sale/*` | New, pure: steps, modes, rules + seed pack, matching, summary, record builder, coaching report. |
| `apps/web/src/auth/AuthProvider.tsx`, `context.ts` | Expose `guidedSale` from the settings it already reads. |
| `apps/web/src/pos/RetailPos.tsx` | ~20 lines: a lazy panel when the mode is not off; after a completed sale, a lazily imported recorder. |
| `apps/web/src/guided-sale/*` | New: panel, summary, owner desk, coaching view. |
| `apps/web/src/App.tsx` | One lazy desk entry, hidden unless enabled or the device experiment flag is on. |

## 8. Speed

**Flag off (default)** — the existing sale path must not change:

- no extra database query: the settings come from the read AuthProvider already does at sign-in;
- no extra render: the panel is `React.lazy` and not mounted; the recorder is a dynamic import that
  is never loaded;
- bundle: only the setting keys, the record schema (the ledger must know the op), the mode helper
  and the small draft store load with the till; the step texts, rules, matching, summary, owner
  screen and coaching report are imported from `@dawa/core/guided-sale` by lazy chunks only.
  Measured with `vite build` against the branch base: main chunk +3.3 kB (+1.4 kB gzip), app shell
  chunk +2.4 kB (+1.0 kB gzip); lazy, loaded only when switched on: counter panel 9.7 kB, shared
  rules/matching 8.2 kB, owner screen 24.9 kB, recorder 0.4 kB.

**Flag on** —

- panel open: one small query for NDA-registered product ids per catalogue version; the product
  index is built once per catalogue version when the first condition is picked (budget < 40 ms on
  20,000 products, measured about 13 ms); rule matching then uses that index (budget < 10 ms,
  measured about 3 ms). Both are in `pnpm test:perf`;
- checkout: the guide adds nothing before `sale.completed`; the record op is dispatched after it,
  not awaited by the UI;
- coaching report: owner screen only, never on the sale path; reads ops by index for the date range.

The review checks these claims (§10).

## 9. Privacy and safety

- No audio, no photos, no patient identifiers in the guide record, no free text.
- No guessing of a client's wealth or ability to pay.
- Margins and costs only in the coaching report, only for `costs.view`.
- The guide never blocks or changes a sale; prescription-only suggestions need a pharmacist.
- Danger signs → refer; product suggestions are hidden once a danger sign is ticked.
- Seed content is labelled TEST ONLY and carries no doses.

## 10. Test plan

- **Core unit tests**: settings parsing and defaults; mode resolution (always/taper/light/off, taper
  boundary, unknown user → default); rule schema and seed pack (every seed rule has a UCG source,
  TEST ONLY flag, no digits followed by a dose unit); generic matching against NDA normal form;
  suggestion filter (in stock, NDA number for medicines, inactive and expired excluded, Rx flag);
  record builder (step states, caps, no PII fields); op validation and permission; coaching report on
  a seeded ledger (skipped steps, OTC/Rx mix, team comparison, same-generic alternatives, costs
  hidden without `costs.view`).
- **Existing suites**: core (710 tests at branch point), web unit tests, typecheck, lint, format.
- **Condition search tests**: empty search lists all; name and part-word matches; complaint
  ranking; British/American spellings meet; filler words ignored; an old own rule without
  complaints still reads; combining conditions gives repeated lines once; a product is suggested
  once across conditions.
- **Web tests**: panel renders nothing when off; one step at a time starting at Greet; the search
  at Ask; later steps follow the picked conditions or ask for one; referral hides suggestions;
  light mode has no steps.
- **Review (after Ed has seen it)**: Opus at extra-high effort, three parts — (1) this plan against
  the conversation, (2) the code against this plan, correctness and repo conventions, including the
  UCG citations and the NDA link, (3) speed, flag off and on.

## 11. Open questions for Ed

1. Step order: now greet, ask, recommend, add-on, counsel, follow-up, close (close = payment, last).
   Does that match how your counter works?
2. Taper length: 100 days as in the recording, or another number? Light mode after, never off — ok?
3. Which Uganda dispensing guideline should the counselling step cite?
4. Should the counselling summary print on the receipt printer, or stay on screen to be read out?
5. Follow-up: only advice ("come back if…") for now, or a reminder to the patient later (needs
   consent and the patient record)?
6. Should the coaching report be visible to the dispenser themselves (their own numbers only)?
7. Who may mark a rule reviewed: owner only, or any pharmacist?

## 12. Later (not in v1)

- Record referrals of customers who bought nothing (needs an op not tied to a sale).
- Consented, opt-in audio notes (explicit patient consent, retention limits, DPPA review) — only
  if Ed decides to pursue it.
- Rules authored with AI help in the back office, always reviewed by a pharmacist before use
  (PLAN §9 already allows AI for authoring, never at the counter).
- Patient follow-up reminders through the patient record and notifications, with consent.

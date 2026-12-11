# Counter Guide: a sales-process guide at the till (proposal, v2)

> **Status:** Proposal for owner review. Nothing here is built or wired into the app.
> **Working name:** Counter Guide. Rename freely.
> **Source:** six recordings of a conversation between the product owner and a pharmacy practitioner (full transcript supplied in chat). v2 replaces v1, which was written from the first recording only.
> **Prototype:** [`prototype.html`](prototype.html). Open it in any browser. It is self-contained, uses the real "quiet glass" tokens from `apps/web/src/ui/ds.css`, and has Counter, Owner settings and Insights screens.
> **Builds on:** PLAN §9 (assisted dispensing, guideline packs), §4.3 (counter), §8 (alerts), §14 (commercial model), ADR-024 (patients and consent).

---

## 1. The idea in one paragraph

Dispensers lose sales, and give worse care, by skipping small steps: greeting, asking about history, recommending properly, offering the item that goes with the treatment, explaining, and asking the customer back. Counter Guide sits inside the till as a light checklist. It shows which step the sale is at, suggests the right products from reviewed rules (not from a live AI), helps the dispenser explain the treatment to the patient, and makes the follow-up and referral ask a one-tap habit. It also learns, from the pharmacy's own sales counts, where money and care are being missed, and tells the owner. The owner switches it on or off and sets how loud it is for each person.

## 2. What the recordings said, and what we decided

| # | What was said | Decision |
|---|---|---|
| 1 | A sales process: greet, possible diagnosis, recommendation, medical history, close, **upsell**, get more business, follow up and referral | Six steps: **Greet, Ask, Recommend, Upsell, Explain & close, Follow-up** (§4). "Absorbed" in the rough transcript was "upsold". |
| 1 | An embedded checklist, per user, perhaps off after about 100 days. The practitioner: keep it on all the time, as a guide | **Never turns itself off. It gets quieter** (Full, Compact, Quiet). The owner decides (§6). |
| 1 | History in, recommendation out. Malaria gives Coartem, then a blood supplement against anaemia | Condition and answers drive **Recommend** and **Upsell** from rules (§5). |
| 1 | Few conditions, repeated daily: malaria, flu, stomach ache, typhoid | Launch with a small pack of the commonest conditions. |
| 1 | Rules from guidelines, "not scary AI" | Deterministic rules engine, as PLAN §9.2 already decides. |
| 1 | Owner activates or deactivates the feature | Pharmacy switch plus a mode per person (§6). |
| 1 | "Ideally it can learn" | **Pattern learning from the shop's own sales** (§7). Simple counts, no AI model. |
| 2 | Learn what you usually recommend and what you never do. Include stock and margin. Example: you always offer one paracetamol brand, but a higher-margin equivalent sits unused. Different handling for "asking for a product" visits. Wanted: a more profitable salesperson who is still good for the patient. Useful to high-end clients whose teams must perform | **Opportunities report for the owner** and a **margin-aware ordering of equivalents** (same medicine, same strength), owner-controlled, never for prescriptions, margin never shown to staff (§7). A **visit type** chip handles "asking for a product" (§4). |
| 3 | Study real patients in the pilot to tune speed | **Optional step timing** with staff told, no audio (§9). The pilot is the evidence source. |
| 3 | Record the patient conversation and analyse it | **Not built. Covert recording is not acceptable**, and consent, privacy and regulatory risk are high (§11). The benefit is covered by step timing, summaries and checklists. |
| 4 | Profile clients as high-end or low-end by cues and recommend by wallet | **Not built as described.** Instead the same medicine is shown at **Value, Standard and Premium** prices and the customer chooses (§5.3). Nothing is inferred or stored about anyone's wealth. |
| 5 | After the conversation, a summary to say to the patient: empathy, why this treatment, how soon they will feel better, side effects | **Explain & close step** is a talk-track, printable and shareable (§4.5). |
| 6 | Sell it as an add-on to a basic pharmacy system. Worry: staff learn in 100 days and leave. Counter: they become dependent | **Separate add-on module** under the existing licence model (§12). Keeping it always on supports the second view. |

## 3. Principles

1. **Never slows the queue.** No extra keystroke is required. Each step is at most one tap or key.
2. **Never blocks a sale** for a sales reason. Only existing patient-safety blocks (PLAN §4.4) can stop one.
3. **Helps the customer first.** An upsell appears only if a reviewed rule says it helps. "No upsell needed" is a valid, shown outcome.
4. **Rules, not AI, at the counter.** Every suggestion states why and cites its pack. The same answers always give the same advice, which is what makes it auditable and defensible in a medical setting.
5. **Owner in control.** Off by default for new pharmacies.
6. **No covert data collection, no judging customers.** See §11.
7. **Offline-first.** Runs on the device, like the rest of Dawa.
8. **Original, quiet look.** It uses the existing design system.

## 4. The sales journey

| # | Step | What the dispenser does | Auto-ticks when |
|---|---|---|---|
| 1 | **Greet** | Welcome the customer. A suggested line is shown. | Manual (tap or `N`) |
| 2 | **Ask** | Choose the **visit type** (has symptoms, asking for a product, has a prescription), then the condition, then 2 to 4 answer chips: age group, danger signs, test result, pregnancy, cough. | A condition is chosen |
| 3 | **Recommend** | The right treatment from the answers, with price, stock, a one-line reason and **price options** for the same medicine. | A recommended item is in the cart |
| 4 | **Upsell** | Items that help this customer, at most three. "Not needed" teaches the system. | An upsell is accepted, or all dismissed |
| 5 | **Explain & close** | A short patient summary to say aloud (§4.5). Tick each point. Print or share it. | All points ticked |
| 6 | **Follow-up** | Optional: check-in call in 3 days, return reminder, "refer a friend" line on the receipt. | A follow-up is saved |

Taking payment is the close itself. Steps never gate it.

### 4.1 Layout (see the prototype)

- **Stepper** across the top: six pills with ticks, current step highlighted, skipped steps dashed (not a failure mark).
- **Left:** product search (unchanged, always focused), then the **current step card** with only what that step needs.
- **Right:** the existing cart. In Compact and Quiet modes a **Suggested** tray sits under it.
- **Keys:** `1`–`6` jump, `N` marks done and moves on, `Enter` adds the top search result, `F8` takes payment. All existing shortcuts stay.

### 4.2 Upsells work without the Ask step

Suggestions are also **triggered by the cart**. If a dispenser who ignores the guide adds an antimalarial, the tray still offers the blood supplement. This keeps the benefit alive in Quiet mode.

### 4.3 Red flags and clinical referral

Danger signs (for example convulsions, cannot drink, blood in stool) show a red banner: "refer to a clinic now", with a **Log referral** button. The sale is still allowed, because the pharmacist's judgement governs. This is clinical referral, separate from "ask a friend to refer".

### 4.4 Payment-time nudge

If no follow-up is set, one line appears above Take payment: "No follow-up set. Set it now / Skip and pay". Once per sale, owner-controllable (Soft or Off), never blocking.

### 4.5 Explain & close: the patient summary

From recording 5. After the conversation the dispenser says, in their own words, five short things, each from the pack:

| Part | Example (sample content) |
|---|---|
| Empathy | "I understand the fever and aches are miserable. This treatment works well." |
| Why | "Your test is positive, so this medicine treats the malaria itself." |
| When you feel better | "Most people feel better within 1 to 2 days. Finish every tablet." |
| Side effects | "Mild nausea or dizziness can happen. Take it with food or milk." |
| Come back if | "Fever continues after 3 days, or you vomit the tablets." |

It prints under the dose label (PLAN §9.6) or goes through the phone's share sheet, with no paid messaging service. This helps weaker dispensers sound like the sharp ones in recording 5.

## 5. Recommendations: the rules engine

### 5.1 How it decides

```
inputs:  visit type, condition, answers, cart contents, stock
         │
         ▼
counter pack (signed, versioned, pharmacist-reviewed)
         │   when <answers> then recommend <generic> [reason, cite]
         │   when <cart has X> then offer <upsell> [reason, cite]
         │   when <danger sign> then refer
         ▼
resolve to real products: in stock, FEFO batch, current price,
equivalents at each price point; out of stock → same-use alternative
         ▼
UI: Recommend, Upsell, Suggested tray. Every row has a reason and the pack label.
```

- **Example (sample only).** Malaria and a positive test, adult: recommend the first-line antimalarial and paracetamol. Upsell iron and folic acid ("helps prevent anaemia") and repellent. **Not tested:** recommend the rapid test first. **Negative test:** no antimalarial.
- Rules reference **generics and classes**, not brands. Each shop's own products are matched when shown, using the product and ingredient tables PLAN §9.9 adds.
- Out-of-stock items are never promoted. The engine shows the alternative with the same use.
- "Not needed" taps are logged per rule, and rules ignored almost every time are reviewed (as PLAN §9.5 does for alert fatigue).

### 5.2 What this reuses from PLAN §9

| Already planned | Reused for |
|---|---|
| Guideline pack format, signing, review, test cases (§9.3, §9.8) | New pack kind `counter`. Same authoring tool and review gate. |
| Patient panel: age, weight, pregnancy (§9.4) | The Ask step shares these answers. Nothing is asked twice. |
| Dose suggestion and label printing (§9.4, §9.6) | Explain & close links to it. Counter Guide never calculates doses. |
| Per-user mode and per-drug settings (§9.7) | Same settings screen, extended with §6. |
| `cds_events` audit log (§9.9) | Extended with suggestion shown, accepted, dismissed. |

### 5.3 Price options instead of profiling customers

Recording 4 proposed judging whether a customer is "high-end" or "low-end" from cues and recommending to their wallet. The practitioner in the conversation also objected, on affordability grounds. **We do not infer or store anything about a customer's income.** It would be unfair, error-prone, and a reputational risk if staff or customers discovered it.

The legitimate need underneath is real: some customers want a premium brand and some need the cheapest option. So for any recommended medicine that has equivalents (same ingredient, strength and form), the card shows **Value, Standard and Premium** chips with prices. The customer chooses, and the dispenser can say "there are three price options, all the same medicine".

### 5.4 Content scope and safety

- **Launch pack:** malaria and fever, cold and flu, stomach ache, diarrhoea. Typhoid, cough, UTI, wounds follow.
- **Do not invent clinical content.** The prototype's rules and talk-track lines are **labelled Sample**. Real content comes from the Uganda Clinical Guidelines and the owner's references, reviewed by a pharmacist (PLAN §9.3).
- Sales intent never overrides safety. The checks in §9.5 (contraindication, pregnancy, allergy, interaction) run on every suggested item.
- Prescription-only items are only suggested where the pharmacy's own compliance settings allow it.

## 6. Modes, owner control and the "100 days" question

| Mode | What the person sees | Intended for |
|---|---|---|
| **Full** | Stepper plus a guidance card per step | New staff |
| **Compact** | Slim stepper (one tap ticks a step), condition chips, Suggested tray | Experienced staff |
| **Quiet** | No stepper. Cart-triggered suggestions only | Pharmacists, power users |
| **Off** | Today's till, unchanged | Anyone the owner chooses |

- **Owner settings (prototype tab):** master switch, step toggles, payment nudge, learn-from-sales, margin preference, step timing, mode per person, active packs, licence status, and a plain-language "Not in this feature, by design" list.
- **On the 100-day idea.** The practitioner is right that the steps matter all the time, and you are right that they become habit. So the guide never switches itself off. After about 100 sales with most steps done, the owner is **offered** a step-down to Compact for that person.
- Who gets which mode is a permission: `counter_guide.manage` (owner, pharmacist).

## 7. Learning from the shop's own sales (recording 2)

"Learn" here means **counting**, on the device, with no AI model and nothing leaving the shop:

- **Attach rates:** how often a blood supplement follows malaria treatment, ORS follows diarrhoea, and so on, against the pack's expectation.
- **Mix:** prescription versus over-the-counter share, and how "asking for a product" visits convert.
- **Stock that never gets offered:** equivalents in stock with zero offers.
- **Margin-aware ordering** (owner setting, off by default). Among clinically equivalent products, the better-margin one can be listed first. Margins are visible to the owner only, never to staff, and never applied to prescription items. This is how "a more profitable salesperson who is still good for the patient" works without changing the clinical recommendation.
- Surfaces: an **Opportunities** report for the owner, and a small "Shop pattern" tip at the Upsell step (for example "iron is offered in about 1 of 5 malaria sales here").

## 8. Follow-up and referral

- **Check-in call (3 days)** and **return reminder (when the course ends)** become items in the existing Alerts engine (PLAN §8).
- **Needs a phone number and the customer's agreement.** "Customer agreed to be contacted" is mandatory before saving, following the DPPA consent model in ADR-024. No number, no reminder.
- **Referral ask** adds "Refer a friend" to the receipt footer. Any reward is an owner decision (§13).
- Follow-ups sync like all other data (LAN or cloud).

## 9. Owner insights and the pilot

For coaching, not surveillance (prototype tab "Insights"):
- share of sales with five or more steps done, and **where steps get missed**
- upsells offered versus accepted, and average basket for guided versus unguided sales
- follow-ups set and customers who came back
- per-person step completion
- **Opportunities** (§7)
- **Time per step** (optional): recording 3 wants to see how fast dispensing really is. With the setting on and staff told, the system records seconds per step. The pilot can then tune the flow to real counter speed. The target is under 30 seconds added to an average sale. **No audio is ever recorded.**

All numbers in the prototype are illustrative.

## 10. Performance (a hard requirement)

| Budget | Target |
|---|---|
| Add-to-cart latency with the guide on | No measurable change (within the existing POS budgets in `docs/perf`) |
| Suggestion computation | ≤ 10 ms: an in-memory lookup of a compiled pack plus an already-indexed stock read |
| Guide render after a tap | ≤ 1 frame (16 ms). Only the guide subtree re-renders. |
| Bundle cost | Lazy-loaded after the POS is interactive. Zero bytes when switched off. |
| Startup | Pack compiled once in idle time, off the main thread. No database read in the keystroke path. |
| Learning | Counts are updated incrementally when a sale completes, never recomputed at the counter. |
| Logging | Step and suggestion events are written asynchronously with the sale, in the existing local event pattern. |

The e2e performance spec gets a case that runs the same sale with the guide on and off and fails if the difference exceeds the budget.

## 11. Decisions we are not taking, and why

| Proposal in the recordings | Why not | What we do instead |
|---|---|---|
| **Record customers' conversations** (and, jokingly, without telling them) | Covert recording is unacceptable. Health conversations are special personal data under the Data Protection and Privacy Act, consent would be needed and may be refused, the regulator's view is unknown (PLAN §9.8 already lists NDHPA treatment as **[VALIDATE]**), and discovery would damage trust in the product. Audio analysis is also a black box, which the practitioner flagged. | Step timing, talk-track and checklists. If audio is ever revisited, it needs a legal opinion, visible signage, explicit opt-in, and a separate proposal. |
| **Profile customers' wealth** | Unfair, error-prone, reputationally risky, and against affordability of care. | Customer-chosen price options (§5.3). |
| **Live AI at the counter** | Cannot be audited. Weak at arithmetic and safety. | Reviewed rules. AI may help draft rules behind the scenes (PLAN §9.2). |

"Eye-catching and novel" (recording 3) is still reachable honestly: a guide that makes a weak dispenser sound like a strong one, and shows an owner exactly where money and care are lost, is novel enough.

## 12. Commercial model (recording 6)

- **Counter Guide is a separate add-on module**, switched on by an entitlement in the signed licence file (PLAN §14.4). The basic till, stock and receiving work without it.
- It suits both offers: included in a one-time licence tier, or an extra monthly line. Pricing is for the owner.
- **The retention worry.** Staff might learn the steps in 100 days and stop paying. The answer is not lock-in. The value that stays is the part staff cannot memorise: the reviewed rule packs and updates, the owner's Opportunities report, and follow-up reminders and learning from the shop's own data. Quiet mode keeps the guide present at low cost to attention.

## 13. Data model (additive)

```
counter_guide_settings(pharmacy_id, enabled, nudge, learn, margin_pref, step_timing, step_down_offer, stages_json)
counter_guide_user(user_id, mode[full|compact|quiet|off])
counter_pack(id, version, status, signed_by, hash)                 -- same signing as guideline_packs
counter_rule(id, pack_id, kind[recommend|upsell|redflag|explain], when_json, then_json, reason, cite)
counter_session(sale_id, user_id, visit_type, condition, answers_json, pack_version)
counter_step(sale_id, step, state[done|auto|skipped], at, seconds?)
counter_suggestion(sale_id, rule_id, product_id, tier?, shown_at, action[added|dismissed|ignored])
product_equivalence(product_id, group_id, tier[value|standard|premium])
follow_up(id, sale_id, patient_id?, phone, consent, kind[call|return|referral], due_at, status)
```

All local-first, synced through the existing event log. Phone numbers follow ADR-024. Nothing stores a customer's wealth or any audio.

## 14. Risks and guardrails

| Risk | Guardrail |
|---|---|
| Pushing unneeded items | Reviewed rules only, three or fewer upsells, "No upsell needed" shown, dismissals tracked and reviewed. |
| Margin bias over patient benefit | Applies only among clinically equivalent products, owner-only, off by default, never for prescriptions, recommendation itself unchanged. |
| Clinical errors in content | Pharmacist review gate, test cases per pack, citations, "Sample" badge until reviewed. |
| Slowing the counter | §10 budgets, no blocking, one-tap steps, Quiet mode. |
| Staff feeling watched | Owner-only insights framed as coaching, step timing opt-in with staff told. |
| Privacy | No audio. Consent before storing a follow-up contact. Data stays on the device unless the owner chooses a sync option. |
| Alert fatigue | One payment nudge per sale, owner can turn it off. |

## 15. Open questions for you

1. **Steps.** Are the six steps right? Should "close" be its own step, or stay as taking payment?
2. **Referral.** Both clinical referral and "bring a friend" are in. Is that right, and should a referral carry a reward (discount or points)?
3. **Test before treat.** Should the guide push a malaria rapid test when none is recorded? It is good practice and a sale, but your pharmacist must approve it.
4. **Margin ordering.** Do you want it at all? It is off by default and owner-only.
5. **Price options.** Are Value, Standard and Premium the right labels, and should the owner define which products sit in each tier?
6. **Who writes the rules?** You or a partner pharmacist from the UCG, or do we draft for review?
7. **First conditions.** Malaria, flu, stomach ache, diarrhoea are in. Add typhoid, and which others?
8. **Staff view.** Should dispensers see their own completion stats?
9. **Languages.** Greeting and talk-track in Luganda and other local languages?
10. **Pilot.** Are you happy to measure step timing at the pilot site, with staff told, to tune the flow?
11. **Recording.** Please confirm we drop audio recording (§11). If you still want it explored, it needs its own legal review first.

## 16. Phases

| Phase | Scope |
|---|---|
| **A. Foundation** | Settings, modes, stepper, step logging, licence entitlement, pack format and a test-only sample pack. Off by default. |
| **B. Intelligence** | Rules engine, Ask step, Recommend with price options, Upsell, cart-triggered tray, first reviewed pack. |
| **C. Explain and retain** | Explain & close talk-track and print/share, follow-up reminders, referral line, payment nudge. |
| **D. Learn** | Counts, Opportunities report, step timing, margin-aware ordering, step-down offers. |

Each phase ships behind the feature switch and gets its own ADR (ADR-028 onward) before any code touches the POS.

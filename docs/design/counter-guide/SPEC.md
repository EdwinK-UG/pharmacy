# Counter Guide: a sales-process guide at the till (proposal)

> **Status:** Proposal for owner review. Nothing here is built or wired into the app.
> **Working name:** Counter Guide. Rename freely.
> **Source:** one conversation between the product owner and a pharmacy practitioner (transcript supplied in chat).
> **Prototype:** [`prototype.html`](prototype.html). Open it in any browser. It is self-contained, uses the
> real "quiet glass" tokens from `apps/web/src/ui/ds.css`, and has Counter, Owner settings and Insights screens.
> **Builds on:** PLAN §9 (assisted dispensing and guideline packs), §4.3 (counter interaction), §8 (alerts), ADR-024 (patients and consent).

---

## 1. The idea in one paragraph

Dispensers lose sales, and give worse care, by skipping small steps: greeting, asking about symptoms and
history, recommending properly, offering the item that goes with the treatment, explaining, and
asking the customer back. Counter Guide sits inside the till as a light checklist. It shows which step the
sale is at, suggests the right products from reviewed rules (not from a live AI), and makes the
follow-up and referral ask a one-tap habit. The owner switches it on or off, and sets how loud it is for each person.

## 2. What the transcript said, and what we decided

| What was said | Decision |
|---|---|
| "A sales process" with steps from greeting to follow-up and referral | Six steps: **Greet, Ask, Recommend, Add-ons, Counsel, Follow-up** (§4). |
| "A checklist embedded in the point of sale" | A slim stepper above the till. It never blocks a sale (§4.4). |
| Medical history in, recommendation out. Example: malaria gives Coartem, then a blood supplement for anaemia | Condition and answers drive **recommend** and **add-on** suggestions from rules (§5). |
| Few conditions, repeated daily: malaria, flu, stomach ache, typhoid | Launch with a small pack of the commonest conditions, not a huge database (§5.3). |
| "Rules built from guidelines, not scary AI" | Deterministic rules engine. Same input, same output. AI only helps draft rules behind the scenes, as PLAN §9.2 already decides. |
| Owner can activate or deactivate it | Pharmacy-level switch, plus a mode per person (§6). |
| Turn it off for a person after about 100 days? vs. keep it on all the time | **Resolved: never turns itself off. It gets quieter.** Full, then Compact, then Quiet. The owner decides (§6). |

**Gaps I filled in** (please confirm in §12): the exact step list, "test before treat" for malaria, the
referral meaning, the follow-up reminders, and the owner insights. The transcript's word "absorbed" is
unclear; I read it as "closed the sale and counselled".

## 3. Principles

1. **Never slows the queue.** Zero extra keystrokes are required. Each step is at most one tap or key.
2. **Never blocks a sale** for a sales reason. Only the existing patient-safety blocks (PLAN §4.4) can stop a sale.
3. **Helps the customer first.** An add-on appears only if a reviewed rule says it helps. "No add-on needed" is a valid, shown outcome.
4. **Rules, not AI, at the counter.** Every suggestion can say why and cites its pack.
5. **Owner in control.** Off by default for new pharmacies until the owner enables it.
6. **Offline-first.** Runs entirely on the device, like the rest of Dawa.
7. **Original, quiet look.** It uses the existing design system. It adds no new visual language.

## 4. The sales journey (six steps)

| # | Step | What the dispenser does | Auto-ticks when |
|---|---|---|---|
| 1 | **Greet** | Welcome the customer. A suggested line is shown. | Manual (one tap or `N`) |
| 2 | **Ask** | Pick the condition chip, then 2 to 4 quick answer chips (age group, danger signs, test result, pregnancy, cough). | A condition is chosen |
| 3 | **Recommend** | The right treatment from the answers, with price, stock and a one-line reason. | A recommended item is in the cart |
| 4 | **Add-ons** | Items that help this customer, at most two or three. "Not needed" teaches the system. | An add-on is accepted, or all dismissed |
| 5 | **Counsel** | Tick the counselling points explained (how to take it, what to watch). Links to the dose label in PLAN §9.6. | All points ticked |
| 6 | **Follow-up** | Optional: check-in call in 3 days, return reminder, "refer a friend" line on the receipt. | A follow-up is saved |

### 4.1 Layout (see the prototype)

- **Stepper** across the top of the till: six pills with a tick, current step highlighted. Skipped steps show a dashed circle, not a failure.
- **Left column:** product search (unchanged, always focused), then the **current step card** with only what that step needs.
- **Right column:** the existing cart. In Compact and Quiet modes a **Suggested** tray sits under it.
- **Keys:** `1`–`6` jump to a step, `N` marks done and moves on, `Enter` adds the top search result, `F8` takes payment. All existing shortcuts stay.

### 4.2 Add-ons work without the Ask step

Suggestions are also **triggered by the cart**. If a dispenser who ignores the guide adds an antimalarial,
the Suggested tray still offers the blood supplement. This is what keeps the benefit alive in Quiet mode.

### 4.3 Red flags and referral

If the answers show danger signs (for example convulsions, cannot drink, blood in stool), a red banner says
"refer to a clinic now". A **Log referral** button records it. The sale is still allowed, as the
pharmacist's judgement governs. This is clinical referral and is separate from "ask a friend to refer".

### 4.4 Payment-time nudge

If follow-up is not set, one line appears above Take payment: "No follow-up set. Set it now / Skip and pay".
It appears once per sale, is owner-controllable (Soft or Off), and never blocks payment.

## 5. Recommendations: the rules engine

### 5.1 How it decides

```
inputs:  condition, age group, danger signs, test result, pregnancy, cough… + cart contents + stock
         │
         ▼
guideline "counter pack" (signed, versioned, pharmacist-reviewed)
         │   rules: when <answers> then recommend <generic/product class> [because <reason>, cite <source>]
         │          when <cart has X> then offer <add-on> [because …]
         ▼
resolve to real products: in stock, FEFO batch, current price; out of stock → same-use alternative
         │
         ▼
UI: Recommend list, Add-on list, Suggested tray; every row has "why" and the pack label
```

- **Example (sample only).** Malaria and a positive test, adult: recommend the first-line antimalarial and
  paracetamol. Offer iron and folic acid ("helps prevent anaemia") and repellent. **Not tested:** recommend the
  rapid test first ("confirm before treating"). **Negative test:** no antimalarial.
- Rules reference **generics and classes**, not brands. Each pharmacy's own products are matched at the
  moment of display, using the same product and ingredient tables PLAN §9.9 adds.
- Out-of-stock items are never promoted. The engine offers the alternative with the same use.
- "Not needed" taps are logged per rule. Rules ignored almost every time are reviewed, as PLAN §9.5 does for alert fatigue.

### 5.2 What this reuses from PLAN §9

| Already planned | Reused for |
|---|---|
| Guideline pack format, signing, review, test cases (§9.3, §9.8) | New pack kind `counter`. Same authoring tool and review gate. |
| Patient panel: age, weight, pregnancy (§9.4) | The Ask step shares these answers, so nothing is asked twice. |
| Dose suggestion, Enter to accept, label printing (§9.4, §9.6) | The Counsel step links to it. Counter Guide never calculates doses. |
| Per-user mode and per-drug settings (§9.7) | Same settings screen, extended with the modes in §6. |
| `cds_events` audit log (§9.9) | Extended with suggestion shown, accepted and dismissed. |

### 5.3 Content scope and safety

- **Launch pack:** malaria and fever, cold and flu, stomach ache, diarrhoea. Typhoid, cough, UTI, wounds and others follow.
- **Do not invent clinical content.** The prototype's rules are **labelled SAMPLE** and are placeholders. Real rules
  come from the Uganda Clinical Guidelines and the owner's references, and are reviewed by a pharmacist before release (PLAN §9.3).
- Sales intent never overrides safety: contraindication, pregnancy, allergy and interaction checks from §9.5 run on every suggested item.
- Prescription-only items are only suggested where the pharmacy's own compliance settings allow selling them.

## 6. Modes, owner control and the "100 days" question

| Mode | What the person sees | Intended for |
|---|---|---|
| **Full** | Stepper plus a guidance card per step, with the suggested greeting and counselling points | New staff |
| **Compact** | Slim stepper (one tap ticks a step), condition chips, Suggested tray | Experienced staff |
| **Quiet** | No stepper. Cart-triggered suggestions only | Pharmacists, power users |
| **Off** | Today's till, unchanged | Anyone the owner chooses |

- **Owner settings (prototype tab):** master switch, step toggles, payment nudge (Soft/Off), mode per person, and which pack is active.
- **On the 100-day idea.** The practitioner is right that the steps matter all the time. You are right that
  they become habit. So the guide never switches itself off. After about 100 sales with most steps done,
  the owner can be **offered** a step-down to Compact for that person. That keeps the habit prompt while
  freeing screen space. The owner always decides.
- Who gets which mode is a permission: `counter_guide.manage` (owner, pharmacist).

## 7. Follow-up and referral

- **Check-in call (3 days)** and **return reminder (when the course ends)** become items in the existing Alerts engine (PLAN §8), shown on the due day.
- **Needs a phone number and the customer's agreement.** The checkbox "Customer agreed to be contacted" is mandatory
  before saving. This follows the DPPA consent model in ADR-024. No number, no reminder.
- **Referral ask** adds "Refer a friend" to the receipt footer. Whether to attach a reward is an owner decision (§12).
- Follow-ups sync like all other data (LAN or cloud), so another till or phone can see them.

## 8. Owner insights (prototype tab "Insights")

For coaching, not surveillance:
- share of sales with five or more steps done, and **where steps get missed** (follow-up is usually weakest)
- add-ons offered versus accepted, and average basket for guided versus unguided sales
- follow-ups set and customers who came back
- per-person step completion

All numbers in the prototype are illustrative. These reports would sit in the violet Reports area.

## 9. Performance (a hard requirement)

| Budget | Target |
|---|---|
| Add-to-cart latency with the guide on | No measurable change (within the existing POS budgets in `docs/perf`) |
| Suggestion computation | ≤ 10 ms. It is an in-memory lookup of a compiled pack plus an already-indexed stock read. |
| Guide render after a tap | ≤ 1 frame (16 ms). Only the guide subtree re-renders. |
| Bundle cost | Lazy-loaded chunk after the POS is interactive. Zero bytes when the feature is off. |
| Startup | Pack compiled once at load, in idle time, off the main thread. No database read in the keystroke path. |
| Logging | Step and suggestion events are written asynchronously with the sale, in the same local transaction pattern as other events. |

The e2e performance spec gets a case that runs the same sale with the guide on and off and fails if the difference exceeds the budget.

## 10. Data model (additive)

```
counter_guide_settings(pharmacy_id, enabled, nudge, step_down_offer, stages_json)
counter_guide_user(user_id, mode[full|compact|quiet|off])
counter_pack(id, version, status, signed_by, hash)                 -- same signing as guideline_packs
counter_rule(id, pack_id, kind[recommend|addon|redflag|counsel], when_json, then_json, reason, cite)
counter_session(sale_id, user_id, condition, answers_json, pack_version)
counter_step(sale_id, step, state[done|auto|skipped], at)
counter_suggestion(sale_id, rule_id, product_id, shown_at, action[added|dismissed|ignored])
follow_up(id, sale_id, patient_id?, phone, consent, kind[call|return|referral], due_at, status)
```

All tables are local-first and sync with the existing event log. Customer phone numbers follow the patient privacy rules (ADR-024).

## 11. Risks and guardrails

| Risk | Guardrail |
|---|---|
| Pushing unnecessary items | Add-ons only from reviewed rules, capped at three, "No add-on needed" shown, dismissals tracked and reviewed. |
| Clinical errors in content | Pharmacist review gate, test-case suite per pack, citations, a "Sample" badge until reviewed. |
| Slowing the counter | §9 budgets, no blocking, one-tap steps, Quiet mode. |
| Staff feeling watched | Insights are coaching tools, owner-only, and show behaviour, not blame. |
| Privacy | Consent before storing a follow-up contact. Customer data never leaves the device without the owner's chosen sync. |
| Alert fatigue | One payment nudge per sale. Owner can turn it off. |

## 12. Open questions for you

1. **Step list.** Are the six steps right? Should "Absorb/Close" be a separate step from Counsel?
2. **Referral.** Do you mean *clinical* referral (send to a clinic), *customer* referral (bring a friend), or both? The prototype does both.
3. **Test before treat.** Should the guide push a malaria rapid test when none is recorded? It is good practice and a sale, but needs your pharmacist's approval.
4. **Reward for referrals.** Do you want an owner-set discount or points? It touches pricing and the loyalty plans.
5. **Who writes the rules?** Do you or a partner pharmacist author the first pack from the UCG, or should we draft it for review?
6. **Typhoid and other conditions.** Which five to ten conditions should the first release cover?
7. **Brand names.** Should rules show brand names the pharmacy stocks (for example Coartem) beside the generic?
8. **Staff view.** Should dispensers see their own completion stats, or only the owner?
9. **Languages.** Should greeting and counselling lines come in Luganda and other local languages?

## 13. Phases

| Phase | Scope |
|---|---|
| **A. Foundation** | Settings, modes, stepper, step logging, pack format and a test-only sample pack. Switch off by default. |
| **B. Intelligence** | Rules engine, Ask step, Recommend and Add-ons, cart-triggered tray. First reviewed pack. |
| **C. Retention** | Follow-up reminders, referral line on the receipt, payment nudge. |
| **D. Insights** | Owner reports, step-down offers, rule review by dismissal rate. |

Each phase ships behind the feature switch and has its own ADR (ADR-028 onward) before any code touches the POS.

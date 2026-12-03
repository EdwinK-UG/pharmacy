# Pilot extras: features pulled forward from Phase 2

The product owner wants these features available at the pilot so they can try them. None of
them depend on the real supplier invoices. Recorded 2026-11-28. Status: **planned, not
started**.

## Features and dependencies

| Feature                                                                                       | Depends on                                               | Notes for the pilot                                                                                                      |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Stock taking**: daily cycle counts, several phones counting at once, blind counts (PLAN §7) | Products and batches (M04)                               | Multi-phone counting needs the LAN hub, so build that first                                                              |
| **Multi-till / LAN hub** (PLAN §3.4 `lan-hub`)                                                | Core ledger (M03)                                        | The main PC acts as hub for phones and a second till, with no internet                                                   |
| **Prescription Book, Classified Drugs Book, controlled-drug register** (PLAN §4.4, §4.6)      | POS (M05)                                                | Off by default, per standing decisions. Switch them on to try them                                                       |
| **Assisted dispensing** (PLAN §9)                                                             | POS (M05), plus **product-owner documents and sign-off** | Build the engine first with a clearly marked _TEST ONLY_ sample pack. Real rules come only from reviewed guideline packs |
| **Adverse-reaction reporting and recalls** (pharmacovigilance)                                | Sales with batches (M05)                                 | The export needs the NDA reporting format                                                                                |
| **Forecasting and reorder suggestions** (PLAN §8.3)                                           | Sales history                                            | Poor on day one unless past sales are imported (Excel, an old system, stock cards)                                       |
| **SMS alerts**                                                                                | An SMS provider account                                  | Interface exists (M08). Needs a provider choice and sender-name registration                                             |

Estimated **5–7 extra milestones**.

## Hosting the real web app on Cloudflare (after Fix PRs A and B are merged)

**Status (2026-12-01): built as milestone H1.** Owner steps: [docs/hosting/CLOUDFLARE.md](hosting/CLOUDFLARE.md); design: [ADR-016](adr/016-cloudflare-hosting-and-test-licence.md). The "TEST: NOT FOR SALE" stamp reads `TEST — NOT FOR SALE`.

This is the real app, not a separate demo. It runs on the product owner's **existing
Cloudflare account** as a separate **Cloudflare Pages** project connected to the private
GitHub repo:

- **Preview deployments:** every pull request automatically gets its own preview URL, so
  the owner can try any change before it is merged.
- **Staging:** the **`dev/phase-1`** branch auto-deploys to a staging URL (a Pages project has
  only one production branch, and the default branch `claude/nice-rubin-dz8yqk` is production,
  below). It is built with a **test** licence key and has a "Load sample data" button. Prints
  are stamped `TEST — NOT FOR SALE`, so the owner can test selling without issuing real
  licences. _(Deviation from the first draft of this note, which put staging on the default
  branch; see ADR-016. The branch names are configurable.)_
- **Production:** the **default branch**, built with the **real** vendor public key. This is
  what subscription customers will open later. Their data stays in their browser or desktop. Cloud sync
  and backup (Cloudflare Workers + Durable Objects, PLAN §3.4) is Phase 3.
- **Access control:** optionally protect staging and previews with Cloudflare Access (free
  tier), invited emails only.
- **Owner does:** the Cloudflare dashboard clicks (Workers & Pages → Create → Pages →
  Connect to Git, build command, environment variables), using exact steps from a short
  doc. Agents never receive Cloudflare credentials.

## Distribution & activation (proposed 2026-11-28, pending owner decisions)

- **Download page** on the marketing site (`dawatill.app/download`, Cloudflare Pages project `dawatill-site`, `apps/site`):
  - The Windows installer and update files are hosted in **Cloudflare R2**. Pages has a
    25 MB per-file limit, and the private repo's GitHub Releases are not public.
  - The page links "Use in browser" (the PWA) and "Download for Windows".
  - Keep a USB copy as an offline fallback for site visits.
- **One generic installer for everyone.** The verified licence carries the pharmacy identity
  plus its brand pack (logo, colours), so the app brands itself after activation, with no
  per-pharmacy builds. Full white-label builds (own app name and icon) stay an "Own it"
  premium option.
- **Licence delivery:**
  - The vendor issues a licence per pharmacy and shares it as a short **licence code / QR**
    (WhatsApp, SMS or printed).
  - **Online activation service:** a small Cloudflare Worker + D1, pulled forward from
    Phase 3. The owner enters the code, the app sends its device public key, the Worker
    signs the activation and returns the licence. This is one step, with seat limits
    enforced centrally.
  - **Offline fallback:** the existing code-exchange flow (the vendor signs with the CLI on
    the vendor's laptop).
  - The vendor signing key lives only in Worker secrets and on an offline backup, never in
    the repo.
- **Auto-updates:** Tauri updater (signed) served from R2. The PWA updates itself.
- **Code signing** before wide rollout, to avoid SmartScreen warnings: an OV certificate, or
  a cheaper cloud signing service.
- **Brand decided:** **DawaTill**. **`dawatill.app` is registered and live** (production web app,
  2026-12-03). `dawatill.com` is not registered yet. `dawatill.app` is the **marketing site**
  (what it does, a demo video, Download, the activation-request form, privacy). The POS web app
  moves to **`app.dawatill.app`** (docs/hosting/CLOUDFLARE.md, "Marketing site and app.dawatill.app").
  The installer is hosted on R2 at a download address such as `downloads.dawatill.app`.

## Free trial & sales demo (proposed 2026-11-28)

- **Trial licence type** (`type: "trial"`):
  - Full features on 1 device, valid for 7 days by default (configurable, e.g. 14).
  - Issued **automatically by the activation service** when someone enters pharmacy name,
    phone number and NDA licence number (optional) in the app.
  - Anti-abuse: one trial per phone number and per device fingerprint, enforced centrally.
- **During the trial:** a small "Trial: N days left" banner. Receipts and labels carry a
  discreet "Trial version" footer.
- **Clock protection:** the app remembers the latest time it has seen (it already has the
  HLC) and refuses to treat a backwards-set PC clock as "still in trial".
- **Trial end:** the same rule as a lapsed subscription. Read-only, sales blocked,
  **export and backup always work**, and data is never held hostage. A "Buy / Subscribe"
  screen shows how to pay.
- **Converting keeps all data:** the vendor issues the real licence for the same pharmacy;
  the app swaps the licence in place. The verified identity replaces the self-declared
  trial name.
- **Sales demo** (showing the app before any install): the staging site with "Load sample
  data", on the vendor's laptop or phone.

## Small carry-overs

- From the Fix PR B review (NIT): `RetailPos.tsx` ~l.1240, on a successful retry of the
  shift check, also call `restoreDraft(view)`, so a saved draft cart is restored after a
  failed first shift read.

- From the cold-start fix review (#19, SHOULD): the mount-time draft restore can bring back an
  old draft after a sale if the mount reload is still running. Fix with a cartTouchedRef, or by
  re-reading the draft row at restore time, plus a test. NITs: a RetailPos regression test for
  the loadPosView race; the alerts "Run now" button is a no-op until the first pass is released.

## Printing follow-ups (product owner, 2026-11-28)

- **Larger dispensing label.** 50×30 mm is too small for a full dispensing label. Add a
  **75×50 mm** label layout (also 70×40 mm if cheap) and make 60×40 mm the minimum
  recommended size. UK-style dispensing labels are about 70×35 mm. Include room for
  pictograms later.
- **Full dosing instructions on the 75×50 mm label.** Show:
  - the dose and form ("Take 1 tablet")
  - frequency **plus a morning / midday / evening / night time grid** with ticked boxes, for
    low-literacy patients
  - duration ("for 5 days"), plus "complete the course" where relevant
  - food timing ("after meals")
  - maximum dose in 24 hours, where relevant
  - route and special instructions (shake well, dissolve, do not crush)
  - an optional second-language line (Luganda first) and pictograms later

  The shorthand gets food and time-of-day codes, e.g. `1x3x5 pc` = after meals. The exact
  codes are to be agreed with the product owner. When assisted dispensing is on, the
  accepted guideline dose fills these fields. Translations and pictogram meanings must be
  reviewed by the product owner, and no clinical text is invented.

- **Direct TSPL output for label printers** (e.g. Xprinter XP-365B). Today labels print via
  the Windows driver (HTML fallback). Raw ESC/POS suits receipts only.

## Documents needed from the product owner

Put them in `docs/references/`.

1. Uganda Clinical Guidelines (the edition in use)
2. Prescribing and dispensing guidelines to follow
3. Documents describing the desired checkout and dispensing process
4. The first ~30 priority drugs (or the planner proposes a list from the EMHSLU)
5. A drug-interaction reference the product owner trusts and may use commercially
6. The NDA adverse-reaction reporting form or format
7. Optional: the Prescription Book and Classified Drugs Book formats Titanium uses
8. Past sales and stock records from Titanium, for forecasting
9. SMS provider choice (email works without one)

## Open decisions

- **Option A:** one bigger pilot build before the first visit.
- **Option B** (recommended): visit 1 with Phase 1 (sell, receive, collect the 40 invoices and
  60 pack photos), then visit 2 a few weeks later with these extras. Forecasting then has
  real sales data.

## Who builds them

Superseded: the original note proposed the Antigravity agent. From M07 the project uses
`docs/CLAUDE_WORKFLOW.md`: Sonnet 5.5 (high) implements and Opus 5.5 (high) reviews.

## Parallel-start candidates (safe before M14 finishes)

These are self-contained packages with little overlap with M13/M14, so they can be built in
parallel:

- `@dawa/forecast`: pure TypeScript engine (method selection, stock-out correction,
  expiry-capped reorder quantities) with tests on the demo dataset
- `@dawa/cds`: assisted-dispensing engine, guideline-pack schema, the TEST-ONLY sample pack
  and its test-suite runner (no UI integration yet)

Everything else (stock taking, LAN hub, compliance books, pharmacovigilance, POS
integration) waits until M14 is merged, to avoid conflicting edits in the POS, ledger and
sync code.

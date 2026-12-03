# Implementation brief (paste this to the implementing agent)

You are the **implementing engineer** for an offline-first pharmacy POS and management system for
Uganda. A separate agent wrote the plan and will **review your work**. The product owner is a
pharmacist, and they relay messages between you and the reviewer. Work autonomously. When
something is unclear, choose the sensible default, record it, and keep going.

---

## 1. Where everything is

- **Repository:** `EdwinK-UG/pharmacy` on GitHub.
- **Source of truth:** `docs/PLAN.md`. **Read all of it before writing any code.** Read these
  sections twice: §3 (architecture), §4 (POS), §5 (invoice ingestion), §10 (wholesale), §14
  (licensing), §15 (roadmap) and §16 (engineering rules and reviewer checklist).
- **Pilot site configuration:** `docs/pilot/titanium-family-medicare.md`.
- **Source documents** (clinical guidelines and other documents the product owner supplies):
  `docs/references/`. This folder is currently empty.
- **Plan branch:** `claude/nice-rubin-dz8yqk` holds the plan and is currently the repo's default
  branch.
- **Your branches:**
  - If your environment assigns you a branch, use it.
  - Otherwise create `dev/phase-1` from `claude/nice-rubin-dz8yqk` and make one branch per
    milestone from it (e.g. `dev/m02-core-ledger`).
  - Open **one PR per milestone** into `dev/phase-1`, or into whatever base the product owner
    names.
  - **Do not merge your own PRs.** Leave them for review.
- **Repository visibility.** The repository is **private**. Even so:
  - **Never commit** real invoices, pack photos, customer or patient data, signing keys, licence
    private keys, API keys or passwords.
  - Real fixtures go in `data/fixtures-private/`, which is git-ignored (§6 below).
  - Signing keys are kept outside the repo.

## 2. What you are building (one paragraph)

An **offline-first** POS and inventory system for Ugandan community pharmacies and drug shops.
It is **retail-first, with a wholesale mode**.

- **Shells:** one React/TypeScript codebase runs as an installable PWA and inside a Tauri 2
  desktop shell (Windows first).
- **Database:** SQLite on every device, holding an **append-only, hash-chained op log** with
  projections built from it.
- **Selling:** an extremely fast keyboard and scanner POS with automatic FEFO batch selection.
- **Receiving:** stock arrives through a "digital tick" check of supplier invoices, read from PDF,
  CSV or photos with offline OCR.
- **Alerts:** expiry and stock alerts.
- **Compliance:** regulatory books generated from sales.
- **Licensing:** a signed licence bound to the pharmacy's identity, with white-label branding.

Later phases add assisted dispensing from clinical guidelines, forecasting, LAN and cloud sync,
EFRIS and mobile money.

## 3. Your assignment: Phase 0 + Phase 1 ("pilot build")

The goal is a **working, branded build** for the pilot, **Titanium Family Medicare Limited**.
It is legally a wholesale pharmacy, but it operates **mostly retail from one premises with one
stock pool**, and it has **no TIN**. The product owner will take this build to the pilot and use
it to collect real supplier invoices and pack photos.

Deliver these milestones in order, one PR each. Every PR must meet §5 (definition of done).

| #   | Milestone                     | Key contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | PLAN refs        |
| --- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| M00 | **Kick-off doc**              | Write `docs/IMPLEMENTATION.md`: your understanding, milestone breakdown with estimates, risks, and the questions you defaulted. ADR template in `docs/adr/`.                                                                                                                                                                                                                                                                                                                                                                                                      | all              |
| M01 | **Scaffold & CI**             | pnpm + Turborepo monorepo per §3.5. TypeScript strict, ESLint and Prettier, Vitest, Playwright. GitHub Actions: lint, typecheck, test and build on every PR. A **Windows Tauri build job** (`windows-latest`) producing an installer artifact.                                                                                                                                                                                                                                                                                                                    | §3.3, §3.5       |
| M02 | **Spikes (Phase 0)**          | (a) SQLite-WASM (OPFS SAH-pool, in a worker) and Tauri native SQLite behind one Kysely interface. (b) Search index benchmark on 20k synthetic products. (c) PaddleOCR (ONNX) running offline in the browser on synthetic or public sample invoices. Each spike ends with an ADR and measured numbers.                                                                                                                                                                                                                                                             | §3.3, §4.1, §5.4 |
| M03 | **Core ledger**               | ULID, HLC, the `Op` type, hash chain, command bus, projections updated in the same transaction, "rebuild projections" tool, integrity check. Integer UGX money helpers, unit-of-measure maths in base units, FEFO selection. Heavy unit tests.                                                                                                                                                                                                                                                                                                                    | §3.4, §3.6, §16  |
| M04 | **Catalogue**                 | Generics, products, units, barcodes, suppliers, locations, regulatory class. Seed import scripts (INN list and dosage forms; EMHSLU/NDA register importer stubs). Quick-add product. **Demo data generator**: 2,000 products and 2 years of sales.                                                                                                                                                                                                                                                                                                                | §3.6, §6 (seed)  |
| M05 | **Retail POS**                | Worker search index (synonyms, typos, ranking). Keyboard flows and shortcuts. HID scanner detection; GS1 DataMatrix parsing with zxing-wasm. Parked carts, unit cycling, dosage shorthand `1x3x5`. Tender with UGX notes, change, rounding and split payments. Background ESC/POS printing with browser-print fallback. Shifts and Z-report. Voids, refunds and discounts with PIN. Hard safety blocks. **Meet the §4.1 targets.**                                                                                                                                | §4               |
| M06 | **Receiving**                 | GRN smart grid; CSV/XLSX mapping wizard remembered per supplier; digital-PDF (T0) table extraction; **invoice photo capture with first-pass T1 OCR as an assistant**; product matching with learned aliases; arithmetic, duplicate, short-expiry and price-change checks; markup-based price suggestions; posting creates batches and movements. **Data capture kit:** consented export of invoice and pack images plus the verified JSON into `data/fixtures-private/`.                                                                                          | §5               |
| M07 | **Wholesale desk essentials** | Licence profiles, with the pilot = `wholesale_and_retail` and a single pool. B2B customer accounts with all IDs optional (licence number optional, **TIN optional**). Price lists with quantity breaks. Wholesale invoice and delivery note with **batch and expiry on every line**. Credit sales, receivables and credit-limit mode. Returns to quarantine. **Owner-controlled settings** `wholesale.buyerLicenceCheck` (per class: require/warn/off) and `wholesale.signedOrder` (require/follow_up/off), **all default `off`**. Retail POS is the home screen. | §10              |
| M08 | **Alerts & notifications**    | Expiry rules (global, category, product); stock rules (fixed quantity in any unit, category default; days-of-cover arrives later with forecasting). In-app notification centre. **Email via the client's own SMTP**, with immediate/digest preferences and quiet hours. Deduplication. Offline outbox.                                                                                                                                                                                                                                                            | §8.1, §8.2       |
| M09 | **Labels & receipts**         | Dispensing label template (pharmacy name and address always; TIN only if set) with shorthand-generated instructions. Receipt template. 80 mm receipt and 50×30 / 60×40 mm label layouts.                                                                                                                                                                                                                                                                                                                                                                          | §4.5, §9.6       |
| M10 | **Users, roles & audit**      | Roles per §2.1, PIN switching, pharmacist-on-duty, permission checks in the command layer, and an audit viewer generated from ops.                                                                                                                                                                                                                                                                                                                                                                                                                                | §2.1, §13        |
| M11 | **Licensing & branding**      | Ed25519 licence file per §14.4 (TIN nullable). CLI to issue and sign licences offline. Licence verification in the core; identity fields on all documents come only from the verified licence. Brand pack (logo, colours, names) applied through CSS tokens. **CI job producing a branded Windows installer** from a brand pack. Tampering is detected and blocks sales, but **export always works**.                                                                                                                                                             | §14              |
| M12 | **Backup & restore**          | Encrypted `.dawabak` file backup (Argon2id + AES-GCM, recovery key). Google Drive backup with the `drive.file` scope. Restore on a fresh install, verified by DB hash comparison in an E2E test.                                                                                                                                                                                                                                                                                                                                                                  | §3.4             |
| M13 | **Reports**                   | Z-report, sales and gross profit (batch cost), stock valuation, expiry value-at-risk, receivables ageing. Excel and PDF export.                                                                                                                                                                                                                                                                                                                                                                                                                                   | §11.4            |
| M14 | **Pilot hardening**           | Performance CI on the 20k database, kill-the-process crash test, installer signing placeholder, `docs/pilot/RUNBOOK.md` (install, first-run setup for Titanium, printer setup, backup setup, troubleshooting), and a demo script.                                                                                                                                                                                                                                                                                                                                 | §16              |

**Out of scope for this assignment** (do not build yet, but don't block it architecturally):

- assisted dispensing and guideline packs (§9)
- forecasting (§8.3)
- LAN hub and cloud sync
- EFRIS and mobile money APIs
- SMS
- stock-taking module (§7)
- pack-photo onboarding (§6)
- local VLM

Design interfaces so these plug in later. For example, `SyncTransport` exists with only `local`
and `file` implemented, and `Extractor` exists with T0 and T1.

## 4. Non-negotiables (the reviewer will check these first)

1. **Offline-first.** Every Phase 1 feature works with the network disabled.
2. **Ledger.** Stock comes only from movements, and nothing writes a quantity column directly.
   Every mutation is a typed command that emits a hash-chained op. Projections can be rebuilt
   and give identical results.
3. **Money and quantities.** Money is an integer UGX and quantities are integer base units. No
   floating-point money anywhere.
4. **FEFO.** The earliest-expiring sellable batch is chosen automatically. Expired, recalled and
   quarantined batches are **always** blocked.
5. **No required tax or government identifiers.** The TIN is optional everywhere. Nothing is sent
   to any government system unless the owner enables that integration. EFRIS is not built in this
   phase. (PLAN §3.1, principle 6)
6. **Compliance is opt-in, and we are not the regulator.**
   - Every regulatory rule is an owner setting, **`off` by default**: class restrictions, Rx
     required, pharmacist on duty, Prescription Book, Classified Drugs Book, controlled
     register, buyer-licence checks, signed orders and separate premises.
   - With a rule off, there is no prompt and **nothing is recorded**.
   - Override logging exists only if `compliance.logOverrides` is on (default off).
   - Rule logic lives in **rule packs** with citations, never in UI code. Settings decide whether
     each rule runs (`off` / `warn` / `block`).
   - The only built-in blocks are expired, recalled and quarantined stock.
   - Business records (sales, voids, refunds, discounts, price changes in the op ledger) are
     **not** compliance logs. Keep them. (PLAN §3.1, principle 6; §4.4)
7. **No runtime third-party services** in core features. Open-source libraries are fine: pin
   their versions, check their licences, and record any non-trivial dependency in an ADR.
8. **No invented clinical content.** No doses, contraindications or interactions in this phase.
9. **Performance.** Search returns in under 50 ms at p95 and a scan adds a line in under 100 ms,
   on the 20k-product database, with CI measuring it.
10. **Crash safety.** SQLite runs in WAL mode. A sale counts as complete only after the commit,
    and an in-progress cart survives a restart.
11. **Privacy.** Patient and customer fields are optional, backups are encrypted, and real data is
    never committed.

## 5. Definition of done (every PR)

- Code, tests (unit, plus E2E for user flows) and docs are updated, and CI is green.
- The PR description has:
  - **What and why**
  - **PLAN refs**
  - **Screenshots or GIF** for UI changes
  - **How to test** (exact commands)
  - **Measured numbers** where §4.1 applies
  - **Deviations from the plan**, with a link to the ADR
  - **Open questions/defaults chosen**
- Use small, focused commits with clear messages.
- If you deviate from `docs/PLAN.md`, write an ADR (`docs/adr/NNN-title.md`) explaining why.
  Never silently diverge.

## 6. Data & fixtures

- **Synthetic and demo data:** commit generators, not large generated files.
- **Public sample invoices** (for the OCR spike): only use ones you are allowed to redistribute,
  and record the source.
- **Real pilot data:** goes in `data/fixtures-private/`, which must be listed in `.gitignore`.
  The data capture kit writes there. The evaluation harness reads from there when it is present
  and skips gracefully when it is absent.

## 7. Pilot-specific setup (seed this as a first-run profile)

```yaml
tenant:
  legalName: 'TITANIUM FAMILY MEDICARE LIMITED'
  tradingName: 'Titanium Family Medicare'
  premisesLicenceNo: 'NDA/PRE/WHP/0020'
  address: 'Masanafu, Sentema Road, Kampala'
  tin: null # client chose not to provide; must not be required
licenceProfile: wholesale_and_retail
stock:
  separateWholesalePool: false # one premises, one stock
ui:
  homeScreen: retail_pos
wholesale:
  buyerLicenceCheck: { classA: off, classB: off, classC2: off, pom: off, otc: off }
  signedOrder: off
compliance: # all regulatory rules are owner opt-in (PLAN §4.4)
  preset: off # "Compliance mode" preset available in settings
  logOverrides: false # no compliance logging unless the owner asks
brand:
  logo: null # text logo until the owner supplies the file
```

## 8. Environment notes

- Develop on Linux or macOS. **Windows installers are built by GitHub Actions**, because the
  product owner has no Windows machine.
- Target hardware is a 4 GB RAM Windows 10 PC, cheap Android phones (Chrome), 80 mm ESC/POS
  thermal printers and USB HID barcode scanners. Use mocks or emulators where you lack the
  hardware, and document any manual hardware tests left for the pilot.
- Time zone `Africa/Kampala`. Dates display as dd/mm/yyyy and expiries as MM/YYYY. English UI,
  with an i18n framework from the start.

## 9. Communication

- Keep a running `docs/QUESTIONS.md` with each question, the default you chose, and its status.
  Don't stop work to wait for answers.
- At the end of each milestone, post a short status in the PR covering what works, what doesn't,
  what's next, and any risks.
- The reviewer will respond through the product owner with findings. Fix them in follow-up
  commits on the same PR.

**Start with M00.** Read the whole plan, then write `docs/IMPLEMENTATION.md` and open it as your
first PR.

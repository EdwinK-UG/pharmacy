# ADR-010: Licensing, activation and white-label branding

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M11 (Licensing & branding)
- **PLAN references:** §14.1–14.4, §16 rule 10, §3.1 principle 6; REVIEW_GUIDE §2 (licensing);
  `docs/QUESTIONS.md` Q11, Q14, Q39, Q45–Q53

## Context

Until M11 the pharmacy's identity came from a build-time `brand/*.json` (a stand-in), nothing
checked a licence, and a stolen copy could print any identity. PLAN §14 asks for an Ed25519-signed
licence bound to the pharmacy's legal identity, device activation with a seat limit, anti-resale
traceability, white-label brand packs, and rules for what a lapsed or tampered licence may do.

## Decision

1. **The licence file** (`@dawa/licensing`, `licence.ts`) follows PLAN §14.4, plus `v`, `revision`,
   `kid` (signing-key id), `showAttribution` (Q14) and a strict schema (unknown fields are refused).
   It is signed over `"dawa-licence-v1\n" + canonicalJson(file without sig)`. The domain prefix
   keeps a licence signature from being replayed as an activation signature. TIN is `string | null`.
2. **Verification lives in the core.** `CommandBus` takes a required `LicenceEnforcement`
   (`LicencePolicy` or the explicit `'unenforced'` used only by unit tests and offline tools; a web
   test scans the app source for it). Every `dispatch` re-verifies the stored licence file
   (cached by file text) and applies `evaluateLicence`. The UI only reads the result.
   The licence is stored as the ledger op `licence.installed` (raw file) and a `licence_state`
   projection. Editing the projection row changes nothing the app believes: it is verified from the
   raw file every time, so an edit is `tampered`, and deleting the row is `unlicensed`.
3. **Lapse rules** (one function, `status.ts`; REVIEW_GUIDE §2):
   perpetual + maintenance ended → **sales keep working**, only updates and content packs stop;
   subscription past `validUntil` → 30 days of grace (sales continue), then **read-only** (every
   write refused except installing a licence, the EULA, own PIN change, closing a shift/duty and
   alert/outbox upkeep); an edited, damaged, untrusted-key or over-seat licence → `invalid`
   (**sales blocked**); no licence, or a device that the licence does not list (or lists with a
   different key) → sales blocked. Sales = `sale.completed` and `wholesale.invoice_issued`.
   **Export never goes through the bus**, so no state can block it.
4. **Identity only from the licence.** `apps/web/src/tenant.ts` now returns the verified licence
   identity or the unmistakable `UNLICENSED COPY` placeholder. Brand packs have no identity
   fields (`parseBrandPack` rejects a `tenant` block).
5. **Device activation** (`activation.ts`). Each install has an Ed25519 device key pair (browser
   storage in Phase 1; OS keystore/TPM is a Phase 3 hardening step, and the device KEY, not the
   fingerprint, is the binding: a changed fingerprint is only informational). The offline flow is
   a signed request code `DAWA-REQ-…` → vendor `dawa-licence sign-activation` (checks the device
   signature and seats) → re-signed licence (`DAWA-LIC-…` code or file) → install. The same
   `activateDevice` function will run in the Phase 3 online service.
6. **Issuer CLI** (`dawa-licence`: keygen, issue, verify, sign-activation, remove-device, renew,
   update-details). `update-details` verifies the current licence with the signing key and re-issues
   it at the next revision with the requested premises licence number, address or TIN.
   `keygen` refuses to write a secret key inside a git working tree. Secret keys are read from a
   file or `DAWA_LICENCE_SECRET_KEY`; the repository holds none. Tests, E2E and PR installer builds
   use ephemeral keys (Q11). `packages/licensing/testdata/vectors.json` holds only public data (a
   public key, a signed licence, an edited copy) from a key that was thrown away.
7. **Rust layer** (`apps/desktop/src-tauri/src/licence.rs`): an independent `ed25519-dalek`
   `verify_strict` over the same canonical JSON (proven byte-identical by the shared vectors) and
   the **trust roots compiled into the binary** (`DAWA_LICENCE_PUBKEYS`). In the desktop app the web
   layer takes its trusted keys from Rust, so a modified web bundle cannot add a signer of its own;
   it also asks Rust to re-verify and downgrades to `invalid` on disagreement.
8. **Brand packs** are look and wording; colours become CSS custom properties applied at runtime
   (`--brand-primary-*`, mapped onto Tailwind's `teal-*` theme). `brandPackHash` pins `id`,
   `appName`, `shortName` into the licence (info only: clients may restyle freely).
9. **Branded installer CI** (`desktop-windows.yml`): matrix over packs, trusted public keys and the
   client's licence id baked in, pack validated, installer name checked, artifact per brand.
10. **EULA** click-through is the op `eula.accepted` (version, text hash, licence id, name). The
    core refuses sales until the current version is accepted. The text is a placeholder marked
    `[DRAFT — LEGAL REVIEW REQUIRED]`.
11. **Watermark.** Every export carries the licence id and a derived tag (`exportMetadata`,
    `makeWatermark`, `pdfInfoWatermark`); M12 backups and M13 PDFs use the same helpers.
    Even an unverified (tampered) licence's claimed id is recorded, marked `verified: false`.

12. **Recovery and export safety (review round 1).** A pharmacy with users but no usable licence
    gets a recovery screen inside the sign-in (owner-only install; Q55): the bootstrap identity is
    never used once a user exists. The data export needs `data.export` (owner by default) once the
    ledger has users, and credential hashes are redacted from op payloads (Q54).

## Amendment 2026-12-02 (S1): attribution is on by default

Owner decision (relayed): every client build shows "Powered by DawaTill · dawatill.app" by default.
Whether removal is ever offered (for example as a paid option) is open; only the vendor can turn it
off, per licence. So `showAttribution` (Q14) is still honoured: the app and the receipt layout hide
the credit only when the verified licence says `false`. No licence, an invalid licence, and every
test or demo build always show it. The vendor CLI warns on `--no-attribution`. Licence schema and
cryptography are unchanged.

## Consequences and known limits

- A determined cracker can patch the web bundle; layers 1–4 of PLAN §14.3 (identity binding,
  seats, update channel, watermark) matter more than this check. No obfuscation is attempted.
- **Clock rewind.** Winding the PC clock back delays a subscription lapse. A floor from the newest
  op's timestamp was rejected: a clock once set far forward by mistake would then lock a
  pharmacy out for good. The skew is shown to the owner; the online monthly refresh (Phase 3) is
  the real control. Perpetual licences are unaffected (sales never depend on dates).
- The first installation needs one vendor round trip (request code → licence). The pilot owner
  can pre-issue and sign the device in one step with the CLI.
- Seat re-activation allowance per year ("N self-service re-activations") is not counted until the
  Phase 3 service; the CLI issuer simply refuses when all seats are used.
- PWA fingerprints are weak (browser facts). The key binding and the identity binding do the work.

## Update: the computer's own id in the desktop fingerprint

- In the desktop app the device key lives in the computer's credential store, and the fingerprint
  also holds a hash of the computer's own id (Windows `MachineGuid`, Linux `/etc/machine-id`; the
  raw id never leaves the shell, `machine.rs`). At start-up and at every licence refresh the app
  compares it with the fingerprint the licence lists for this device. A mismatch is a warning on
  the licence banner, not a block: sales go on, and sending the activation request code again
  records the new fingerprint. A licence set up before this change lists browser facts alone; those
  still match. A browser is not checked (its facts change with the screen).

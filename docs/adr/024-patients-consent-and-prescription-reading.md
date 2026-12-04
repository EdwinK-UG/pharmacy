# ADR-024: Patients, consent, access log, erasure, and contacting a patient

- **Status:** Accepted (patients, consent, contact: PT1 part A). Prescription reading (part B) is
  added to this ADR by its own PR.
- **Date:** 2026-12-04
- **Milestone:** PT1
- **PLAN references:** §1.3 (DPPA 2019, Prescription Book s.13(4)(b), retention s.21), §3.4 (ledger),
  §4.3 (customer optional), §4.6 (Prescription Book), §11.3 (retention), §13 (privacy), ADR-009
  (roles), ADR-011 (backups), ADR-012 (exports), ADR-022 (cloud reading)

## Context

Retail pharmacies keep a client list: who they are, how to reach them, what they are allergic to,
what they take long term, what they bought. The wholesale `customers` table (M07) is for business
accounts and stays as it is. A retail client is different in one way that matters: their **health
details are "special personal data" under the Data Protection and Privacy Act, 2019** (PLAN §1.3).
That needs consent, access by permission, a record of who looked, export, and erasure on request,
in a system whose ledger is **append-only and hash-chained** (PLAN §3.4), which is the hard part.

## Decision

### 1. A patient is a ledger entity, not a table the screen writes to

Five ops (`packages/core/src/ops.ts`), all through the command bus, all in the audit trail:

| Op | Who may | Notes |
|---|---|---|
| `patient.upserted` | **creating** a patient with name and phone only: `patients.lookup`; every change to an existing patient, and anything beyond name and phone: `patients.edit` | Per-field last-writer-wins like `customer.upserted`. Phone is stored **E.164** (`+256…`); the payload schema refuses anything else. |
| `patient.consent_recorded` | `patients.edit` | One consent per op: `records`, `contact`, `cloud_reading`. Who is the op's actor, when is `recordedAt`, how is verbal / written / on screen. |
| `patient.accessed` | `patients.view` | Written **before** health details or purchase history are shown. No values. |
| `patient.contacted` | `patients.lookup` | Channel, template id, time. **Never the message.** Refused without the contact consent. |
| `patient.erased` | `patients.erase` | See §6. |

Projections: `patients` (one row, three consent flags each with who and when), `patient_contacts`,
and `sales.patient_id` (migration 9). Rebuilding the projections from the ops gives the same rows.

### 2. Permissions (PLAN §2.1; Q98)

| | lookup | view | edit | erase |
|---|---|---|---|---|
| Owner | yes | yes | yes | yes |
| Pharmacist | yes | yes | yes | by approval (owner PIN) |
| Dispenser, Cashier | yes | | | |
| Others | | | | |

- `patients.lookup` is **find a patient and add a new one by name and phone, nothing else**. It cannot
  change an existing patient, not even the name or the number (the next WhatsApp or SMS would go to
  someone else): a create carries `createdAt`, the command layer refuses `createdAt` on an existing
  patient, and any other `patient.upserted` needs `patients.edit`. The screen shows the name and phone
  read-only to lookup users. The brief asked for `patients.view` and
  `patients.edit`; the cashier's "view-limited to name and phone" needs a permission of its own, or
  one flag would give a cashier the health details. So there are two more: `patients.lookup` and
  `patients.erase`.
- Reads do not pass through the command bus, so each reader in `patient-queries.ts` checks the
  permission itself. `searchPatients` selects no health column. `openPatientDetails` and
  `openPatientHistory` dispatch `patient.accessed` first; if that fails (no permission, erased
  record) nothing is read.
- The screen is keyed to the signed-in person, so opened health details never survive a PIN switch
  or a lock (an e2e test caught this the first time).

### 3. Consent

Three separate, opt-in consents, none implied by another:

1. **Keep my records.** Required to save health fields (allergies, drug-class tags, long-term
   conditions, notes). Enforced in the command layer (`patient-guards.ts`), not only in the form.
   Name, phone, sex, date of birth and address can be saved without it. **Withdrawing it clears the
   four health fields** (allergies, drug-class tags, conditions, notes) in the projection, in the same
   step and deterministically on replay, because processing special data has to stop when consent is
   withdrawn. The earlier ops still hold the old values; **erasure removes that history too** (§6), and
   the screen says so when the consent is withdrawn.
2. **Contact me by WhatsApp or SMS.** The buttons exist only with it; the bus refuses
   `patient.contacted` without it, and without a number.
3. **Read my prescriptions with the online reader.** Recorded here; used by part B.

Each is given or withdrawn on its own, with who and when. The wording the pharmacist reads out or
shows is in `docs/pilot/PATIENT_PRIVACY_NOTICE.md` (draft, needs legal review).

### 4. Contacting a patient: the staff's own phone, nothing from our servers

"WhatsApp" opens `https://wa.me/<digits>?text=…`; "SMS" opens `sms:<number>?body=…`, in the staff
member's own app, with an editable text from three stock templates (refill due, prescription ready,
general). No paid API, no credits, no server of ours in the path. On the desktop app WhatsApp goes
through the shell's opener (the capability gains exactly `https://wa.me/*`); SMS needs a phone and is
not offered there. The templates name **no medicine and no condition** (a shared phone is read by
others; a test fails if one does). We log "contacted via X by user at time", not the text.

### 5. Search, history and the Sell screen

`patients.name_search` (lower case) and `patients.phone_search` (the last nine digits) have BINARY
indexes. Search runs the **fast arms first**, as index range scans with `GLOB 'x*'` (`GLOB` is case
sensitive, so it can use them; its special characters are made literal): the start of the name, the
start of the phone number. Only if those do not fill the list does it run the slower arms: a later
word in the name, and the END of a number (a scan). A test proves the plan uses the indexes
(`EXPLAIN QUERY PLAN`) and searches 20,000 patients in Node; **a Playwright test measures it in the
browser build** (SQLite WASM on OPFS) with the main thread throttled 4x. On Sell, F2 searches as
you type and can add a patient by name and phone without leaving the till. A picked patient is linked
as `sale.completed.patientId` (**not** copied into `customerId`, which until now held a typed label:
the name no longer lands in the sales record). Purchase history reads `sales.patient_id`.

### 6. Erasure on request in an append-only ledger

The one hard rule of the ledger is that ops are never edited. Personal data in an op payload makes
that rule collide with the DPPA. The decision, kept as small as possible:

- `patient.erased` anonymises the `patients` row (name becomes "Erased patient"; phone, address,
  date of birth, health fields and consents are cleared; `active = 0`) and deletes the contact log
  rows.
- It also **replaces the payload of every earlier `patient.upserted` op of that patient** with an
  empty-field placeholder of the same type (so a rebuild replays without special cases). The op's
  stored `hash` is **not** touched. The erase op lists each scrubbed op with the sha256 of the
  placeholder (`scrubbedOps`), and **that op is itself hash-chained**.
- The integrity check verifies a scrubbed op by chain link plus that recorded digest, the same shape
  as credentials restored from a backup (ADR-011 §4). The list of ops that can be checked this way
  is separate from the backup one (`SCRUBBABLE_OP_TYPES`, only `patient.upserted`; the backup list
  stays credentials only), and only a chained `patient.erased` op can vouch for them. Putting
  personal data back into a scrubbed op is detected as a hash mismatch (tested).
- Replaying the erase (rebuild, or an erase arriving from another device alongside the original ops)
  re-applies the scrub, so every copy converges to the scrubbed state.
- Sales stay (business records, PLAN §3.1). They keep pointing at the anonymised row. **Legally
  required Prescription Book / prescription entries are kept** for the retention period
  (PLAN §1.3 s.13(5), s.21; §11.3), and pseudonymised after it. Part B stores prescriptions and
  honours this; part A has none to keep.
- `patient.accessed` and `patient.contacted` payloads hold no personal data, so they stay as the
  record that the person was once here.
- Needs `patients.erase` (owner; a pharmacist with the owner's PIN). The screen asks for the typed
  word ERASE and a reason.
- **Erasures survive a restore.** A restore replaces the whole database, so a backup made before an
  erasure would bring the person back. Before it replaces the data, the restore reads the ids of the
  patients this PC has erased (ids only, no personal data) and writes them in the **same transaction
  as the restore record** (`pending_erasures`). After the restore record is appended it dispatches
  `patient.erased` again for each one that is live in the restored data, as the system principal
  (the one op besides backup and alert upkeep it may issue), then empties the table; an interrupted
  restore finishes this in `repairRestoreRecords`. The restore screen lists the patients it erased
  again by their short reference (never a name). Tested: back up, erase, restore the old backup, and
  the patient is still erased with no personal data in the ops. An erasure made on **another**
  computer cannot be known by this one (see the sync requirement below), and **backup files made
  before an erasure still hold the data** until the owner deletes them (`[VALIDATE]` with the owner
  and counsel: how long old backups may be kept).
- **Scrubbed bytes must not linger on disk.** `PRAGMA secure_delete = ON` is part of the required
  pragmas in every SQLite build (WASM, native desktop, Node), so freed pages are zeroed, and an erasure
  folds the log into the file (`wal_checkpoint(TRUNCATE)`; the browser's rollback journal has no log
  to fold). Cost: deletes and updates write a little more; accepted.
- **The verifier trusts an erase only for its own patient's `patient.upserted` ops.** A `patient.erased`
  that names a sale, a stock op, or another patient's op is ignored for those ops: they keep their
  full content-hash check, and the projection never rewrites them. A forged erase on the path that
  skips the guard (rebuild, restore, a future sync) therefore cannot scrub or excuse anything but the
  erased patient's own personal data (tested).
- **Requirement for Phase 2 sync (ADR-025).** The erase lists only the `patient.upserted` ops the
  erasing device holds, and the guard recomputes that list from its own ledger. When ops arrive from
  another device, sync **must**: (a) scrub on arrival any `patient.upserted` for a patient that is
  already erased (the projection already ignores its data, but the payload would otherwise keep the
  personal data), including when the erase arrives before the original ops; (b) extend the verifier
  rule above to the arrival path so that a scrubbed op still verifies by link plus digest; and (c)
  carry erasures to every device (ids only). This ADR does not implement that; it is specified here for
  the sync design.
- **Requirement for Phase 2 sync: clearing on consent withdrawal is not per-field versioned.**
  Withdrawing "keep my records" nulls the four health fields in the projection without writing their
  per-field last-writer-wins stamps, so a later `patient.upserted` from another device that was made
  before the withdrawal (older HLC) could, under per-field LWW, win and put a value back. On one
  device the command layer refuses it (no consent). The sync design must stamp the four fields when a
  withdrawal clears them (or make the withdrawal win over any older health write) and test the
  conflict. Not fixed here.
- **System principal and erasure.** The system principal may issue `patient.erased` only for a patient
  listed in `pending_erasures` (owed by a restore); the command layer refuses it otherwise. A carried
  erasure that cannot be applied does not stop the restore or the owner proving the backup key: the
  restore finishes with a warning, the erasure stays owed, and the next restore step retries it.
- A scrubbed op is verified by chain link and payload digest only, so its header fields (actor, time,
  approver) are not covered by a content hash. That is the same limitation as credentials restored from
  a backup (ADR-011 §4). Recording a digest of each scrubbed op's header in the erase op would close it;
  not done here.

### 7. Export and backup

`patients` and `patient_contacts` are in the whole-data export (behind `data.export`, ADR-012) and
the backup dumps every table, so they are covered without a list. Op payloads in an export carry
whatever the ledger carries, so an erased patient is empty there too.

**Subject access.** A per-patient file ("Save this patient's record", `patients.view`) holds the
details, consents, contact log and purchases, with the export watermark. Saving it writes a
`patient.accessed` op (scope `export`), as do the openers it uses. The whole-data export is a separate
owner action and does not record an access per patient.

## Deviations from PLAN.md

- **Two permissions beyond the brief** (`patients.lookup`, `patients.erase`), for the reason in §2.
- **Erasure rewrites op payloads** (§6). PLAN §3.1 says ledger events are immutable and §13 says erase
  is supported; this is the narrowest way to hold both. The hash chain is untouched and stays
  verifiable.
- **The PLAN's `customers(…allergies?, consent_at?)` sketch (§3.6) is not used.** Retail patients get
  their own entity so the wholesale B2B accounts, which carry no health data, stay out of the
  special-data rules.

## Alternatives Considered

- **Keep patient data out of the ledger (a side table).** Erasure becomes a DELETE, but the table
  could not be rebuilt, synced or backed up by the ledger rules, and writes would skip the command
  bus and its permission and audit rules. Not chosen.
- **Encrypt each patient's fields with a per-patient key and destroy the key to erase
  (crypto-shredding).** Clean in theory; it needs key storage, backup of keys (which then has the
  same erasure problem) and a recovery story on a 4 GB offline PC. Revisit with cloud sync
  (Phase 3). Not chosen now.
- **Hash a placeholder into the chain at write time** (so a scrubbed op still verifies by content
  hash): impossible, the original hash covers the original content.
- **A WhatsApp Business API or an SMS gateway.** Paid, needs credentials and our servers or the
  client's, and breaks "no runtime third-party services". The staff's own app is free and already
  how counters talk to clients.

## Consequences

### Positive
- Health details are saved only with consent, shown only by permission, and every opening and edit
  is on the audit trail without values.
- Erasure works and the ledger still verifies.
- Contacting a patient costs nothing and sends nothing through our infrastructure.

### Negative / Trade-offs
- One more place where the ledger is not strictly immutable (§6), with its own tests and a narrow
  allow-list.
- A role the owner customised before this change has no `patients.*` entries until the owner ticks
  them (same as `catalogue.remove`, Q94).
- With Phase 2 sync, an erase must reach every device (the scrub is re-applied on arrival; devices
  that never receive it keep the data). Specify with the sync design.

### Follow-up / Validation
- Automatic refill reminders are planned for Phase 3 (PLAN §8.2.2). PT1 only keeps the dosage
  instructions already on the sale line; no schedule, no automatic sending.
- `[VALIDATE]` with counsel: the consent wording, retention of old backups, and whether DOB and sex
  need the same consent as health fields (they are treated as personal, not health, here).
- `[VALIDATE]` the Uganda number ranges accepted (mobile `7xxxxxxxx`, landline `3`/`4`).
- Part B: the prescription reader, its data flow (photo to the Anthropic API via our Worker only with
  the patient's consent; zero retention) and the cross-border basis `[VALIDATE]`.

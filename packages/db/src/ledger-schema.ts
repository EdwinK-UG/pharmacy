import { sql, type Kysely, type Transaction } from 'kysely';

export interface OpsTable {
  id: string;
  tenant_id: string;
  branch_id: string;
  device_id: string;
  seq: number;
  hlc: string;
  actor_user_id: string;
  approver_user_id: string | null;
  type: string;
  payload: string;
  schema_version: number;
  prev_hash: string;
  hash: string;
}

export interface EntityFieldHlcTable {
  entity_type: string;
  entity_id: string;
  field: string;
  hlc: string;
  op_id: string;
}

export interface GenericsTable {
  id: string;
  inn_name: string;
  /** JSON-encoded string array of synonyms (e.g. ["pcm", "acetaminophen"]). */
  synonyms: string;
}

export interface ProductsTable {
  id: string;
  generic_id: string | null;
  brand_name: string;
  strength_value: string | null;
  strength_unit: string | null;
  dosage_form: string | null;
  route: string | null;
  manufacturer: string | null;
  nda_reg_no: string | null;
  reg_class: string;
  is_controlled: number;
  cold_chain: number;
  storage_note: string | null;
  therapeutic_class: string | null;
  lasa_flag: number;
  active: number;
  vat_code: string | null;
  efris_commodity_code: string | null;
  /** `medicine` (default) or a non-medicine kind (P1b). */
  kind: string;
  /**
   * `active` (default), `discontinued` (hidden, history kept, can be reactivated) or `removed`
   * (never had any history; gone for good). `active` = 0 for both of the last two (P1c).
   */
  lifecycle: string;
}

export interface ProductUnitsTable {
  product_id: string;
  level: string;
  name: string;
  base_qty: number;
  sell_price: number;
  barcode: string | null;
  splittable: number;
}

export interface ProductBarcodesTable {
  id: string;
  product_id: string;
  code: string;
  symbology: string;
  unit_level: string;
}

export interface SuppliersTable {
  id: string;
  name: string;
  tin: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  return_policy_months: number | null;
  active: number;
}

export interface LocationsTable {
  id: string;
  branch_id: string;
  code: string;
  name: string;
  kind: string;
  active: number;
}

export interface BatchesTable {
  id: string;
  product_id: string;
  batch_no: string;
  expiry_date: string;
  gtin: string | null;
  supplier_id: string | null;
  cost_per_base_unit: number;
  received_at: string;
  status: string;
  location_id: string | null;
  /** 1 when the batch number was made up by the app because the invoice and pack had none (P1). */
  batch_auto: number;
}

/** The latest answer to the expiry banner for a batch (one row per batch, highest tier wins). */
export interface ExpiryAcksTable {
  batch_id: string;
  /** 1 watch, 2 soon, 3 urgent, 4 expired. */
  tier: number;
  action: string;
  ack_by: string;
  ack_at: string;
  note: string | null;
  op_id: string;
}

/** One line of an opening stock count (P1): what was counted, in which section, and whether it still stands. */
export interface OpeningCountEntriesTable {
  id: string;
  section_id: string;
  product_id: string;
  batch_id: string;
  movement_id: string;
  qty_base: number;
  unit_level: string;
  unit_qty: number;
  batch_no: string;
  batch_auto: number;
  expiry_date: string;
  cost_per_base_unit: number;
  counted_at: string;
  counted_by: string;
  /** `active` or `voided`. */
  status: string;
  voided_at: string | null;
  /** Units sold before the count that the count already excludes (see the unallocated rows). */
  absorbed_base: number;
  /** Units sold after the count started that were charged to this batch. */
  reconciled_base: number;
}

export interface OpeningCountSectionsTable {
  id: string;
  label: string | null;
  started_at: string;
  started_by: string;
  /** Null while the section is open. */
  finished_at: string | null;
}

export interface StockMovementsTable {
  id: string;
  op_id: string;
  batch_id: string;
  product_id: string;
  qty_base: number;
  type: string;
  ref_type: string | null;
  ref_id: string | null;
  reason: string | null;
}

export interface StockLevelsTable {
  batch_id: string;
  product_id: string;
  qty_base: number;
}

export interface UnallocatedStockMovementsTable {
  id: string;
  op_id: string;
  product_id: string;
  qty_base: number;
  reconciled_batch_id: string | null;
  reconciled_op_id: string | null;
  created_at: string;
}

/**
 * Retail patients (PT1, ADR-024). Health fields (allergies, conditions, notes) are DPPA special
 * personal data: they are only written with `consent_records = 1`, only shown to people holding
 * `patients.view`, and every opening of them is a `patient.accessed` op.
 */
export interface PatientsTable {
  id: string;
  name: string;
  /** Lower-case, accent-free copy of `name` for search. */
  name_search: string;
  /** E.164 (+256...), the only stored form. */
  phone: string | null;
  /** Last nine digits of the phone, indexed for "type the end of a number" lookups. */
  phone_search: string | null;
  sex: string | null;
  date_of_birth: string | null;
  dob_approximate: number;
  address: string | null;
  allergies_text: string | null;
  /** JSON array of drug-class tags. */
  allergy_classes: string;
  chronic_conditions: string | null;
  notes: string | null;
  /** Three separate opt-in consents: keep records, be contacted, cloud reading of prescriptions. */
  consent_records: number;
  consent_records_at: string | null;
  consent_records_by: string | null;
  consent_contact: number;
  consent_contact_at: string | null;
  consent_contact_by: string | null;
  consent_cloud_reading: number;
  consent_cloud_reading_at: string | null;
  consent_cloud_reading_by: string | null;
  active: number;
  erased_at: string | null;
  created_by: string | null;
  created_at: string;
  last_contacted_at: string | null;
}

/**
 * Erasures a restore must re-apply (PT1, ADR-024 section 6): patient ids (no personal data) that this
 * PC had erased before a backup older than the erasure replaced its database. Written in the same
 * transaction as the restore record, emptied once the erasures are re-dispatched.
 */
export interface PendingErasuresTable {
  patient_id: string;
  restore_id: string;
}

/** "Contacted via X by user at time" (never the message text). */
export interface PatientContactsTable {
  id: string;
  patient_id: string;
  channel: string;
  template_id: string;
  by_user_id: string;
  at: string;
}

/**
 * Confirmed prescriptions (PT1 part B, ADR-024). Kept for the retention period (5 years by default,
 * PLAN §11.3) even if the patient is erased: the Prescription Book entries the law requires.
 */
export interface PrescriptionsTable {
  id: string;
  patient_id: string | null;
  recorded_at: string;
  recorded_by: string;
  /** cloud: the online reader filled the form first; manual: typed. */
  source: string;
  image_sha256: string | null;
  rx_date: string | null;
  prescriber_name: string | null;
  prescriber_qualification: string | null;
  prescriber_address: string | null;
  patient_name: string | null;
  patient_age: number | null;
  patient_address: string | null;
  signed: number;
  repeats_allowed: number;
  repeat_interval_days: number | null;
  times_dispensed: number;
  /** active | fully_dispensed */
  status: string;
  notes: string | null;
  /** The pharmacist's s.20 ticks, JSON. */
  checklist_json: string;
  retain_until: string;
}

export interface PrescriptionItemsTable {
  id: string;
  prescription_id: string;
  line_no: number;
  drug: string;
  strength: string | null;
  form: string | null;
  dose: string | null;
  frequency: string | null;
  duration: string | null;
  quantity: number | null;
  repeats: number | null;
  product_id: string | null;
}

/**
 * The prescription photo (a resized JPEG, base64) by its SHA-256. NOT a projection: the ledger must
 * not carry photos, so rebuilding projections leaves it alone. It is in backups like every table.
 */
export interface PrescriptionImagesTable {
  sha256: string;
  jpeg_b64: string;
  created_at: string;
}

export interface SalesTable {
  id: string;
  number: string;
  branch_id: string;
  device_id: string;
  cashier_id: string;
  customer_id: string | null;
  /** The retail patient picked on Sell (PT1); null for an anonymous sale. */
  patient_id: string | null;
  channel: string;
  status: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  rounding: number;
  created_at: string;
  shift_id: string | null;
  efris_fdn: string | null;
}

export interface SaleLinesTable {
  id: string;
  sale_id: string;
  product_id: string;
  batch_id: string | null;
  unit_level: string;
  qty: number;
  qty_base: number;
  unit_price: number;
  discount: number;
  cost_base: number;
  label_instructions: string | null;
  /**
   * The id of the stock movement this line wrote (M13). A negative-stock line has no batch; the
   * delivery that later covers it books `negative_reconcile` movements whose `ref_id` is this id,
   * which is how a report finds the batch cost of a sale made on no stock.
   */
  movement_id: string | null;
}

export interface PaymentsTable {
  id: string;
  sale_id: string;
  method: string;
  amount: number;
  ref: string | null;
}

export interface ShiftsTable {
  id: string;
  branch_id: string;
  device_id: string;
  user_id: string;
  opened_at: string;
  closed_at: string | null;
  opening_float: number;
  counted_cash: number | null;
  expected_cash: number | null;
  status: string;
}

export interface ParkedCartsTable {
  id: string;
  label: string;
  branch_id: string;
  device_id: string;
  payload_json: string;
  updated_at: string;
}

export interface GrnsTable {
  id: string;
  grn_no: string;
  supplier_id: string;
  invoice_no: string;
  invoice_date: string;
  status: string;
  subtotal_ugx: number;
  discount_ugx: number;
  tax_ugx: number;
  total_ugx: number;
  verified_by: string;
  posted_at: string;
  created_at: string;
}

export interface GrnLinesTable {
  id: string;
  grn_id: string;
  product_id: string;
  batch_id: string;
  description: string;
  pack_text: string | null;
  invoiced_qty: number;
  received_qty: number;
  free_qty: number;
  unit_level: string;
  unit_base_qty: number;
  qty_base_received: number;
  unit_cost_ugx: number;
  line_total_ugx: number;
  batch_no: string;
  expiry_date: string;
  discrepancy_reason: string | null;
  verified: number;
}

export interface SupplierAliasesTable {
  id: string;
  supplier_id: string;
  supplier_code: string | null;
  normalized_description: string;
  product_id: string;
  unit_level: string;
  created_at: string;
}

export interface SupplierImportTemplatesTable {
  id: string;
  supplier_id: string;
  name: string;
  source_kind: string;
  column_map_json: string;
  updated_at: string;
}

export interface SupplierPayablesTable {
  id: string;
  supplier_id: string;
  grn_id: string;
  invoice_no: string;
  amount_ugx: number;
  paid_ugx: number;
  due_date: string | null;
  status: string;
  created_at: string;
}

export interface SettingsTable {
  key: string;
  /** JSON-encoded value. Written only via the typed `setting.changed` op (LWW per HLC). */
  value_json: string;
}

export interface CustomersTable {
  id: string;
  name: string;
  /** pharmacy | drug_shop | clinic | hospital | ngo | individual | other */
  type: string;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  route: string | null;
  /** Optional everywhere (PLAN §3.1 principle 6). Printed only when set. */
  tin: string | null;
  licence_no: string | null;
  /** ISO date or null. */
  licence_expiry: string | null;
  price_list_id: string | null;
  /** Integer UGX. NULL = no limit configured. */
  credit_limit: number | null;
  terms_days: number;
  /** Per-customer minimum remaining shelf life in months. NULL = use the global setting. */
  min_shelf_life_months: number | null;
  rep_user_id: string | null;
  active: number;
  created_at: string;
}

export interface PriceListsTable {
  id: string;
  name: string;
  /** retail | wholesale | contract */
  kind: string;
  active: number;
}

export interface PriceListItemsTable {
  price_list_id: string;
  product_id: string;
  unit_level: string;
  /** Minimum quantity (in `unit_level` units) at which this price applies. */
  min_qty: number;
  price: number;
}

export interface SalesDocumentsTable {
  id: string;
  /** invoice | credit_note */
  kind: string;
  number: string;
  /** Delivery note number, issued together with an invoice. */
  delivery_note_no: string | null;
  device_id: string;
  customer_id: string | null;
  /** Buyer name printed on the document ("Walk-in" allowed for cash sales). */
  customer_name: string;
  /** For invoices: the `sales.id`. For credit notes: NULL. */
  sale_id: string | null;
  /** For credit notes: the invoice document id. */
  ref_document_id: string | null;
  status: string;
  total_ugx: number;
  paid_ugx: number;
  credited_ugx: number;
  due_date: string | null;
  reason: string | null;
  created_at: string;
}

export interface CreditNoteLinesTable {
  id: string;
  document_id: string;
  original_line_id: string;
  product_id: string;
  /** Batch originally sold to the customer. */
  original_batch_id: string;
  /** Quarantine batch the returned goods were received into. */
  quarantine_batch_id: string;
  unit_level: string;
  qty: number;
  qty_base: number;
  unit_price: number;
  line_total: number;
}

export interface CustomerLedgerTable {
  id: string;
  customer_id: string;
  doc_id: string;
  /** invoice | payment | credit_note | refund */
  kind: string;
  debit: number;
  credit: number;
  at: string;
}

export interface SignedOrdersTable {
  id: string;
  document_id: string;
  /** lpo_photo | signature | reference */
  mode: string;
  ref: string | null;
  purchaser_name: string | null;
  purchaser_address: string | null;
  occupation: string | null;
  purpose: string | null;
  /** Set for `follow_up` mode: the written order is due within 24 h. */
  due_by: string | null;
  received_at: string | null;
}

export interface ComplianceOverridesTable {
  id: string;
  document_id: string;
  rule_id: string;
  reason: string | null;
  at: string;
}

/** Cash handed back at the till for a wholesale return; netted from the shift's expected cash. */
export interface WholesaleCashRefundsTable {
  credit_note_id: string;
  /** The open shift whose till paid it (NULL when no shift was open). */
  shift_id: string | null;
  amount_ugx: number;
  at: string;
}

/**
 * Cash that crossed the drawer of one shift outside `sale.completed` (Final review A, items 7
 * and 8). One row per op: a retail void or refund (`sale_void` / `sale_refund`, with the sale it
 * reversed) or a wholesale payment taken in cash (`wholesale_payment`). The Z-report reads it so a
 * refund is netted in the shift where it happened and a closed Z-report never changes afterwards.
 */
export interface ShiftCashEventsTable {
  /** The void id, refund id or payment id. */
  id: string;
  kind: string;
  shift_id: string;
  /** The reversed sale (void/refund only). */
  sale_id: string | null;
  /** Cash that left (void/refund) or entered (payment) the drawer, in UGX. */
  amount_ugx: number;
  at: string;
}

/** An owner-set alert rule (PLAN §8.1). One row per (kind, scope); written via `alert_rule.set`. */
export interface AlertRulesTable {
  /** expiry | stock */
  kind: string;
  /** global | category | product */
  scope_type: string;
  /** '' for global; the category (therapeutic class) or the product id otherwise. */
  scope_id: string;
  active: number;
  params_json: string;
}

/** Current state of one alert, keyed by its dedupe key (e.g. `expiry:<batchId>`). */
export interface AlertsTable {
  dedupe_key: string;
  /** Id of the latest raise (a re-raise or escalation gets a new id, so it is unread again). */
  id: string;
  /** expiry | low_stock */
  kind: string;
  /** info | warning | critical */
  severity: string;
  /** Escalation rank: a higher tier re-alerts, the same or a lower one never does. */
  tier: number;
  /** open | resolved | dismissed */
  status: string;
  product_id: string | null;
  batch_id: string | null;
  title: string;
  body: string;
  data_json: string;
  raised_at: string;
  /** HLC of the op that last raised it: a clock-safe order for "raised after X". */
  raised_hlc: string;
  resolved_at: string | null;
  dismissed_at: string | null;
}

export interface AlertReadsTable {
  alert_id: string;
  user_id: string;
  read_at: string;
}

/** Per-user, per-alert-type delivery preferences (`*` = every alert type). */
export interface NotificationPrefsTable {
  user_id: string;
  alert_type: string;
  prefs_json: string;
  /**
   * HLC of the op that last set these preferences. Compared with `alerts.raised_hlc` (the same
   * monotonic order, never the wall clock) so turning e-mail on does not mail the backlog.
   */
  updated_hlc: string;
}

/**
 * Messages waiting to be delivered (PLAN §8.2). Delivery is by the device that queued the row;
 * `status` says why a message has not gone out.
 */
export interface NotificationOutboxTable {
  id: string;
  user_id: string;
  /** email | sms */
  channel: string;
  to_address: string;
  /** alert | digest */
  kind: string;
  /** daily | weekly for a digest. The subject and body are rendered at delivery time. */
  period: string | null;
  /** Unique per logical message: a duplicate queue request is rejected. */
  dedupe_key: string;
  alert_ids_json: string;
  /** queued | sent | failed | cancelled */
  status: string;
  attempts: number;
  last_error: string | null;
  /** Do not send before this instant (quiet hours, digest time, retry back-off). */
  not_before: string;
  device_id: string;
  created_at: string;
  sent_at: string | null;
}

/**
 * One row per (outbox message, alert it covers): lets "which alerts already have a message for
 * this user?" be an indexed lookup by alert id instead of parsing `alert_ids_json` of recent rows.
 */
export interface NotificationOutboxAlertsTable {
  outbox_id: string;
  alert_id: string;
  user_id: string;
  /** alert | digest (only `alert` rows count as "already told") */
  kind: string;
}

/**
 * Users (PLAN §2.1, §13), built from `user.*` ops. A PIN or password is held only as a salted
 * scrypt hash string (never the secret). Rows are never deleted: a leaver is made inactive, so
 * past ops keep a name for their actor.
 */
export interface UsersTable {
  id: string;
  display_name: string;
  role: string;
  initials: string | null;
  /** 1 = can sign in. */
  active: number;
  pin_hash: string | null;
  password_hash: string | null;
  created_at: string;
  /** Ed25519 public key that signs this person's changes to users, roles and settings (ADR-035). */
  signing_public_key: string | null;
  /** The secret half, wrapped under their password: unlocked on the till they type it on. */
  signing_key_wrapped: string | null;
}

/** The owner's per-role overrides of the built-in permission table (`role.permissions_set`). */
export interface RolePermissionsTable {
  role: string;
  allow_json: string;
  request_json: string;
}

/**
 * Pharmacist-on-duty sign-ins per device (`duty.started` / `duty.ended`). Only written when the
 * owner has switched `compliance.pharmacistOnDuty` on; with the rule off nothing is recorded.
 */
export interface DutySessionsTable {
  id: string;
  user_id: string;
  device_id: string;
  started_at: string;
  ended_at: string | null;
}

/**
 * The installed licence (`licence.installed`). `raw_json` is the licence FILE exactly as issued:
 * every read re-verifies its Ed25519 signature, so editing this row (or any column derived from
 * it) cannot change what the app believes. Single row, `id = 'current'`.
 */
export interface LicenceStateTable {
  id: string;
  licence_id: string;
  revision: number;
  raw_json: string;
  installed_at: string;
}

/** One row per click-through acceptance of the end-user licence agreement (`eula.accepted`). */
export interface EulaAcceptancesTable {
  id: string;
  eula_version: string;
  text_hash: string;
  licence_id: string | null;
  accepted_by: string;
  accepted_at: string;
}

/** Latest finished backup per destination (`file`, `gdrive`), from `backup.completed`. */
export interface BackupStatusTable {
  destination: string;
  backup_id: string;
  /** When the snapshot was taken (ISO). */
  last_at: string;
  last_bytes: number;
  last_op_count: number;
  last_digest: string;
  device_id: string;
}

/** One row per restore (`ledger.restored`): where the data came from and the key check. */
export interface LedgerRestoresTable {
  restore_id: string;
  restored_at: string;
  source_backup_id: string;
  source_destination: string;
  source_created_at: string;
  source_device_id: string;
  content_digest: string;
  key_check: string;
  /** JSON of the non-secret key wraps (kdf, wraps, rkid) so the key can be proven without local state. */
  keyring_json: string;
  op_count: number;
}

/** Credential ops whose payload a backup replaced with the locked placeholder (link-verified only). */
export interface RedactedOpsTable {
  op_id: string;
  restore_id: string;
  /** sha256 (hex) of the canonical placeholder payload the backup recorded. */
  payload_digest: string;
}

/**
 * Where this device stands with one sync transport (ADR-025). Device-local state, NOT a projection:
 * a rebuild leaves it alone. Keyed by device as well, because a backup copies every table: a
 * ledger restored onto another device must not inherit the first device's push position.
 */
export interface SyncStateTable {
  device_id: string;
  /**
   * Which relay (one log): `cloud:<url>:<licenceId>`, a LAN hub's id, ... A cursor is a position in
   * ONE relay's log, so positions are kept per relay, never per transport kind.
   */
  relay_id: string;
  /** `cloud`, `lan-hub`, ... (SyncTransport.kind), for display. */
  transport: string;
  /** The relay's opaque position after the last page fully applied here; null = from the start. */
  pull_cursor: string | null;
  /** Highest seq of THIS device's own chain the relay has accepted. */
  pushed_seq: number;
  /** ISO time of the last completed push and pull round. */
  synced_at: string | null;
}

/**
 * Device-local bookkeeping for sync (ADR-025), one row per key, not a projection:
 *  - `replay_due`: other devices' ops were stored but the projections must be replayed to show
 *    them (a replay is deferred to an idle moment); value = ISO time it became due.
 *  - `clock_high:<deviceId>`: the highest PHYSICAL clock reading this device has written an op at
 *    (ms). Remote ops raise the HLC, not this, so a phone with a fast clock does not make the PC
 *    look wound back.
 */
export interface SyncLocalTable {
  key: string;
  value: string;
}

/**
 * A clash two devices made while offline that sync resolved by rule, for the owner to check
 * (ADR-025): two products given one barcode, two shelves given one code. A projection: derived from
 * the ops in ledger order, rebuilt with them.
 */
export interface SyncConflictsTable {
  /** The op that lost. */
  op_id: string;
  /**
   * `sale_reversal`: one sale voided or refunded on two tills (R1-M1); the first one counts.
   * `wholesale_return`: the same goods of an invoice taken back on two desks (ADR-031); the later
   * return keeps its goods but not its money.
   * `sale_number`: two sales given one receipt or invoice number; the later sale (`loser_id`) is
   * kept as "<number> (<sale id>)".
   * `not_signed`: a change that needed its writer's signature and had none that fits (ADR-035).
   * `signing_key_restored`: a person's signing key set again right after a restore (ADR-035);
   * `code` is the restore op, `winner_id` the person.
   */
  kind:
    | 'barcode_code'
    | 'shelf_code'
    | 'sale_reversal'
    | 'wholesale_return'
    | 'not_permitted'
    | 'sale_number'
    | 'not_signed'
    | 'signing_key_restored';
  /** The contested value (the barcode, the shelf code, the reversed sale's id, the invoice id). */
  code: string;
  /**
   * The row that keeps the code (barcode id, location id) and its product, if any. For a sale
   * reversal: the `voidId` / `refundId` that counts; for a wholesale return: the credit note that
   * counts.
   */
  winner_id: string;
  winner_product_id: string | null;
  /**
   * The row that did not get it (for a sale reversal: the later `voidId` / `refundId`; for a
   * wholesale return: the later credit note).
   */
  loser_id: string;
  loser_product_id: string | null;
  device_id: string;
  at_hlc: string;
}

/**
 * Wrong sign-in tries, kept on this device only (never in ops, sync or backups: every `local_`
 * table is left out of them). One row per person being signed in as. The lock counts down by time
 * the app was running, not by the wall clock, so changing the computer's clock does not end it.
 */
export interface LocalSignInAttemptsTable {
  key: string;
  failures: number;
  lock_remaining_ms: number;
  updated_at: string;
}

/**
 * Each person's PIN on this device: kept here only, never in ops, sync or backups. A person sets
 * their PIN on each till they use. Until they do, sign-in falls back to `users.pin_hash`.
 */
export interface LocalPinsTable {
  user_id: string;
  pin_hash: string;
  set_at: string;
}

/**
 * Credential ops this device holds with a placeholder payload because it restored them from a
 * backup (ADR-011 §4), with the placeholder's digest. Written only by a restore on this device,
 * never by an op, so another device's restore record cannot add to it; a rebuild leaves it alone
 * and backups skip it (ADR-035).
 */
export interface LocalRestoredOpsTable {
  op_id: string;
  restore_id: string;
  payload_digest: string;
}

export interface LedgerDatabase {
  local_sign_in_attempts: LocalSignInAttemptsTable;
  local_pins: LocalPinsTable;
  local_restored_ops: LocalRestoredOpsTable;
  sync_conflicts: SyncConflictsTable;
  sync_state: SyncStateTable;
  sync_local: SyncLocalTable;
  backup_status: BackupStatusTable;
  ledger_restores: LedgerRestoresTable;
  redacted_ops: RedactedOpsTable;
  licence_state: LicenceStateTable;
  eula_acceptances: EulaAcceptancesTable;
  users: UsersTable;
  role_permissions: RolePermissionsTable;
  duty_sessions: DutySessionsTable;
  ops: OpsTable;
  entity_field_hlc: EntityFieldHlcTable;
  generics: GenericsTable;
  products: ProductsTable;
  product_units: ProductUnitsTable;
  product_barcodes: ProductBarcodesTable;
  suppliers: SuppliersTable;
  locations: LocationsTable;
  batches: BatchesTable;
  stock_movements: StockMovementsTable;
  stock_levels: StockLevelsTable;
  unallocated_stock_movements: UnallocatedStockMovementsTable;
  opening_count_entries: OpeningCountEntriesTable;
  opening_count_sections: OpeningCountSectionsTable;
  sales: SalesTable;
  sale_lines: SaleLinesTable;
  payments: PaymentsTable;
  shifts: ShiftsTable;
  parked_carts: ParkedCartsTable;
  grns: GrnsTable;
  grn_lines: GrnLinesTable;
  supplier_aliases: SupplierAliasesTable;
  supplier_import_templates: SupplierImportTemplatesTable;
  supplier_payables: SupplierPayablesTable;
  settings: SettingsTable;
  customers: CustomersTable;
  price_lists: PriceListsTable;
  price_list_items: PriceListItemsTable;
  sales_documents: SalesDocumentsTable;
  credit_note_lines: CreditNoteLinesTable;
  customer_ledger: CustomerLedgerTable;
  signed_orders: SignedOrdersTable;
  compliance_overrides: ComplianceOverridesTable;
  wholesale_cash_refunds: WholesaleCashRefundsTable;
  shift_cash_events: ShiftCashEventsTable;
  alert_rules: AlertRulesTable;
  alerts: AlertsTable;
  alert_reads: AlertReadsTable;
  expiry_acks: ExpiryAcksTable;
  patients: PatientsTable;
  prescriptions: PrescriptionsTable;
  prescription_items: PrescriptionItemsTable;
  prescription_images: PrescriptionImagesTable;
  patient_contacts: PatientContactsTable;
  pending_erasures: PendingErasuresTable;
  notification_prefs: NotificationPrefsTable;
  notification_outbox: NotificationOutboxTable;
  notification_outbox_alerts: NotificationOutboxAlertsTable;
}

/** The baseline schema (M00 to M13): every table and index, all `IF NOT EXISTS`, so it is idempotent. */
async function baselineSchema(
  db: Kysely<LedgerDatabase> | Transaction<LedgerDatabase>,
): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS ops (
      id TEXT PRIMARY KEY NOT NULL,
      tenant_id TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      hlc TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      approver_user_id TEXT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      UNIQUE(device_id, seq)
    )
  `.execute(db);

  await sql`CREATE INDEX IF NOT EXISTS idx_ops_hlc_id ON ops (hlc, id)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_ops_device_seq ON ops (device_id, seq)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS entity_field_hlc (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      field TEXT NOT NULL,
      hlc TEXT NOT NULL,
      op_id TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id, field)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS generics (
      id TEXT PRIMARY KEY NOT NULL,
      inn_name TEXT NOT NULL,
      synonyms TEXT NOT NULL DEFAULT '[]'
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_generics_inn_name ON generics (inn_name)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY NOT NULL,
      generic_id TEXT,
      brand_name TEXT NOT NULL,
      strength_value TEXT,
      strength_unit TEXT,
      dosage_form TEXT,
      route TEXT,
      manufacturer TEXT,
      nda_reg_no TEXT,
      reg_class TEXT NOT NULL DEFAULT 'OTC',
      is_controlled INTEGER NOT NULL DEFAULT 0,
      cold_chain INTEGER NOT NULL DEFAULT 0,
      storage_note TEXT,
      therapeutic_class TEXT,
      lasa_flag INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      vat_code TEXT,
      efris_commodity_code TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_products_generic ON products (generic_id)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS product_units (
      product_id TEXT NOT NULL,
      level TEXT NOT NULL,
      name TEXT NOT NULL,
      base_qty INTEGER NOT NULL,
      sell_price INTEGER NOT NULL,
      barcode TEXT,
      splittable INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (product_id, level)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS product_barcodes (
      id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      symbology TEXT NOT NULL,
      unit_level TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_product_barcodes_product ON product_barcodes (product_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      tin TEXT,
      phone TEXT,
      email TEXT,
      address TEXT,
      return_policy_months INTEGER,
      active INTEGER NOT NULL DEFAULT 1
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS locations (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'shelf',
      active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(branch_id, code)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS batches (
      id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      gtin TEXT,
      supplier_id TEXT,
      cost_per_base_unit INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'available',
      location_id TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_batches_product_expiry ON batches (product_id, expiry_date)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY NOT NULL,
      op_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      qty_base INTEGER NOT NULL,
      type TEXT NOT NULL,
      ref_type TEXT,
      ref_id TEXT,
      reason TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_stock_movements_batch ON stock_movements (batch_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS stock_levels (
      batch_id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      qty_base INTEGER NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_stock_levels_product ON stock_levels (product_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS unallocated_stock_movements (
      id TEXT PRIMARY KEY NOT NULL,
      op_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      qty_base INTEGER NOT NULL,
      reconciled_batch_id TEXT,
      reconciled_op_id TEXT,
      created_at TEXT NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY NOT NULL,
      number TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      cashier_id TEXT NOT NULL,
      customer_id TEXT,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      discount INTEGER NOT NULL,
      tax INTEGER NOT NULL,
      total INTEGER NOT NULL,
      rounding INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      shift_id TEXT,
      efris_fdn TEXT
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS sale_lines (
      id TEXT PRIMARY KEY NOT NULL,
      sale_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      batch_id TEXT,
      unit_level TEXT NOT NULL,
      qty INTEGER NOT NULL,
      qty_base INTEGER NOT NULL,
      unit_price INTEGER NOT NULL,
      discount INTEGER NOT NULL,
      cost_base INTEGER NOT NULL,
      label_instructions TEXT,
      movement_id TEXT
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY NOT NULL,
      sale_id TEXT NOT NULL,
      method TEXT NOT NULL,
      amount INTEGER NOT NULL,
      ref TEXT
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS shifts (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      opening_float INTEGER NOT NULL,
      counted_cash INTEGER,
      expected_cash INTEGER,
      status TEXT NOT NULL DEFAULT 'open'
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS parked_carts (
      id TEXT PRIMARY KEY NOT NULL,
      label TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS grns (
      id TEXT PRIMARY KEY NOT NULL,
      grn_no TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      invoice_no TEXT NOT NULL,
      invoice_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'posted',
      subtotal_ugx INTEGER NOT NULL,
      discount_ugx INTEGER NOT NULL DEFAULT 0,
      tax_ugx INTEGER NOT NULL DEFAULT 0,
      total_ugx INTEGER NOT NULL,
      verified_by TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_grns_supplier_invoice ON grns (supplier_id, invoice_no)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS grn_lines (
      id TEXT PRIMARY KEY NOT NULL,
      grn_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      description TEXT NOT NULL,
      pack_text TEXT,
      invoiced_qty INTEGER NOT NULL,
      received_qty INTEGER NOT NULL,
      free_qty INTEGER NOT NULL DEFAULT 0,
      unit_level TEXT NOT NULL,
      unit_base_qty INTEGER NOT NULL,
      qty_base_received INTEGER NOT NULL,
      unit_cost_ugx INTEGER NOT NULL,
      line_total_ugx INTEGER NOT NULL,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      discrepancy_reason TEXT,
      verified INTEGER NOT NULL DEFAULT 1
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_grn_lines_grn ON grn_lines (grn_id)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS supplier_aliases (
      id TEXT PRIMARY KEY NOT NULL,
      supplier_id TEXT NOT NULL,
      supplier_code TEXT,
      normalized_description TEXT NOT NULL,
      product_id TEXT NOT NULL,
      unit_level TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_supplier_aliases_lookup ON supplier_aliases (supplier_id, normalized_description)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS supplier_import_templates (
      id TEXT PRIMARY KEY NOT NULL,
      supplier_id TEXT NOT NULL,
      name TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      column_map_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_supplier_templates_supplier ON supplier_import_templates (supplier_id, source_kind)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS supplier_payables (
      id TEXT PRIMARY KEY NOT NULL,
      supplier_id TEXT NOT NULL,
      grn_id TEXT NOT NULL,
      invoice_no TEXT NOT NULL,
      amount_ugx INTEGER NOT NULL,
      paid_ugx INTEGER NOT NULL DEFAULT 0,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_supplier_payables_supplier ON supplier_payables (supplier_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'other',
      contact_name TEXT,
      phone TEXT,
      email TEXT,
      address TEXT,
      route TEXT,
      tin TEXT,
      licence_no TEXT,
      licence_expiry TEXT,
      price_list_id TEXT,
      credit_limit INTEGER,
      terms_days INTEGER NOT NULL DEFAULT 0,
      min_shelf_life_months INTEGER,
      rep_user_id TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_customers_name ON customers (name)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS price_lists (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'wholesale',
      active INTEGER NOT NULL DEFAULT 1
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS price_list_items (
      price_list_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      unit_level TEXT NOT NULL,
      min_qty INTEGER NOT NULL DEFAULT 1,
      price INTEGER NOT NULL,
      PRIMARY KEY (price_list_id, product_id, unit_level, min_qty)
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_price_list_items_product ON price_list_items (price_list_id, product_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS sales_documents (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      number TEXT NOT NULL,
      delivery_note_no TEXT,
      device_id TEXT NOT NULL,
      customer_id TEXT,
      customer_name TEXT NOT NULL,
      sale_id TEXT,
      ref_document_id TEXT,
      status TEXT NOT NULL DEFAULT 'issued',
      total_ugx INTEGER NOT NULL,
      paid_ugx INTEGER NOT NULL DEFAULT 0,
      credited_ugx INTEGER NOT NULL DEFAULT 0,
      due_date TEXT,
      reason TEXT,
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_documents_customer ON sales_documents (customer_id, kind)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS credit_note_lines (
      id TEXT PRIMARY KEY NOT NULL,
      document_id TEXT NOT NULL,
      original_line_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      original_batch_id TEXT NOT NULL,
      quarantine_batch_id TEXT NOT NULL,
      unit_level TEXT NOT NULL,
      qty INTEGER NOT NULL,
      qty_base INTEGER NOT NULL,
      unit_price INTEGER NOT NULL,
      line_total INTEGER NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_credit_note_lines_original ON credit_note_lines (original_line_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS customer_ledger (
      id TEXT PRIMARY KEY NOT NULL,
      customer_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      debit INTEGER NOT NULL DEFAULT 0,
      credit INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger (customer_id, at)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS signed_orders (
      id TEXT PRIMARY KEY NOT NULL,
      document_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      ref TEXT,
      purchaser_name TEXT,
      purchaser_address TEXT,
      occupation TEXT,
      purpose TEXT,
      due_by TEXT,
      received_at TEXT
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS compliance_overrides (
      id TEXT PRIMARY KEY NOT NULL,
      document_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      reason TEXT,
      at TEXT NOT NULL
    )
  `.execute(db);

  // ---- M08 (alerts & notifications) ----------------------------------------------------
  await sql`
    CREATE TABLE IF NOT EXISTS wholesale_cash_refunds (
      credit_note_id TEXT PRIMARY KEY NOT NULL,
      shift_id TEXT,
      amount_ugx INTEGER NOT NULL,
      at TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_cash_refunds_shift ON wholesale_cash_refunds (shift_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE IF NOT EXISTS alert_rules (
      kind TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      params_json TEXT NOT NULL,
      PRIMARY KEY (kind, scope_type, scope_id)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS alerts (
      dedupe_key TEXT PRIMARY KEY NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL,
      tier INTEGER NOT NULL,
      status TEXT NOT NULL,
      product_id TEXT,
      batch_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      data_json TEXT NOT NULL,
      raised_at TEXT NOT NULL,
      raised_hlc TEXT NOT NULL DEFAULT '',
      resolved_at TEXT,
      dismissed_at TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status, kind)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_alerts_id ON alerts (id)`.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS alert_reads (
      alert_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (alert_id, user_id)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS notification_prefs (
      user_id TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      prefs_json TEXT NOT NULL,
      updated_hlc TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, alert_type)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS notification_outbox (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      to_address TEXT NOT NULL,
      kind TEXT NOT NULL,
      period TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      alert_ids_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      not_before TEXT NOT NULL,
      device_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sent_at TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_outbox_status ON notification_outbox (status, not_before)`.execute(
    db,
  );
  await sql`
    CREATE TABLE IF NOT EXISTS notification_outbox_alerts (
      outbox_id TEXT NOT NULL,
      alert_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (outbox_id, alert_id)
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_outbox_alerts_lookup ON notification_outbox_alerts (user_id, kind, alert_id)`.execute(
    db,
  );

  // ---- M10 (users, roles & duty) -------------------------------------------------------
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      initials TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      pin_hash TEXT,
      password_hash TEXT,
      created_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS role_permissions (
      role TEXT PRIMARY KEY NOT NULL,
      allow_json TEXT NOT NULL,
      request_json TEXT NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS duty_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_duty_open ON duty_sessions (device_id, ended_at)`.execute(
    db,
  );
  // ---- M11 (licensing) -----------------------------------------------------------------
  await sql`
    CREATE TABLE IF NOT EXISTS licence_state (
      id TEXT PRIMARY KEY NOT NULL,
      licence_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      raw_json TEXT NOT NULL,
      installed_at TEXT NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS eula_acceptances (
      id TEXT PRIMARY KEY NOT NULL,
      eula_version TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      licence_id TEXT,
      accepted_by TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    )
  `.execute(db);
  // ---- M12 (backup & restore) ----------------------------------------------------------
  await sql`
    CREATE TABLE IF NOT EXISTS backup_status (
      destination TEXT PRIMARY KEY NOT NULL,
      backup_id TEXT NOT NULL,
      last_at TEXT NOT NULL,
      last_bytes INTEGER NOT NULL,
      last_op_count INTEGER NOT NULL,
      last_digest TEXT NOT NULL,
      device_id TEXT NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS ledger_restores (
      restore_id TEXT PRIMARY KEY NOT NULL,
      restored_at TEXT NOT NULL,
      source_backup_id TEXT NOT NULL,
      source_destination TEXT NOT NULL,
      source_created_at TEXT NOT NULL,
      source_device_id TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      key_check TEXT NOT NULL,
      keyring_json TEXT NOT NULL,
      op_count INTEGER NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS redacted_ops (
      op_id TEXT PRIMARY KEY NOT NULL,
      restore_id TEXT NOT NULL,
      payload_digest TEXT NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_stock_movements_ref ON stock_movements (ref_type, ref_id)`.execute(
    db,
  );
  // ---- M13 (reports): indexes the report queries range-scan (no new projection tables) ------
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_created ON sales (created_at)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_shift ON sales (shift_id)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_sale_lines_sale ON sale_lines (sale_id)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_sale_lines_product ON sale_lines (product_id)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_payments_sale ON payments (sale_id)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_stock_movements_type ON stock_movements (type, batch_id)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_credit_note_lines_doc ON credit_note_lines (document_id)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_documents_open ON sales_documents (kind, created_at)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_batches_supplier_product ON batches (supplier_id, product_id, received_at)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_ops_actor ON ops (actor_user_id, hlc)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS idx_ops_type ON ops (type, hlc)`.execute(db);
}

// ============================================================================================
// Schema versioning and migrations (M14, ADR-013)
// ============================================================================================

type Trx = Transaction<LedgerDatabase>;

/**
 * One ordered, idempotent step of the database schema. `up` runs inside ONE transaction together
 * with the version bump: a power cut part way leaves the database exactly as it was before the
 * step, and a rerun starts that step again. `up` must still be safe to repeat (a database that
 * was created before versioning existed has every baseline table already).
 */
export interface LedgerMigration {
  /** 1, 2, 3, ... with no gaps. Never renumber or edit a migration that has shipped. */
  id: number;
  name: string;
  /**
   * MUST be idempotent (safe to run again on a database that already has its changes): the runner
   * repeats it after a power cut, and from the first step that needs a projection rebuild it runs
   * EVERY later step's `up` again until the newest version is recorded. A test runs every step
   * twice on a populated database.
   */
  up: (trx: Trx) => Promise<void>;
  /**
   * The step changes what a projection holds, so projections must be rebuilt from the ops. The
   * version is recorded only AFTER `rebuild` finished, so a power cut in between repeats both
   * (`up` is idempotent) and the pharmacy never runs on half-migrated projections.
   */
  rebuildProjections?: boolean;
}

export interface MigrationOptions {
  /** Replaces the built-in list (tests only). */
  migrations?: readonly LedgerMigration[];
  /** Required only when a pending migration sets `rebuildProjections` (the app passes `rebuildProjections` from core). */
  rebuild?: (db: Kysely<LedgerDatabase>) => Promise<void>;
}

export interface MigrationReport {
  /** `PRAGMA user_version` before and after. */
  from: number;
  to: number;
  applied: string[];
}

/**
 * Where the schema version lives: `PRAGMA user_version`, a number in the database file header. It
 * is changed inside the same transaction as the step it records. It is deliberately NOT a table:
 * a backup snapshot dumps every table (Q56), so a version table would be copied into a backup and
 * written over this install's real version by a restore. The header describes THIS file's schema.
 */
export async function readSchemaVersion(db: Kysely<LedgerDatabase>): Promise<number> {
  const r = await sql<{ user_version: number }>`PRAGMA user_version`.execute(db);
  return Number(r.rows[0]?.user_version ?? 0);
}

async function writeSchemaVersion(
  db: Kysely<LedgerDatabase> | Trx,
  version: number,
): Promise<void> {
  if (!Number.isInteger(version) || version < 0) throw new Error('Bad schema version');
  await sql.raw(`PRAGMA user_version = ${version}`).execute(db);
}

/**
 * Pilot onboarding (P1): `batches.batch_auto` marks a batch number the app made up, and the opening
 * count projections. The projections are filled by replaying the ops, so the step rebuilds them.
 */
async function addOnboarding(trx: Trx): Promise<void> {
  const cols = await sql<{ name: string }>`PRAGMA table_info(batches)`.execute(trx);
  if (!cols.rows.some((c) => c.name === 'batch_auto')) {
    await sql`ALTER TABLE batches ADD COLUMN batch_auto INTEGER NOT NULL DEFAULT 0`.execute(trx);
  }
  await sql`
    CREATE TABLE IF NOT EXISTS opening_count_sections (
      id TEXT PRIMARY KEY NOT NULL,
      label TEXT,
      started_at TEXT NOT NULL,
      started_by TEXT NOT NULL,
      finished_at TEXT
    )
  `.execute(trx);
  await sql`
    CREATE TABLE IF NOT EXISTS opening_count_entries (
      id TEXT PRIMARY KEY NOT NULL,
      section_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      movement_id TEXT NOT NULL,
      qty_base INTEGER NOT NULL,
      unit_level TEXT NOT NULL,
      unit_qty INTEGER NOT NULL,
      batch_no TEXT NOT NULL,
      batch_auto INTEGER NOT NULL DEFAULT 0,
      expiry_date TEXT NOT NULL,
      cost_per_base_unit INTEGER NOT NULL,
      counted_at TEXT NOT NULL,
      counted_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      voided_at TEXT,
      absorbed_base INTEGER NOT NULL DEFAULT 0,
      reconciled_base INTEGER NOT NULL DEFAULT 0
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_opening_entries_section ON opening_count_entries (section_id)`.execute(
    trx,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_opening_entries_product ON opening_count_entries (product_id)`.execute(
    trx,
  );
}

/** P1b: what a product is. Every product that exists is a medicine, so the default is the truth: no rebuild. */
async function addProductKind(trx: Trx): Promise<void> {
  const cols = await sql<{ name: string }>`PRAGMA table_info(products)`.execute(trx);
  if (!cols.rows.some((c) => c.name === 'kind')) {
    await sql`ALTER TABLE products ADD COLUMN kind TEXT NOT NULL DEFAULT 'medicine'`.execute(trx);
  }
}

async function addProductLifecycle(trx: Trx): Promise<void> {
  const cols = await sql<{ name: string }>`PRAGMA table_info(products)`.execute(trx);
  if (!cols.rows.some((c) => c.name === 'lifecycle')) {
    await sql`ALTER TABLE products ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active'`.execute(
      trx,
    );
  }
  // A product that was already switched off (active = 0) is a discontinued one. Repeating is harmless.
  await sql`UPDATE products SET lifecycle = 'discontinued' WHERE active = 0 AND lifecycle = 'active'`.execute(
    trx,
  );
}

/**
 * Expiry banner (EX1): the index the banner's "stock that expires soon" query uses, and the table
 * that holds who answered it for which batch and tier. New projection table, so a rebuild fills it.
 */
async function addExpiryBanner(trx: Trx): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS idx_batches_expiry ON batches (expiry_date)`.execute(trx);
  await sql`
    CREATE TABLE IF NOT EXISTS expiry_acks (
      batch_id TEXT PRIMARY KEY NOT NULL,
      tier INTEGER NOT NULL,
      action TEXT NOT NULL,
      ack_by TEXT NOT NULL,
      ack_at TEXT NOT NULL,
      note TEXT,
      op_id TEXT NOT NULL
    )
  `.execute(trx);
}

async function addShiftCashEvents(trx: Trx): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS shift_cash_events (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      shift_id TEXT NOT NULL,
      sale_id TEXT,
      amount_ugx INTEGER NOT NULL,
      at TEXT NOT NULL
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_shift_cash_events_shift ON shift_cash_events (shift_id)`.execute(
    trx,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_shift_cash_events_sale ON shift_cash_events (sale_id)`.execute(
    trx,
  );
}

/** Sync position per device and relay, and sync bookkeeping (ADR-025). Device-local; no rebuild. */
async function addSyncState(trx: Trx): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS sync_state (
      device_id TEXT NOT NULL,
      relay_id TEXT NOT NULL,
      transport TEXT NOT NULL,
      pull_cursor TEXT,
      pushed_seq INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT,
      PRIMARY KEY (device_id, relay_id)
    )
  `.execute(trx);
  await sql`
    CREATE TABLE IF NOT EXISTS sync_local (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    )
  `.execute(trx);
  // A projection, but no ledger written before sync can hold a clash: no rebuild needed.
  await sql`
    CREATE TABLE IF NOT EXISTS sync_conflicts (
      op_id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      code TEXT NOT NULL,
      winner_id TEXT NOT NULL,
      winner_product_id TEXT,
      loser_id TEXT NOT NULL,
      loser_product_id TEXT,
      device_id TEXT NOT NULL,
      at_hlc TEXT NOT NULL
    )
  `.execute(trx);
}

/**
 * PT1: retail patients, their contact log and `sales.patient_id` (ADR-024). New tables and one new
 * nullable column, so every step is repeatable. No old op is a patient op, so nothing to backfill.
 */
async function addPatients(trx: Trx): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS patients (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      name_search TEXT NOT NULL,
      phone TEXT,
      phone_search TEXT,
      sex TEXT,
      date_of_birth TEXT,
      dob_approximate INTEGER NOT NULL DEFAULT 0,
      address TEXT,
      allergies_text TEXT,
      allergy_classes TEXT NOT NULL DEFAULT '[]',
      chronic_conditions TEXT,
      notes TEXT,
      consent_records INTEGER NOT NULL DEFAULT 0,
      consent_records_at TEXT,
      consent_records_by TEXT,
      consent_contact INTEGER NOT NULL DEFAULT 0,
      consent_contact_at TEXT,
      consent_contact_by TEXT,
      consent_cloud_reading INTEGER NOT NULL DEFAULT 0,
      consent_cloud_reading_at TEXT,
      consent_cloud_reading_by TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      erased_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      last_contacted_at TEXT
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_name ON patients (name_search)`.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_patients_phone ON patients (phone_search)`.execute(trx);
  await sql`
    CREATE TABLE IF NOT EXISTS patient_contacts (
      id TEXT PRIMARY KEY NOT NULL,
      patient_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      template_id TEXT NOT NULL,
      by_user_id TEXT NOT NULL,
      at TEXT NOT NULL
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_patient_contacts_patient ON patient_contacts (patient_id, at)`.execute(
    trx,
  );
  await sql`
    CREATE TABLE IF NOT EXISTS pending_erasures (
      patient_id TEXT PRIMARY KEY NOT NULL,
      restore_id TEXT NOT NULL
    )
  `.execute(trx);
  const cols = await sql<{ name: string }>`PRAGMA table_info(sales)`.execute(trx);
  if (!cols.rows.some((c) => c.name === 'patient_id')) {
    await sql`ALTER TABLE sales ADD COLUMN patient_id TEXT`.execute(trx);
  }
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_patient ON sales (patient_id, created_at)`.execute(
    trx,
  );
}

/** PT1 part B: prescriptions, their items and the local photo store (ADR-024). New tables only. */
async function addPrescriptions(trx: Trx): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS prescriptions (
      id TEXT PRIMARY KEY NOT NULL,
      patient_id TEXT,
      recorded_at TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      source TEXT NOT NULL,
      image_sha256 TEXT,
      rx_date TEXT,
      prescriber_name TEXT,
      prescriber_qualification TEXT,
      prescriber_address TEXT,
      patient_name TEXT,
      patient_age INTEGER,
      patient_address TEXT,
      signed INTEGER NOT NULL DEFAULT 0,
      repeats_allowed INTEGER NOT NULL DEFAULT 0,
      repeat_interval_days INTEGER,
      times_dispensed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT,
      checklist_json TEXT NOT NULL DEFAULT '{}',
      retain_until TEXT NOT NULL
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions (patient_id, recorded_at)`.execute(
    trx,
  );
  await sql`
    CREATE TABLE IF NOT EXISTS prescription_items (
      id TEXT PRIMARY KEY NOT NULL,
      prescription_id TEXT NOT NULL,
      line_no INTEGER NOT NULL,
      drug TEXT NOT NULL,
      strength TEXT,
      form TEXT,
      dose TEXT,
      frequency TEXT,
      duration TEXT,
      quantity INTEGER,
      repeats INTEGER,
      product_id TEXT
    )
  `.execute(trx);
  await sql`CREATE INDEX IF NOT EXISTS idx_prescription_items_rx ON prescription_items (prescription_id, line_no)`.execute(
    trx,
  );
  await sql`
    CREATE TABLE IF NOT EXISTS prescription_images (
      sha256 TEXT PRIMARY KEY NOT NULL,
      jpeg_b64 TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `.execute(trx);
}

/**
 * Indexes for the next receipt or document number (R1-P1). A number is `<TYPE>-<TILL>-<SEQ>`,
 * SEQ at least six digits, so within one till and one length the text order IS the number order.
 * `nextDocumentNumber` seeks the highest number of each length in its series through these, one
 * index step each, instead of reading every receipt the till ever printed. GRN rows carry no
 * till, so that index has no device column. Only indexes: no data changes, no projection rebuild.
 */
async function addDocumentNumberIndexes(trx: Trx): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_number_series ON sales (device_id, length(number), number)`.execute(
    trx,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_documents_number_series ON sales_documents (device_id, length(number), number)`.execute(
    trx,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_sales_documents_dn_number_series ON sales_documents (device_id, length(delivery_note_no), delivery_note_no)`.execute(
    trx,
  );
  await sql`CREATE INDEX IF NOT EXISTS idx_grns_number_series ON grns (length(grn_no), grn_no)`.execute(
    trx,
  );
}

/**
 * One sale for each receipt or invoice number. Sales that already share a number are told apart
 * first, as the projection does from now on: the first in ledger order (hlc, id) keeps the number,
 * each later one is shown as "<number> (<sale id>)" and listed in `sync_conflicts` (kind
 * `sale_number`), so no rebuild is needed and a rebuild gives the same rows. Repeatable: a second
 * run finds no repeats and an index that is already there.
 */
async function addUniqueSaleNumbers(trx: Trx): Promise<void> {
  const repeated = await sql<{
    id: string;
    number: string;
    op_id: string | null;
    device_id: string | null;
    hlc: string | null;
  }>`
    SELECT s.id, s.number, o.id AS op_id, o.device_id, o.hlc
    FROM sales s
    LEFT JOIN ops o
      ON o.type IN ('sale.completed', 'wholesale.invoice_issued')
      AND json_extract(o.payload, '$.saleId') = s.id
    WHERE s.number IN (SELECT number FROM sales GROUP BY number HAVING count(*) > 1)
    ORDER BY s.number, o.hlc IS NULL, o.hlc, o.id, s.created_at, s.id
  `.execute(trx);
  const taken = async (number: string) =>
    (await sql<{ id: string }>`SELECT id FROM sales WHERE number = ${number}`.execute(trx)).rows
      .length > 0;
  let winnerId = '';
  let winnerNumber: string | null = null;
  for (const r of repeated.rows) {
    if (winnerNumber !== r.number) {
      winnerId = r.id;
      winnerNumber = r.number;
      continue;
    }
    let number = `${r.number} (${r.id})`;
    for (let n = 2; await taken(number); n += 1) number = `${r.number} (${r.id}) (${String(n)})`;
    await sql`UPDATE sales SET number = ${number} WHERE id = ${r.id}`.execute(trx);
    if (r.op_id && r.device_id && r.hlc) {
      await sql`
        INSERT INTO sync_conflicts (op_id, kind, code, winner_id, winner_product_id, loser_id,
                                    loser_product_id, device_id, at_hlc)
        VALUES (${r.op_id}, 'sale_number', ${r.number}, ${winnerId}, NULL, ${r.id}, NULL,
                ${r.device_id}, ${r.hlc})
        ON CONFLICT (op_id) DO NOTHING
      `.execute(trx);
    }
  }
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ux_sales_number ON sales (number)`.execute(trx);
}

/**
 * The shelf counts in `ops`, by batch (R1-P4). The expression is the one Stock Review's query
 * joins on (`STOCK_COUNT_BATCH` in core's stock-review.ts): SQLite uses an expression index only
 * for the same expression, written the same way.
 */
async function addStockCountIndex(trx: Trx): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS idx_ops_stock_count_batch ON ops (json_extract(payload, '$.stockCount.batchId')) WHERE json_extract(payload, '$.stockCount.batchId') IS NOT NULL`.execute(
    trx,
  );
}

/**
 * The built-in migrations, in order. To change the schema after the pilot starts: ADD a step at
 * the end (new column, new table, new index, a data backfill). Never edit an earlier step.
 */
export const LEDGER_MIGRATIONS: readonly LedgerMigration[] = [
  {
    id: 1,
    name: 'baseline schema (M00 to M13, all CREATE ... IF NOT EXISTS)',
    up: (trx) => baselineSchema(trx),
  },
  {
    id: 2,
    name: 'notification_outbox_alerts backfill (M09)',
    up: backfillOutboxAlerts,
  },
  {
    id: 3,
    name: 'sale_lines.movement_id column, exact backfill and index (M13)',
    up: addSaleLineMovementId,
  },
  {
    id: 4,
    name: 'shift_cash_events projection (final review A: cross-shift refunds, wholesale cash)',
    up: addShiftCashEvents,
    // Rows for sales already in the ledger come from replaying the ops.
    rebuildProjections: true,
  },
  {
    id: 5,
    name: 'opening stock count projections and batches.batch_auto (pilot onboarding P1)',
    up: addOnboarding,
    // No old op has an auto batch or an opening count, but a rebuild keeps the rule simple: new
    // projection tables are always filled from the ops.
    rebuildProjections: true,
  },
  {
    id: 6,
    name: 'products.kind: medicine or a non-medicine kind (pilot onboarding P1b)',
    up: addProductKind,
    // Every product that exists is a medicine (the column default); no old op carries a kind.
  },
  {
    id: 7,
    name: 'products.lifecycle: active, discontinued or removed (P1c)',
    up: addProductLifecycle,
    // No old op removes or discontinues a product; an old switched-off product becomes discontinued
    // here, and a rebuild reaches the same state (product.upserted with active:false does it too).
  },
  {
    id: 8,
    name: 'expiry banner: batches(expiry_date) index and expiry_acks projection (EX1)',
    up: addExpiryBanner,
    // No old op is an expiry answer, so the new table starts empty either way.
  },
  {
    id: 9,
    name: 'patients, patient_contacts and sales.patient_id (PT1)',
    up: addPatients,
    // No old op is a patient op or carries a patient id, so there is nothing to replay.
  },
  {
    id: 10,
    name: 'sync_state, sync_local and the sync_conflicts projection (SY1, ADR-025)',
    // A preview build of SY1 once numbered this step 9: such a test database never ran PT1's
    // step, so make sure of it here (every statement of it is repeatable).
    up: async (trx) => {
      await addPatients(trx);
      await addSyncState(trx);
    },
    // Sync made some projection rules order-free (alert, expiry-answer and backup ties; a
    // customer's creation time is always an ISO time): rebuild once so this device holds exactly
    // what a device building from the same ops holds.
    rebuildProjections: true,
  },
  {
    id: 11,
    name: 'prescriptions, prescription_items and prescription_images (PT1 part B)',
    // A PT1 preview build numbered this step 10 and never ran sync's step: such a database is at
    // version 10 with the prescription tables but no sync tables, so this step makes sure of those
    // too (every statement of both is repeatable), and rebuilds once like sync's own step does.
    up: async (trx) => {
      await addPrescriptions(trx);
      await addSyncState(trx);
    },
    // No old op is a prescription op, so those tables start empty either way; the rebuild is for the
    // order-free projection rules sync's step introduced (a no-op rebuild when step 10 just ran).
    rebuildProjections: true,
  },
  {
    id: 12,
    name: 'indexes for the next receipt and document number (R1-P1)',
    up: (trx) => addDocumentNumberIndexes(trx),
  },
  {
    id: 13,
    name: 'drop idx_ops_device_seq, a copy of the UNIQUE(device_id, seq) index (R1-P7)',
    // The UNIQUE constraint's own index holds the same columns in the same order, so every query
    // that used this one uses that one instead; each op written updated both. No data changes.
    up: async (trx) => {
      await sql`DROP INDEX IF EXISTS idx_ops_device_seq`.execute(trx);
    },
  },
  {
    id: 14,
    name: 'index of the shelf counts in ops by batch (R1-P4)',
    // Only ops that carry a shelf count are in it (a partial index), so it stays small and a sale
    // writes nothing to it. Stock Review finds a batch's counts by a seek on it. No data changes.
    up: (trx) => addStockCountIndex(trx),
  },
  {
    id: 15,
    name: 'local_sign_in_attempts: wrong sign-in tries kept on this device',
    // Device-local, not a projection: a rebuild leaves it alone and backups skip it. No data changes.
    up: async (trx) => {
      await sql`
        CREATE TABLE IF NOT EXISTS local_sign_in_attempts (
          key TEXT PRIMARY KEY NOT NULL,
          failures INTEGER NOT NULL,
          lock_remaining_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        )
      `.execute(trx);
    },
  },
  {
    id: 16,
    name: 'local_pins: PINs kept on this device',
    // Device-local, not a projection: a rebuild leaves it alone and backups skip it. No data changes.
    up: async (trx) => {
      await sql`
        CREATE TABLE IF NOT EXISTS local_pins (
          user_id TEXT PRIMARY KEY NOT NULL,
          pin_hash TEXT NOT NULL,
          set_at TEXT NOT NULL
        )
      `.execute(trx);
    },
  },
  {
    id: 17,
    name: 'sales.number unique: one sale for each receipt or invoice number',
    // Adds an index and tells apart old repeats as the projection would: no rebuild needed.
    up: addUniqueSaleNumbers,
  },
  {
    id: 18,
    name: 'users signing keys: people sign their changes to users, roles and settings',
    // No op written before this step carries a key, so the empty columns are already right.
    up: async (trx) => {
      const cols = await sql<{ name: string }>`PRAGMA table_info(users)`.execute(trx);
      const has = (name: string) => cols.rows.some((c) => c.name === name);
      if (!has('signing_public_key')) {
        await sql`ALTER TABLE users ADD COLUMN signing_public_key TEXT`.execute(trx);
      }
      if (!has('signing_key_wrapped')) {
        await sql`ALTER TABLE users ADD COLUMN signing_key_wrapped TEXT`.execute(trx);
      }
      // Device-local, like local_pins: what this device restored with a placeholder payload.
      await sql`
        CREATE TABLE IF NOT EXISTS local_restored_ops (
          op_id TEXT PRIMARY KEY NOT NULL,
          restore_id TEXT NOT NULL,
          payload_digest TEXT NOT NULL
        )
      `.execute(trx);
    },
  },
];

export const LATEST_SCHEMA_VERSION = LEDGER_MIGRATIONS[LEDGER_MIGRATIONS.length - 1]?.id ?? 0;

/**
 * The projection checkpoint's journal (ADR-025 §7: `ckpt_*` tables and triggers, built by the core
 * from the current schema) is dropped before any schema step runs, so no step trips over a trigger
 * naming an old column. The core rebuilds it when the bus opens; the checkpoint is gone with it.
 */
async function dropCheckpointJournal(db: Kysely<LedgerDatabase>): Promise<void> {
  const objs = await sql<{ type: string; name: string }>`
    SELECT type, name FROM sqlite_master
    WHERE type IN ('trigger', 'table') AND substr(name, 1, 5) = 'ckpt_'
  `.execute(db);
  for (const o of objs.rows.filter((r) => r.type === 'trigger')) {
    await sql.raw(`DROP TRIGGER IF EXISTS "${o.name.replace(/"/g, '')}"`).execute(db);
  }
  for (const o of objs.rows.filter((r) => r.type === 'table')) {
    await sql.raw(`DROP TABLE IF EXISTS "${o.name.replace(/"/g, '')}"`).execute(db);
  }
  const local = await sql<{ n: number }>`
    SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sync_local'
  `.execute(db);
  if (Number(local.rows[0]?.n ?? 0) > 0) {
    await sql`DELETE FROM sync_local WHERE key = 'projection_checkpoint'`.execute(db);
  }
}

/**
 * Brings the database to the newest schema. Safe to call on every start, on a new file, on a
 * database written before versioning existed (version 0 with tables already there) and again
 * after an interrupted run.
 *
 * A database that is NEWER than this build (someone installed an older app over newer data) is
 * refused: running old code over a schema it does not know risks silent corruption.
 */
export async function runLedgerMigrations(
  db: Kysely<LedgerDatabase>,
  options: MigrationOptions = {},
): Promise<MigrationReport> {
  const list = options.migrations ?? LEDGER_MIGRATIONS;
  list.forEach((m, i) => {
    if (m.id !== i + 1) throw new Error(`Migrations must be numbered 1..n in order (got ${m.id})`);
  });
  const latest = list[list.length - 1]?.id ?? 0;
  const from = await readSchemaVersion(db);
  if (from > latest) {
    throw new Error(
      `This database is at schema version ${from}, newer than this app understands (${latest}). ` +
        'Install the newest version of the app; do not open this data with an older one.',
    );
  }
  const applied: string[] = [];
  const pending = list.slice(from);
  if (pending.length > 0) await dropCheckpointJournal(db);
  // A ledger with no ops has nothing to replay, so a step that changes projections needs no rebuild
  // function on a new database (the tests and the first start). Asked when first needed: on a new
  // database the `ops` table only exists once the baseline step has run.
  const hasOps = async (): Promise<boolean> =>
    (await sql<{ n: number }>`SELECT COUNT(*) AS n FROM ops`.execute(db)).rows[0]?.n !== 0;
  for (let i = 0; i < pending.length; i += 1) {
    const m = pending[i];
    if (!m) continue;
    const wantsRebuild =
      m.rebuildProjections === true && (options.rebuild !== undefined || (await hasOps()));
    if (!wantsRebuild) {
      await db.transaction().execute(async (trx) => {
        await m.up(trx);
        await writeSchemaVersion(trx, m.id);
      });
      applied.push(`${String(m.id)}: ${m.name}`);
      continue;
    }
    if (!options.rebuild) {
      throw new Error(
        `Migration ${String(m.id)} (${m.name}) needs a projection rebuild, none was given`,
      );
    }
    // The rebuild replays every op with TODAY's code, so it must run on the FINAL schema: a table or
    // column added by a later step has to exist first. So from the first step that needs a rebuild,
    // every remaining step runs its (idempotent) `up`, then ONE rebuild, and only then is the newest
    // version recorded. A power cut anywhere in between leaves the old version, and the next start
    // repeats the same steps.
    for (const r of pending.slice(i)) {
      await db.transaction().execute((trx) => r.up(trx));
      applied.push(`${String(r.id)}: ${r.name}`);
    }
    await options.rebuild(db);
    await writeSchemaVersion(db, latest);
    break;
  }
  return { from, to: Math.max(from, latest), applied };
}

/**
 * Databases created before `notification_outbox_alerts` existed hold outbox rows without
 * projection rows. Fill them in. It runs inside the migration transaction (a power cut part way
 * leaves nothing half written), and it selects exactly the outbox rows that still have no
 * projection row, so a repeat picks up where any earlier run stopped. `INSERT OR IGNORE` keeps a
 * repeat harmless.
 */
async function backfillOutboxAlerts(trx: Trx): Promise<void> {
  const pending = await sql<{
    id: string;
    user_id: string;
    kind: string;
    alert_ids_json: string;
  }>`
    SELECT o.id, o.user_id, o.kind, o.alert_ids_json
    FROM notification_outbox o
    WHERE o.alert_ids_json <> '[]'
      AND NOT EXISTS (SELECT 1 FROM notification_outbox_alerts a WHERE a.outbox_id = o.id)
  `.execute(trx);
  for (const r of pending.rows) {
    for (const alertId of JSON.parse(r.alert_ids_json) as string[]) {
      await sql`
        INSERT OR IGNORE INTO notification_outbox_alerts (outbox_id, alert_id, user_id, kind)
        VALUES (${r.id}, ${alertId}, ${r.user_id}, ${r.kind})
      `.execute(trx);
    }
  }
}

/**
 * M13 review fix: `sale_lines.movement_id` links a no-stock (negative-stock) line to the stock
 * movement it wrote, so a report can cost it from the delivery that later covered it.
 *
 * The column, the backfill and the index are ONE migration transaction: a power cut between the
 * ALTER and the backfill (the M13 carry-over) rolls the ALTER back too, so a half-migrated
 * database cannot exist. The backfill is also resumable by itself (it only touches rows still
 * NULL).
 *
 * Exact backfill: the id is in the payload of the `sale.completed` op that wrote the line, so each
 * old line gets precisely its own movement (no guessing from dates and quantities, which left
 * lines unlinked when one sale held two no-stock lines of the same product).
 */
async function addSaleLineMovementId(trx: Trx): Promise<void> {
  const cols = await sql<{ name: string }>`PRAGMA table_info(sale_lines)`.execute(trx);
  if (!cols.rows.some((c) => c.name === 'movement_id')) {
    await sql`ALTER TABLE sale_lines ADD COLUMN movement_id TEXT`.execute(trx);
  }
  const todo = await sql<{ id: string; sale_id: string }>`
    SELECT id, sale_id FROM sale_lines WHERE batch_id IS NULL AND movement_id IS NULL
  `.execute(trx);
  if (todo.rows.length > 0) {
    const saleIds = new Set(todo.rows.map((r) => r.sale_id));
    const ops = await sql<{ payload: string }>`
      SELECT payload FROM ops WHERE type = 'sale.completed'
    `.execute(trx);
    const movementByLine = new Map<string, string>();
    for (const o of ops.rows) {
      let p: { saleId?: string; lines?: { lineId?: string; movementId?: string }[] };
      try {
        p = JSON.parse(o.payload) as typeof p;
      } catch {
        continue;
      }
      if (!p.saleId || !saleIds.has(p.saleId)) continue;
      for (const l of p.lines ?? []) {
        if (l.lineId && l.movementId) movementByLine.set(l.lineId, l.movementId);
      }
    }
    for (const r of todo.rows) {
      const movementId = movementByLine.get(r.id);
      if (movementId) {
        await sql`UPDATE sale_lines SET movement_id = ${movementId} WHERE id = ${r.id}`.execute(
          trx,
        );
      }
    }
  }
  await sql`CREATE INDEX IF NOT EXISTS idx_sale_lines_movement ON sale_lines (movement_id) WHERE batch_id IS NULL`.execute(
    trx,
  );
}

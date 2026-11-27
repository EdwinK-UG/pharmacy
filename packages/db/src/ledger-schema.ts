import { sql, type Kysely } from 'kysely';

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

export interface SalesTable {
  id: string;
  number: string;
  branch_id: string;
  device_id: string;
  cashier_id: string;
  customer_id: string | null;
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

export interface LedgerDatabase {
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
}

export async function runLedgerMigrations(db: Kysely<LedgerDatabase>): Promise<void> {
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
      label_instructions TEXT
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
}

import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import type { LedgerCommand } from './command-bus.js';
import { LOCKED_CREDENTIAL_HASH } from './credentials.js';
import { type LedgerOpType, validateOpPayload } from './ops.js';

export const START_OVER_SETUP_OPS: ReadonlySet<LedgerOpType> = new Set([
  'licence.installed',
  'eula.accepted',
  'user.created',
  'user.updated',
  'role.permissions_set',
  'generic.upserted',
  'product.upserted',
  'product_unit.upserted',
  'product_barcode.upserted',
  'supplier.upserted',
  'location.upserted',
  'supplier.alias_learned',
  'supplier.template_saved',
  'setting.changed',
  'price_list.upserted',
  'price_list_item.set',
  'customer.upserted',
  'alert_rule.set',
  'notification_pref.set',
]);

export type StartOverMode = 'keep' | 'everything';
export interface StartOverSnapshot {
  ownerId: string;
  ownerName: string;
  licence: { licenceJson: string; installedAt: string };
  setup: LedgerCommand[];
}

type Db = Kysely<LedgerDatabase>;

/** Refuse to reset a ledger whose device chain may already be on a relay. */
export async function hasStartOverSyncHistory(db: Db, deviceId: string): Promise<boolean> {
  const remote = await db
    .selectFrom('ops')
    .select('id')
    .where('device_id', '!=', deviceId)
    .limit(1)
    .executeTakeFirst();
  if (remote) return true;
  const position = await db
    .selectFrom('sync_state')
    .select('device_id')
    .limit(1)
    .executeTakeFirst();
  if (position) return true;
  const transport = await db
    .selectFrom('sync_local')
    .select('key')
    .where((eb) => eb.or([eb('key', 'like', 'transport.%'), eb('key', 'like', 'lan.hub.%')]))
    .limit(1)
    .executeTakeFirst();
  return transport !== undefined;
}

/** Reconstruct commands from current projections, without carrying the old op log. */
export async function buildStartOverSnapshot(
  db: Db,
  deviceId: string,
  ownerId: string,
  mode: StartOverMode,
  options: { sharedReset?: boolean } = {},
): Promise<StartOverSnapshot> {
  return db.transaction().execute(async (trx) => {
    if (!options.sharedReset && (await hasStartOverSyncHistory(trx, deviceId)))
      throw new Error(
        'This ledger has sync history. Starting over a shared pharmacy comes in a later update.',
      );
    const owner = await trx
      .selectFrom('users')
      .select(['id', 'display_name'])
      .where('id', '=', ownerId)
      .where('active', '=', 1)
      .where('role', '=', 'owner')
      .executeTakeFirst();
    if (!owner) throw new Error('Only the owner can start over.');
    const row = await trx
      .selectFrom('licence_state')
      .select(['raw_json', 'installed_at'])
      .where('id', '=', 'current')
      .executeTakeFirst();
    if (!row) throw new Error('The installed licence could not be read.');
    const licence = { licenceJson: row.raw_json, installedAt: row.installed_at };
    const setup: LedgerCommand[] = [];
    validateOpPayload('licence.installed', licence);
    if (mode === 'keep') await readSetup(trx, ownerId, setup);
    return { ownerId, ownerName: owner.display_name, licence, setup };
  });
}

async function readSetup(db: Db, ownerId: string, setup: LedgerCommand[]) {
  function add<T extends LedgerOpType>(type: T, payload: unknown): void {
    setup.push({ type, payload: validateOpPayload(type, payload) });
  }
  const eula = await db
    .selectFrom('eula_acceptances')
    .selectAll()
    .orderBy('accepted_at', 'desc')
    .executeTakeFirst();
  if (eula)
    add('eula.accepted', {
      eulaVersion: eula.eula_version,
      textHash: eula.text_hash,
      licenceId: eula.licence_id,
      acceptedByName: eula.accepted_by,
      acceptedAt: eula.accepted_at,
    });

  const users = await db.selectFrom('users').selectAll().orderBy('id').execute();
  // The normal first-user check requires an owner. Use the owner who asked for this reset.
  const first = users.find((u) => u.id === ownerId);
  if (!first) throw new Error('The owner could not be read.');
  for (const u of [first, ...users.filter((row) => row.id !== ownerId)]) {
    if (!u.pin_hash)
      throw new Error('A user has no saved PIN. Set up their PIN before keeping users.');
    add('user.created', {
      userId: u.id,
      displayName: u.display_name,
      role: u.role,
      initials: u.initials,
      // PINs stay on the device where they were set: after starting over, each person sets theirs
      // again on this till (the owner with their password).
      pinHash: LOCKED_CREDENTIAL_HASH,
      passwordHash: u.password_hash,
      createdAt: u.created_at,
    });
    if (!u.active) add('user.updated', { userId: u.id, fields: { active: false } });
  }
  for (const r of await db.selectFrom('role_permissions').selectAll().orderBy('role').execute())
    add('role.permissions_set', {
      role: r.role,
      allow: JSON.parse(r.allow_json),
      request: JSON.parse(r.request_json),
    });

  for (const g of await db.selectFrom('generics').selectAll().orderBy('id').execute())
    add('generic.upserted', {
      genericId: g.id,
      fields: { innName: g.inn_name, synonyms: JSON.parse(g.synonyms) },
    });

  const products = await db
    .selectFrom('products')
    .selectAll()
    .where('lifecycle', '<>', 'removed')
    .orderBy('id')
    .execute();
  const productIds = new Set(products.map((p) => p.id));
  for (const p of products)
    add('product.upserted', {
      productId: p.id,
      fields: {
        genericId: p.generic_id,
        brandName: p.brand_name,
        strengthValue: p.strength_value,
        strengthUnit: p.strength_unit,
        dosageForm: p.dosage_form,
        route: p.route,
        manufacturer: p.manufacturer,
        ndaRegNo: p.nda_reg_no,
        regClass: p.reg_class,
        kind: p.kind,
        isControlled: Boolean(p.is_controlled),
        coldChain: Boolean(p.cold_chain),
        storageNote: p.storage_note,
        therapeuticClass: p.therapeutic_class,
        lasaFlag: Boolean(p.lasa_flag),
        active: Boolean(p.active),
        vatCode: p.vat_code,
        efrisCommodityCode: p.efris_commodity_code,
      },
    });
  for (const u of await db
    .selectFrom('product_units')
    .selectAll()
    .orderBy('product_id')
    .orderBy('level')
    .execute()) {
    if (productIds.has(u.product_id))
      add('product_unit.upserted', {
        productId: u.product_id,
        level: u.level,
        name: u.name,
        baseQty: u.base_qty,
        sellPriceUgx: u.sell_price,
        barcode: u.barcode,
        splittable: Boolean(u.splittable),
      });
  }
  for (const b of await db.selectFrom('product_barcodes').selectAll().orderBy('id').execute()) {
    if (productIds.has(b.product_id))
      add('product_barcode.upserted', {
        barcodeId: b.id,
        productId: b.product_id,
        code: b.code,
        symbology: b.symbology,
        unitLevel: b.unit_level,
      });
  }
  for (const s of await db.selectFrom('suppliers').selectAll().orderBy('id').execute())
    add('supplier.upserted', {
      supplierId: s.id,
      fields: {
        name: s.name,
        tin: s.tin,
        phone: s.phone,
        email: s.email,
        address: s.address,
        returnPolicyMonths: s.return_policy_months,
        active: Boolean(s.active),
      },
    });
  for (const l of await db.selectFrom('locations').selectAll().orderBy('id').execute())
    add('location.upserted', {
      locationId: l.id,
      fields: {
        branchId: l.branch_id,
        code: l.code,
        name: l.name,
        kind: l.kind,
        active: Boolean(l.active),
      },
    });
  for (const a of await db.selectFrom('supplier_aliases').selectAll().orderBy('id').execute()) {
    if (productIds.has(a.product_id))
      add('supplier.alias_learned', {
        aliasId: a.id,
        supplierId: a.supplier_id,
        supplierCode: a.supplier_code,
        productId: a.product_id,
        normalizedDescription: a.normalized_description,
        unitLevel: a.unit_level,
        createdAt: a.created_at,
      });
  }
  for (const t of await db
    .selectFrom('supplier_import_templates')
    .selectAll()
    .orderBy('id')
    .execute())
    add('supplier.template_saved', {
      templateId: t.id,
      supplierId: t.supplier_id,
      name: t.name,
      sourceKind: t.source_kind,
      columnMapJson: t.column_map_json,
      updatedAt: t.updated_at,
    });

  for (const s of await db.selectFrom('settings').selectAll().orderBy('key').execute())
    add('setting.changed', { key: s.key, value: JSON.parse(s.value_json) });
  for (const p of await db.selectFrom('price_lists').selectAll().orderBy('id').execute())
    add('price_list.upserted', {
      priceListId: p.id,
      fields: {
        name: p.name,
        kind: p.kind,
        active: Boolean(p.active),
      },
    });
  for (const i of await db
    .selectFrom('price_list_items')
    .selectAll()
    .orderBy('price_list_id')
    .orderBy('product_id')
    .orderBy('unit_level')
    .orderBy('min_qty')
    .execute()) {
    if (productIds.has(i.product_id))
      add('price_list_item.set', {
        priceListId: i.price_list_id,
        productId: i.product_id,
        unitLevel: i.unit_level,
        minQty: i.min_qty,
        priceUgx: i.price,
      });
  }
  for (const c of await db.selectFrom('customers').selectAll().orderBy('id').execute())
    add('customer.upserted', {
      customerId: c.id,
      createdAt: c.created_at,
      fields: {
        name: c.name,
        type: c.type,
        contactName: c.contact_name,
        phone: c.phone,
        email: c.email,
        address: c.address,
        route: c.route,
        tin: c.tin,
        licenceNo: c.licence_no,
        licenceExpiry: c.licence_expiry,
        priceListId: c.price_list_id,
        creditLimitUgx: c.credit_limit,
        termsDays: c.terms_days,
        minShelfLifeMonths: c.min_shelf_life_months,
        repUserId: c.rep_user_id,
        active: Boolean(c.active),
      },
    });
  for (const r of await db
    .selectFrom('alert_rules')
    .selectAll()
    .orderBy('kind')
    .orderBy('scope_type')
    .orderBy('scope_id')
    .execute()) {
    if (r.scope_type !== 'product' || productIds.has(r.scope_id))
      add('alert_rule.set', {
        kind: r.kind,
        active: Boolean(r.active),
        scopeType: r.scope_type,
        scopeId: r.scope_id || null,
        params: JSON.parse(r.params_json),
      });
  }
  for (const p of await db
    .selectFrom('notification_prefs')
    .selectAll()
    .orderBy('user_id')
    .orderBy('alert_type')
    .execute())
    add('notification_pref.set', {
      userId: p.user_id,
      alertType: p.alert_type,
      prefs: JSON.parse(p.prefs_json),
    });
}

import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';
import { isStockReviewResolution } from './stock-review-metadata.js';

/**
 * Roles and permissions (PLAN §2.1, §13). Pure data and functions: no database, no UI.
 *
 * - A **permission** is one thing a person may do. Every ledger op type maps to the permission(s)
 *   it needs (`requiredPermissions`); the command bus refuses the op when the acting user lacks
 *   them. Role checks are therefore enforced in the command layer, not only in the UI.
 * - A role either **allows** a permission outright, or lets its holder **request** it: the op then
 *   needs a second user who has it outright (an *approver*, who enters their PIN at the counter).
 *   This is the one mechanism behind every "manager PIN" prompt (discounts, voids, refunds,
 *   negative stock, credit limits).
 * - These are the owner's business controls. They are NOT regulatory rules and they log nothing
 *   extra: the op ledger already records who acted and who approved (REVIEW_GUIDE §2).
 */

/**
 * The reserved principal for background upkeep (alerts and the e-mail outbox) so they keep
 * running while the till is locked. It is not a user, can never sign in or approve, and
 * `authorizeOp` accepts it only for `SYSTEM_PRINCIPAL_OPS`.
 */
export const SYSTEM_PRINCIPAL_ID = 'system:upkeep';

export const SYSTEM_PRINCIPAL_OPS: readonly LedgerOpType[] = [
  'alert.raised',
  'alert.resolved',
  'outbox.queued',
  'outbox.status_changed',
  // Scheduled backups run while the till is locked; a restore is proven by the backup key, not a
  // sign-in (ADR-011 §5). Neither can sign anyone in or approve anything.
  'backup.completed',
  'ledger.restored',
  // A restore re-applies the erasures this PC had made before it (ADR-024 section 6).
  'patient.erased',
];

export function isSystemPrincipal(userId: string): boolean {
  return userId === SYSTEM_PRINCIPAL_ID;
}

export const ROLES = [
  'owner',
  'pharmacist',
  'dispenser',
  'cashier',
  'stock_clerk',
  'sales_rep',
  'credit_controller',
] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  pharmacist: 'Pharmacist-in-charge',
  dispenser: 'Dispenser / technician',
  cashier: 'Cashier',
  stock_clerk: 'Stock clerk',
  sales_rep: 'Sales rep (wholesale)',
  credit_controller: 'Credit controller',
};

/** Roles that must have a password as well as a PIN (PLAN §13: "a password for admin roles"). */
export const PASSWORD_ROLES: readonly Role[] = ['owner', 'pharmacist'];

/** Roles that count as a registered pharmacist for the pharmacist-on-duty rule. */
export const PHARMACIST_ROLES: readonly Role[] = ['pharmacist'];

/** Roles that may change a medicine's class once it is set (Ed, 2026-12-13). */
export const CLASS_CHANGE_ROLES: readonly Role[] = ['owner', 'pharmacist'];

/** True when someone with this role may change a medicine's class that is already set. */
export function mayChangeSetClass(role: Role | null | undefined): boolean {
  return role !== null && role !== undefined && CLASS_CHANGE_ROLES.includes(role);
}

export const PERMISSIONS = [
  'sale.create',
  'sale.discount',
  'sale.void',
  'sale.refund',
  'stock.negative_override',
  'shift.manage',
  'catalogue.edit',
  'catalogue.price',
  'catalogue.remove',
  'stock.receive',
  'stock.adjust',
  'stock.writeoff',
  'stock.release',
  'wholesale.invoice',
  'wholesale.payment',
  'wholesale.return',
  'wholesale.credit_override',
  'customer.edit',
  'patients.lookup',
  'patients.view',
  'patients.edit',
  'patients.erase',
  'alerts.use',
  'alerts.configure',
  'duty.sign_in',
  'audit.view',
  'costs.view',
  'reports.view',
  'settings.manage',
  'users.manage',
  'roles.manage',
  'data.export',
  'backup.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export function isPermission(value: string): value is Permission {
  return (PERMISSIONS as readonly string[]).includes(value);
}

export const PERMISSION_LABELS: Record<Permission, string> = {
  'sale.create': 'Make retail sales and take payment',
  'sale.discount': 'Give discounts',
  'sale.void': 'Void a completed sale',
  'sale.refund': 'Refund a sale',
  'stock.negative_override': 'Sell with no stock on the system',
  'shift.manage': 'Open and close cash shifts',
  'catalogue.edit': 'Add and edit products, suppliers and locations',
  'catalogue.price': 'Change selling prices and price lists',
  'catalogue.remove': 'Remove, discontinue or reactivate a product',
  'stock.receive': 'Receive stock (GRN)',
  'stock.adjust': 'Count and adjust stock, quarantine batches',
  'stock.writeoff': 'Write off expired or damaged stock, or return it to the supplier',
  'stock.release': 'Release a recalled, quarantined, expired or damaged batch back to sale',
  'wholesale.invoice': 'Issue wholesale invoices and delivery notes',
  'wholesale.payment': 'Record payments on account',
  'wholesale.return': 'Post customer returns',
  'wholesale.credit_override': 'Approve sales over a credit limit',
  'customer.edit': 'Add and edit customer accounts',
  'patients.lookup':
    'Find a patient and add a new one by name and phone (no health details, no changes to existing records)',
  'patients.view': 'Open patient records, including health details and purchase history',
  'patients.edit': 'Edit patient records, health details and consents',
  'patients.erase': 'Erase (anonymise) a patient record on request',
  'alerts.use': 'Use the notification centre',
  'alerts.configure': 'Set alert rules',
  'duty.sign_in': 'Sign in as the pharmacist on duty',
  'audit.view': 'View the audit trail',
  'costs.view': 'See costs and profit',
  'reports.view': 'Open business reports (sales, stock, receivables) and export them',
  'settings.manage': 'Change owner settings',
  'users.manage': 'Manage users and PINs',
  'roles.manage': 'Edit what each role may do',
  'data.export': 'Export all pharmacy data (customers, sales and history)',
  'backup.manage': 'Set up, run and restore encrypted backups',
};

export interface RolePermissionSet {
  /** The role's members may do these on their own. */
  allow: readonly Permission[];
  /** The role's members may do these only with an approver who has them in `allow`. */
  request: readonly Permission[];
}

const COUNTER_APPROVALS: readonly Permission[] = [
  'sale.discount',
  'sale.void',
  'sale.refund',
  'stock.negative_override',
];

/** Built-in defaults (PLAN §2.1). The owner can override a role with a `role.permissions_set` op. */
export const DEFAULT_ROLE_PERMISSIONS: Record<Role, RolePermissionSet> = {
  owner: { allow: PERMISSIONS, request: [] },
  pharmacist: {
    allow: PERMISSIONS.filter(
      (p) =>
        p !== 'users.manage' &&
        p !== 'roles.manage' &&
        p !== 'data.export' &&
        p !== 'backup.manage' &&
        p !== 'settings.manage' &&
        p !== 'wholesale.credit_override' &&
        p !== 'patients.erase',
    ),
    request: ['wholesale.credit_override', 'patients.erase'],
  },
  dispenser: {
    allow: [
      'sale.create',
      'shift.manage',
      'catalogue.edit',
      'stock.receive',
      'wholesale.invoice',
      'wholesale.payment',
      'wholesale.return',
      'customer.edit',
      'patients.lookup',
      'alerts.use',
    ],
    request: [...COUNTER_APPROVALS, 'wholesale.credit_override'],
  },
  cashier: {
    allow: ['sale.create', 'shift.manage', 'wholesale.payment', 'patients.lookup', 'alerts.use'],
    request: COUNTER_APPROVALS,
  },
  stock_clerk: {
    allow: ['catalogue.edit', 'stock.receive', 'stock.adjust', 'alerts.use'],
    request: ['stock.writeoff', 'stock.release'],
  },
  sales_rep: {
    allow: ['wholesale.invoice', 'customer.edit', 'alerts.use'],
    request: ['sale.discount', 'wholesale.credit_override'],
  },
  credit_controller: {
    allow: ['wholesale.payment', 'wholesale.return', 'customer.edit', 'alerts.use'],
    request: ['wholesale.credit_override'],
  },
};

export type RolePermissionTable = Record<Role, RolePermissionSet>;

/** Defaults merged with the owner's stored overrides. The owner role can never be reduced. */
export function resolveRolePermissions(
  overrides: ReadonlyMap<string, RolePermissionSet> | undefined,
): RolePermissionTable {
  const table = { ...DEFAULT_ROLE_PERMISSIONS };
  if (!overrides) return table;
  for (const role of ROLES) {
    if (role === 'owner') continue;
    const o = overrides.get(role);
    if (o) table[role] = o;
  }
  return table;
}

export type PermissionDecision = 'allow' | 'needs_approval' | 'deny';

/** What a role may do with one permission, on its own. */
export function roleDecision(
  table: RolePermissionTable,
  role: Role,
  permission: Permission,
): PermissionDecision {
  const set = table[role];
  if (set.allow.includes(permission)) return 'allow';
  if (set.request.includes(permission)) return 'needs_approval';
  return 'deny';
}

export function roleCan(table: RolePermissionTable, role: Role, permission: Permission): boolean {
  return roleDecision(table, role, permission) === 'allow';
}

/** Roles that may approve `permission` for someone else. */
export function rolesThatCan(table: RolePermissionTable, permission: Permission): Role[] {
  return ROLES.filter((r) => roleCan(table, r, permission));
}

export interface PermissionRequirement {
  permission: Permission;
  /** Why it is needed, shown in the "approval required" prompt. */
  reason: string;
}

/**
 * Which user is allowed to be named in the payload instead of the actor ("self" ops). A user can
 * always change their own PIN or password and their own notification preferences.
 */
export function selfTarget(type: LedgerOpType, payload: unknown): string | null {
  switch (type) {
    case 'user.credential_set':
    case 'notification_pref.set':
    case 'alert.read':
    case 'alert.dismissed':
      return (payload as { userId: string }).userId;
    case 'duty.started':
      return (payload as { userId: string }).userId;
    default:
      return null;
  }
}

/**
 * Stock that leaves the pharmacy without a sale needs `stock.writeoff`. A return to the supplier
 * is one too (R1-M3): with only `stock.adjust` a stock clerk could send any amount away unapproved.
 */
const WRITEOFF_MOVEMENTS: ReadonlySet<string> = new Set([
  'expire_writeoff',
  'damage',
  'dispose',
  'return_supplier',
]);

/**
 * The permissions an op needs, derived from its type and payload. An empty list means any active
 * user may issue it. Exhaustive over every op type, so adding an op without deciding who may do
 * it is a compile error.
 */
export function requiredPermissions(type: LedgerOpType, payload: unknown): PermissionRequirement[] {
  const need = (permission: Permission, reason: string): PermissionRequirement => ({
    permission,
    reason,
  });
  const reqs: Record<LedgerOpType, () => PermissionRequirement[]> = {
    'generic.upserted': () => [need('catalogue.edit', 'Edit the catalogue')],
    'product.upserted': () => {
      const p = payload as LedgerOpPayloadMap['product.upserted'];
      // Switching a product on or off is discontinuing or reactivating it.
      return p.fields.active === undefined
        ? [need('catalogue.edit', 'Edit the catalogue')]
        : [
            need('catalogue.edit', 'Edit the catalogue'),
            need('catalogue.remove', 'Switch a product on or off'),
          ];
    },
    'product.removed': () => [need('catalogue.remove', 'Remove a product')],
    'product.discontinued': () => [need('catalogue.remove', 'Discontinue a product')],
    'product.reactivated': () => [need('catalogue.remove', 'Reactivate a product')],
    'product_unit.upserted': () => [
      need('catalogue.edit', 'Edit the catalogue'),
      need('catalogue.price', 'Set a selling price'),
    ],
    'product_barcode.upserted': () => [need('catalogue.edit', 'Edit the catalogue')],
    'supplier.upserted': () => [need('catalogue.edit', 'Edit suppliers')],
    'location.upserted': () => [need('catalogue.edit', 'Edit locations')],
    'batch.received': () =>
      (payload as LedgerOpPayloadMap['batch.received']).stockCount
        ? [need('stock.adjust', 'Record found stock')]
        : [need('stock.receive', 'Receive stock')],
    'batch.status_changed': () => [need('stock.adjust', 'Change a batch status')],
    'stock.moved': () => {
      const p = payload as LedgerOpPayloadMap['stock.moved'];
      if (p.movementType === 'return_supplier') {
        return [need('stock.writeoff', 'Return stock to the supplier')];
      }
      return WRITEOFF_MOVEMENTS.has(p.movementType)
        ? [need('stock.writeoff', 'Write off stock')]
        : [need('stock.adjust', 'Adjust stock')];
    },
    'opening_stock.counted': () => [need('stock.adjust', 'Count opening stock')],
    'opening_stock.voided': () => [need('stock.adjust', 'Correct an opening stock count')],
    'opening_section.finished': () => [need('stock.adjust', 'Finish an opening stock section')],
    'sale.completed': () => {
      const p = payload as LedgerOpPayloadMap['sale.completed'];
      const out = [need('sale.create', 'Complete a sale')];
      if (p.discountUgx > 0 || p.lines.some((l) => l.discountUgx > 0)) {
        out.push(need('sale.discount', 'Discount on this sale'));
      }
      if (p.lines.some((l) => l.batchId === null)) {
        out.push(need('stock.negative_override', 'Selling with no stock on the system'));
      }
      return out;
    },
    'sale.refunded': () => [need('sale.refund', 'Refund a sale')],
    'sale.voided': () => [need('sale.void', 'Void a sale')],
    'shift.opened': () => [need('shift.manage', 'Open a shift')],
    'shift.closed': () => [need('shift.manage', 'Close a shift')],
    'grn.posted': () => [need('stock.receive', 'Post a goods received note')],
    'supplier.alias_learned': () => [need('stock.receive', 'Save a supplier product match')],
    'supplier.template_saved': () => [need('stock.receive', 'Save a supplier import template')],
    'setting.changed': () => [need('settings.manage', 'Change an owner setting')],
    'customer.upserted': () => [need('customer.edit', 'Edit a customer account')],
    'patient.upserted': () => {
      const p = payload as LedgerOpPayloadMap['patient.upserted'];
      // The counter may ADD a patient by name and phone (a create carries `createdAt`). Changing an
      // existing patient (even only the name or the number: the next WhatsApp or SMS would go to
      // someone else) is an edit of the record, as is anything beyond name and phone.
      const counterOnly =
        p.createdAt !== undefined &&
        Object.keys(p.fields).every((k) => k === 'name' || k === 'phone');
      return counterOnly
        ? [need('patients.lookup', 'Add a patient')]
        : [need('patients.edit', 'Edit a patient record')];
    },
    'patient.consent_recorded': () => [need('patients.edit', "Record a patient's consent")],
    'patient.accessed': () => [need('patients.view', 'View patient health details or history')],
    // The record of how the counter guide was used on a sale the same person just made.
    'guided_sale.recorded': () => [need('sale.create', 'Record a guided sale')],
    // The structured record of a voice sale the same person just made (ADR-038).
    'voice_sale.recorded': () => [need('sale.create', 'Record a voice sale')],
    'receipt.reprinted': () => [need('sale.create', 'Reprint a receipt')],
    'sync.device_code_shown': () => [need('settings.manage', 'Add a phone or another computer')],
    // Owner only on top of this (`guardUserOp`): the owner role is the root of trust.
    'sync.device_removed': () => [need('settings.manage', 'Remove a device')],
    'patient.contacted': () => [need('patients.lookup', 'Contact a patient')],
    'patient.erased': () => [need('patients.erase', 'Erase a patient record')],
    // Confirming a prescription is a pharmacist's job (s.20 checks); supplying against it is a sale.
    'prescription.recorded': () => [need('patients.edit', 'Record a prescription')],
    'prescription.dispensed': () => [need('sale.create', 'Supply against a prescription')],
    'prescription.items_matched': () => [
      need('sale.create', 'Match prescription lines to products'),
    ],
    'price_list.upserted': () => [need('catalogue.price', 'Edit a price list')],
    'price_list_item.set': () => [need('catalogue.price', 'Change a price list price')],
    'wholesale.invoice_issued': () => {
      const p = payload as LedgerOpPayloadMap['wholesale.invoice_issued'];
      const out = [need('wholesale.invoice', 'Issue a wholesale invoice')];
      if (p.discountUgx > 0) out.push(need('sale.discount', 'Discount on this invoice'));
      // A unit price below the usual price or the minimum margin needs `sale.discount` too. That
      // needs the ledger (price list, unit prices, batch cost), so `authorizeOp` adds it
      // (refineWholesalePriceRequirements, review R4-M1).
      return out;
    },
    'wholesale.payment_received': () => [need('wholesale.payment', 'Record a payment')],
    'wholesale.return_posted': () => [need('wholesale.return', 'Post a customer return')],
    'wholesale.signed_order_received': () => [need('wholesale.invoice', 'Record a signed order')],
    'alert_rule.set': () => [need('alerts.configure', 'Set an alert rule')],
    'alert_rule.removed': () => [need('alerts.configure', 'Remove an alert rule')],
    'alert.raised': () => [need('alerts.use', 'Raise an alert')],
    'alert.resolved': () =>
      isStockReviewResolution(payload)
        ? [need('stock.adjust', 'Confirm the shelf count')]
        : [need('alerts.use', 'Resolve an alert')],
    'alert.read': () => [],
    'alert.dismissed': () => [],
    // Answering the expiry banner is a stock decision, like quarantining a batch.
    'expiry.acknowledged': () => [need('stock.adjust', 'Answer an expiry warning')],
    'notification_pref.set': () => [],
    'outbox.queued': () => [need('alerts.use', 'Queue a notification')],
    'outbox.status_changed': () => [need('alerts.use', 'Update a notification')],
    'user.created': () => [need('users.manage', 'Add a user')],
    'user.updated': () => [need('users.manage', 'Edit a user')],
    'user.credential_set': () => [need('users.manage', "Set another user's PIN or password")],
    'role.permissions_set': () => [need('roles.manage', 'Edit role permissions')],
    'duty.started': () => [need('duty.sign_in', 'Sign in as pharmacist on duty')],
    'duty.ended': () => [],
    'backup.completed': () => [need('backup.manage', 'Record a backup')],
    'ledger.restored': () => [need('backup.manage', 'Restore from a backup')],
    'ledger.started_over': () => [need('backup.manage', 'Start over')],
    'licence.installed': () => [need('settings.manage', 'Install or renew the licence')],
    'eula.accepted': () => [need('settings.manage', 'Accept the licence agreement')],
  };
  return reqs[type]();
}

import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { parseHlc } from './hlc.js';
import { formatUgx, ugx } from './money.js';
import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';
import { patientRef, healthFieldsIn, CONSENT_LABELS, rxRef } from './patients.js';
import { ROLE_LABELS, isRole } from './permissions.js';
import { StockCountSchema } from './stock-review-metadata.js';

/**
 * The audit viewer is GENERATED FROM OPS (PLAN §13): there is no separate audit table to forget
 * to write. Every entry is one ledger op, shown with who did it and who approved it. Business
 * records (sales, voids, refunds, discounts, price changes) are the owner's records and always
 * show. Compliance records exist only for rules the owner switched on, so there is nothing extra
 * to show for a rule that is off (REVIEW_GUIDE §2).
 */

export type AuditCategory =
  | 'sales'
  | 'stock'
  | 'catalogue'
  | 'wholesale'
  | 'patients'
  | 'settings'
  | 'users'
  | 'alerts'
  | 'duty'
  | 'licence'
  | 'backup';

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  sales: 'Sales, voids and refunds',
  stock: 'Stock and receiving',
  catalogue: 'Catalogue and prices',
  wholesale: 'Wholesale desk',
  patients: 'Patients (who looked at or changed health details)',
  settings: 'Owner settings',
  users: 'Users and roles',
  alerts: 'Alerts',
  duty: 'Pharmacist on duty',
  licence: 'Licence and agreement',
  backup: 'Backups and restores',
};

const CATEGORY_BY_TYPE: Record<LedgerOpType, AuditCategory> = {
  'generic.upserted': 'catalogue',
  'product.upserted': 'catalogue',
  'product.removed': 'catalogue',
  'product.discontinued': 'catalogue',
  'product.reactivated': 'catalogue',
  'product_unit.upserted': 'catalogue',
  'product_barcode.upserted': 'catalogue',
  'supplier.upserted': 'catalogue',
  'location.upserted': 'catalogue',
  'price_list.upserted': 'catalogue',
  'price_list_item.set': 'catalogue',
  'batch.received': 'stock',
  'batch.status_changed': 'stock',
  'stock.moved': 'stock',
  'opening_stock.counted': 'stock',
  'opening_stock.voided': 'stock',
  'opening_section.finished': 'stock',
  'grn.posted': 'stock',
  'supplier.alias_learned': 'stock',
  'supplier.template_saved': 'stock',
  'sale.completed': 'sales',
  'sale.refunded': 'sales',
  'sale.voided': 'sales',
  'guided_sale.recorded': 'sales',
  'voice_sale.recorded': 'sales',
  'receipt.reprinted': 'sales',
  'shift.opened': 'sales',
  'shift.closed': 'sales',
  'customer.upserted': 'wholesale',
  'patient.upserted': 'patients',
  'patient.consent_recorded': 'patients',
  'patient.accessed': 'patients',
  'sync.device_code_shown': 'settings',
  'sync.device_removed': 'settings',
  'patient.contacted': 'patients',
  'patient.erased': 'patients',
  'prescription.recorded': 'patients',
  'prescription.dispensed': 'patients',
  'prescription.items_matched': 'patients',
  'wholesale.invoice_issued': 'wholesale',
  'wholesale.payment_received': 'wholesale',
  'wholesale.return_posted': 'wholesale',
  'wholesale.signed_order_received': 'wholesale',
  'setting.changed': 'settings',
  'alert_rule.set': 'alerts',
  'alert_rule.removed': 'alerts',
  'alert.raised': 'alerts',
  'alert.resolved': 'alerts',
  'alert.read': 'alerts',
  'alert.dismissed': 'alerts',
  'expiry.acknowledged': 'stock',
  'notification_pref.set': 'alerts',
  'outbox.queued': 'alerts',
  'outbox.status_changed': 'alerts',
  'user.created': 'users',
  'user.updated': 'users',
  'user.credential_set': 'users',
  'role.permissions_set': 'users',
  'duty.started': 'duty',
  'duty.ended': 'duty',
  'licence.installed': 'licence',
  'eula.accepted': 'licence',
  'backup.completed': 'backup',
  'ledger.restored': 'backup',
  'ledger.started_over': 'backup',
};

/** Alert engine chatter is hidden from the default view (it is still in the ledger). */
export const QUIET_CATEGORIES: readonly AuditCategory[] = ['alerts'];

export function auditCategoryOf(type: string): AuditCategory | null {
  return (CATEGORY_BY_TYPE as Record<string, AuditCategory | undefined>)[type] ?? null;
}

const money = (n: number): string => formatUgx(ugx(n));

/** One short human line per op. Never prints a credential hash. */
export function describeOp(type: string, payload: unknown): string {
  const p = payload as Record<string, unknown>;
  const count = StockCountSchema.safeParse(p?.stockCount);
  if (count.success) {
    const {
      productName,
      batchNo,
      beforeQtyBase,
      afterQtyBase,
      reason,
      note,
      review,
      approvedByActor,
    } = count.data;
    const action = review ? 'Confirmed shelf count' : 'Adjusted stock';
    return `${action}: ${productName}, batch ${batchNo}, ${String(beforeQtyBase)} → ${String(afterQtyBase)} (${reason})${note ? ` · ${note}` : ''}${approvedByActor ? ' · Approved by the acting user' : ''}`;
  }
  switch (type as LedgerOpType) {
    case 'sale.completed': {
      const s = p as LedgerOpPayloadMap['sale.completed'];
      const disc = s.discountUgx > 0 ? `, discount ${money(s.discountUgx)}` : '';
      const neg = s.lines.some((l) => l.batchId === null) ? ', no stock on system' : '';
      return `Sale ${s.number}: ${money(s.totalUgx)} (${String(s.lines.length)} line${s.lines.length === 1 ? '' : 's'}${disc}${neg})`;
    }
    case 'sale.voided': {
      const v = p as LedgerOpPayloadMap['sale.voided'];
      return `Voided sale ${v.originalSaleId}: ${v.reason}`;
    }
    case 'sale.refunded': {
      const r = p as LedgerOpPayloadMap['sale.refunded'];
      return `Refunded sale ${r.originalSaleId}: ${r.reason}`;
    }
    case 'shift.opened':
      return `Opened shift with float ${money((p as LedgerOpPayloadMap['shift.opened']).openingFloatUgx)}`;
    case 'shift.closed': {
      const c = p as LedgerOpPayloadMap['shift.closed'];
      return `Closed shift: counted ${money(c.countedCashUgx)}, expected ${money(c.expectedCashUgx)}`;
    }
    case 'grn.posted': {
      const g = p as LedgerOpPayloadMap['grn.posted'];
      return `GRN ${g.grnNo}: invoice ${g.invoiceNo}, ${money(g.totalUgx)}`;
    }
    case 'batch.received': {
      const b = p as LedgerOpPayloadMap['batch.received'];
      return `Received batch ${b.batchNo} (${String(b.qtyBase)} units)`;
    }
    case 'batch.status_changed': {
      const b = p as LedgerOpPayloadMap['batch.status_changed'];
      return `Batch ${b.batchId} set to ${b.status}${b.reason ? `: ${b.reason}` : ''}`;
    }
    case 'opening_stock.counted': {
      const c = p as LedgerOpPayloadMap['opening_stock.counted'];
      return `Opening stock counted: ${String(c.unitQty)} ${c.unitLevel} of ${c.productId}${c.sectionLabel ? ` (${c.sectionLabel})` : ''}${c.batchAuto ? ', automatic batch id' : ''}${c.counterName ? `, counted by ${c.counterName} on a phone at ${c.countedAt}` : ''}`;
    }
    case 'opening_stock.voided': {
      const v = p as LedgerOpPayloadMap['opening_stock.voided'];
      return `Opening stock line ${v.entryId} taken back${v.reason ? `: ${v.reason}` : ''}`;
    }
    case 'opening_section.finished':
      return `Finished opening stock section ${(p as LedgerOpPayloadMap['opening_section.finished']).sectionId}`;
    case 'stock.moved': {
      const m = p as LedgerOpPayloadMap['stock.moved'];
      return `Stock ${m.movementType}: ${String(m.qtyBase)} units of ${m.productId}${m.reason ? ` (${m.reason})` : ''}`;
    }
    case 'product_unit.upserted': {
      const u = p as LedgerOpPayloadMap['product_unit.upserted'];
      return `Price of ${u.productId} (${u.name}) set to ${money(u.sellPriceUgx)}`;
    }
    case 'price_list_item.set': {
      const i = p as LedgerOpPayloadMap['price_list_item.set'];
      return i.priceUgx === null
        ? `Removed price-list price for ${i.productId}`
        : `Price list price for ${i.productId} (from ${String(i.minQty)}) set to ${money(i.priceUgx)}`;
    }
    case 'product.removed': {
      const r = p as LedgerOpPayloadMap['product.removed'];
      return `Removed product ${r.productId}: ${r.reason}`;
    }
    case 'product.discontinued': {
      const r = p as LedgerOpPayloadMap['product.discontinued'];
      return `Discontinued product ${r.productId}: ${r.reason}`;
    }
    case 'product.reactivated': {
      const r = p as LedgerOpPayloadMap['product.reactivated'];
      return `Reactivated product ${r.productId}: ${r.reason}`;
    }
    case 'product.upserted':
      return `Edited product ${(p as LedgerOpPayloadMap['product.upserted']).productId}`;
    case 'wholesale.invoice_issued': {
      const w = p as LedgerOpPayloadMap['wholesale.invoice_issued'];
      return `Wholesale invoice ${w.number} to ${w.customerName}: ${money(w.totalUgx)}${w.creditUgx > 0 ? ` (${money(w.creditUgx)} on credit)` : ''}`;
    }
    case 'wholesale.payment_received': {
      const w = p as LedgerOpPayloadMap['wholesale.payment_received'];
      return `Payment ${money(w.amountUgx)} received on account ${w.customerId}`;
    }
    case 'wholesale.return_posted': {
      const w = p as LedgerOpPayloadMap['wholesale.return_posted'];
      return `Credit note ${w.number}: ${w.reason}${w.cashRefundUgx > 0 ? ` (paid back ${money(w.cashRefundUgx)}${w.refundMethod && w.refundMethod !== 'cash' ? ` by ${w.refundMethod}` : ''})` : w.excessHandling === 'account_credit' ? ' (kept as account credit)' : ''}`;
    }
    case 'setting.changed': {
      const s = p as LedgerOpPayloadMap['setting.changed'];
      return `Setting ${s.key} = ${String(s.value)}`;
    }
    case 'user.created': {
      const u = p as LedgerOpPayloadMap['user.created'];
      return `Added user ${u.displayName} (${isRole(u.role) ? ROLE_LABELS[u.role] : u.role})`;
    }
    case 'user.updated': {
      const u = p as LedgerOpPayloadMap['user.updated'];
      const parts = Object.entries(u.fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${String(v)}`);
      return `Edited user ${u.userId}: ${parts.join(', ')}`;
    }
    case 'user.credential_set': {
      const u = p as LedgerOpPayloadMap['user.credential_set'];
      return `${u.kind === 'pin' ? 'PIN' : 'Password'} changed for ${u.userId}`;
    }
    case 'role.permissions_set': {
      const r = p as LedgerOpPayloadMap['role.permissions_set'];
      return `Changed what ${isRole(r.role) ? ROLE_LABELS[r.role] : r.role} may do`;
    }
    case 'duty.started':
      return `Pharmacist ${(p as LedgerOpPayloadMap['duty.started']).userId} signed in on duty`;
    case 'duty.ended':
      return 'Pharmacist signed out of duty';
    case 'licence.installed': {
      const raw = (p as LedgerOpPayloadMap['licence.installed']).licenceJson;
      try {
        const l = JSON.parse(raw) as { licenceId?: string; revision?: number };
        return `Licence ${l.licenceId ?? '?'} installed (revision ${String(l.revision ?? '?')})`;
      } catch {
        return 'Licence file installed';
      }
    }
    case 'backup.completed': {
      const b = p as LedgerOpPayloadMap['backup.completed'];
      return `Backup finished (${b.destination === 'gdrive' ? 'Google Drive' : 'file'}), ${String(b.opCount)} records, ${String(b.bytes)} bytes`;
    }
    case 'ledger.started_over': {
      const r = p as LedgerOpPayloadMap['ledger.started_over'];
      return `Data erased and started over by ${r.ownerName} on ${r.at}. Backup checksum ${r.backupChecksum}.`;
    }
    case 'ledger.restored': {
      const r = p as LedgerOpPayloadMap['ledger.restored'];
      return `Restored from a ${r.source.destination === 'gdrive' ? 'Google Drive' : 'file'} backup made ${r.source.createdAt} (${String(r.opCount)} records). PINs and passwords were not part of the backup and were set again`;
    }
    case 'eula.accepted': {
      const e = p as LedgerOpPayloadMap['eula.accepted'];
      return `Licence agreement ${e.eulaVersion} accepted by ${e.acceptedByName}`;
    }
    // Patient lines name the record by its short reference only, never by name, phone or any value.
    case 'patient.upserted': {
      const u = p as LedgerOpPayloadMap['patient.upserted'];
      const health = healthFieldsIn(u.fields);
      const created = u.createdAt !== undefined ? 'Added' : 'Edited';
      return `${created} patient ${patientRef(u.patientId)}${health.length > 0 ? ` (health details changed: ${health.join(', ')})` : ''}`;
    }
    case 'patient.consent_recorded': {
      const c = p as LedgerOpPayloadMap['patient.consent_recorded'];
      return `${c.granted ? 'Consent given' : 'Consent withdrawn'} by patient ${patientRef(c.patientId)}: "${CONSENT_LABELS[c.kind]}" (${c.how})`;
    }
    case 'patient.accessed': {
      const v = p as LedgerOpPayloadMap['patient.accessed'];
      return `Opened ${v.scope === 'health' ? 'health details' : v.scope === 'history' ? 'purchase history' : v.scope === 'export' ? 'the exported record' : 'prescriptions'} of patient ${patientRef(v.patientId)}`;
    }
    case 'receipt.reprinted': {
      const r = p as LedgerOpPayloadMap['receipt.reprinted'];
      return `Printed receipt ${r.receiptNumber} again${r.labels ? ', with its labels' : ''}`;
    }
    case 'guided_sale.recorded': {
      const g = p as LedgerOpPayloadMap['guided_sale.recorded'];
      const added = g.suggestions.filter((x) => x.outcome === 'added').length;
      return `Guided sale ${g.saleId}${g.referred ? ' (referred)' : ''}: ${String(added)} suggestion${added === 1 ? '' : 's'} added`;
    }
    case 'voice_sale.recorded': {
      const v = p as LedgerOpPayloadMap['voice_sale.recorded'];
      if (v.version !== 2) return 'Historical voice entry (unverified)';
      const count = v.lines.length;
      const via = v.input === 'on_device_speech' ? 'on-device speech' : 'typed';
      return `Voice sale entry (unverified) ${v.saleId} (${via}): ${String(count)} line${count === 1 ? '' : 's'}`;
    }
    case 'sync.device_code_shown': {
      const c = p as LedgerOpPayloadMap['sync.device_code_shown'];
      return `Showed the code to add a phone or another computer${c.keyCreated ? ' (the sync key was made)' : ''}${c.pairingIssued ? '' : ' (no pairing token: offline)'}`;
    }
    case 'sync.device_removed': {
      const c = p as LedgerOpPayloadMap['sync.device_removed'];
      if (c.stage === 'requested') {
        return `Asked to remove device ${c.deviceId} (${c.reason}) from ${c.removedAt}, unless cancelled`;
      }
      if (c.stage === 'cancelled') return `Cancelled the removal of device ${c.deviceId}`;
      return c.reason === 'retired'
        ? `Retired this device (${c.deviceId}): it sent everything, then stopped`
        : `Removed device ${c.deviceId} (${c.reason}); its changes after ${String(c.lastSeq)} are refused`;
    }
    case 'patient.contacted': {
      const c = p as LedgerOpPayloadMap['patient.contacted'];
      return `Contacted patient ${patientRef(c.patientId)} via ${c.channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} (${c.templateId})`;
    }
    case 'prescription.recorded': {
      const r = p as LedgerOpPayloadMap['prescription.recorded'];
      return `Recorded prescription ${rxRef(r.prescriptionId)} (${r.source === 'cloud' ? 'read online, checked by hand' : 'entered by hand'}, ${String(r.items.length)} item${r.items.length === 1 ? '' : 's'})${r.patientId ? ` for patient ${patientRef(r.patientId)}` : ''}`;
    }
    case 'prescription.items_matched': {
      const r = p as LedgerOpPayloadMap['prescription.items_matched'];
      return `Matched ${String(r.matches.length)} line${r.matches.length === 1 ? '' : 's'} of prescription ${rxRef(r.prescriptionId)} to products`;
    }
    case 'prescription.dispensed': {
      const r = p as LedgerOpPayloadMap['prescription.dispensed'];
      return `Supplied against prescription ${rxRef(r.prescriptionId)}`;
    }
    case 'patient.erased': {
      const e = p as LedgerOpPayloadMap['patient.erased'];
      return `Erased patient ${patientRef(e.patientId)} on request (${String(Object.keys(e.scrubbedOps).length)} earlier records scrubbed)`;
    }
    case 'alert.raised':
      return `Alert: ${(p as LedgerOpPayloadMap['alert.raised']).title}`;
    default:
      return type;
  }
}

export interface AuditEntry {
  opId: string;
  seq: number;
  deviceId: string;
  hlc: string;
  /** Wall-clock milliseconds taken from the op's HLC. */
  atMs: number;
  actorUserId: string;
  actorName: string;
  approverUserId: string | null;
  approverName: string | null;
  type: string;
  category: AuditCategory | null;
  summary: string;
}

export interface AuditFilter {
  actorUserId?: string;
  categories?: readonly AuditCategory[];
  /** Only ops someone approved (PIN overrides). */
  approvedOnly?: boolean;
  fromMs?: number;
  toMs?: number;
  /** Case-insensitive match on the summary line. */
  text?: string;
  /** Hide alert-engine chatter unless alerts are asked for explicitly. Default true. */
  hideQuiet?: boolean;
  limit?: number;
  /** Continue from the previous page's `nextBefore`. */
  before?: { hlc: string; id: string } | null;
}

export interface AuditPage {
  entries: AuditEntry[];
  nextBefore: { hlc: string; id: string } | null;
}

/** Newest first. Scans the op log in pages, so a narrow text filter still fills a page. */
export async function listAuditEntries(
  db: Pick<Kysely<LedgerDatabase>, 'selectFrom'>,
  filter: AuditFilter = {},
): Promise<AuditPage> {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const users = await db.selectFrom('users').select(['id', 'display_name']).execute();
  const names = new Map(users.map((u) => [u.id, u.display_name]));
  const nameOf = (id: string): string => names.get(id) ?? id;
  const reset = await db
    .selectFrom('ops')
    .select(['device_id', 'seq'])
    .where('type', '=', 'ledger.started_over')
    .orderBy('hlc', 'desc')
    .executeTakeFirst();

  const includesCategory = (category: AuditCategory) => {
    if (filter.categories && filter.categories.length > 0)
      return filter.categories.includes(category);
    return filter.hideQuiet === false || !QUIET_CATEGORIES.includes(category);
  };
  const wantedTypes = (Object.keys(CATEGORY_BY_TYPE) as LedgerOpType[]).filter(
    (type) =>
      includesCategory(CATEGORY_BY_TYPE[type]) ||
      (type === 'alert.resolved' && includesCategory('stock')),
  );

  const entries: AuditEntry[] = [];
  let cursor = filter.before ?? null;
  const needle = filter.text?.trim().toLowerCase() ?? '';
  const PAGE = 400;

  for (let guard = 0; guard < 200; guard += 1) {
    let q = db
      .selectFrom('ops')
      .selectAll()
      .where('type', 'in', wantedTypes)
      .orderBy('hlc', 'desc')
      .orderBy('id', 'desc')
      .limit(PAGE);
    if (reset) {
      q = q.where((eb) =>
        eb.or([eb('device_id', '!=', reset.device_id), eb('seq', '>=', reset.seq)]),
      );
    }
    if (filter.actorUserId) q = q.where('actor_user_id', '=', filter.actorUserId);
    if (filter.approvedOnly) q = q.where('approver_user_id', 'is not', null);
    if (cursor) {
      const c = cursor;
      q = q.where((eb) =>
        eb.or([eb('hlc', '<', c.hlc), eb.and([eb('hlc', '=', c.hlc), eb('id', '<', c.id)])]),
      );
    }
    const rows = await q.execute();
    if (rows.length === 0) return { entries, nextBefore: null };

    for (const row of rows) {
      cursor = { hlc: row.hlc, id: row.id };
      const atMs = parseHlc(row.hlc).wallMs;
      if (filter.toMs !== undefined && atMs > filter.toMs) continue;
      if (filter.fromMs !== undefined && atMs < filter.fromMs) {
        return { entries, nextBefore: null };
      }
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      const category =
        row.type === 'alert.resolved' && StockCountSchema.safeParse(payload.stockCount).success
          ? 'stock'
          : auditCategoryOf(row.type);
      if (!category || !includesCategory(category)) continue;
      const summary = describeOp(row.type, payload);
      if (needle && !summary.toLowerCase().includes(needle)) continue;
      entries.push({
        opId: row.id,
        seq: row.seq,
        deviceId: row.device_id,
        hlc: row.hlc,
        atMs,
        actorUserId: row.actor_user_id,
        actorName: nameOf(row.actor_user_id),
        approverUserId: row.approver_user_id,
        approverName: row.approver_user_id ? nameOf(row.approver_user_id) : null,
        type: row.type,
        category,
        summary,
      });
      if (entries.length >= limit) return { entries, nextBefore: cursor };
    }
    if (rows.length < PAGE) return { entries, nextBefore: null };
  }
  return { entries, nextBefore: cursor };
}

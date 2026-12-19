import type { LedgerDatabase } from '@dawa/db';
import type { Severity } from '@dawa/notify';
import { sql, type Kysely } from 'kysely';
import { NotificationStateError } from './alert-guards.js';
import type { CommandBus, CommandContext, LedgerCommand } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import { parseHlc } from './hlc.js';
import { loadSettings } from './settings.js';
import { generateUlid } from './ulid.js';
import { addMonthsIso } from './pricing.js';
import { decomposeBaseUnits, baseQty } from './units.js';

type Db = Kysely<LedgerDatabase>;

/** One expiry lead time: alert from `days` before expiry onward, with this severity. */
export interface ExpiryLead {
  days: number;
  severity: Severity;
}

/** "6, 3 and 1 months before expiry" (PLAN §8.1): the out-of-the-box global expiry rule. */
export const DEFAULT_EXPIRY_LEADS: readonly ExpiryLead[] = [
  { days: 180, severity: 'info' },
  { days: 90, severity: 'warning' },
  { days: 30, severity: 'critical' },
];

/**
 * Seam for demand forecasting (PLAN §8.3, a later milestone). When a forecast exists for a
 * product its reorder point (in base units) is combined with the owner's minimum, and the HIGHER
 * of the two wins (PLAN §8.1). Days-of-cover rules plug in here; M08 ships `noForecast`.
 */
export interface ReorderPointProvider {
  reorderPointBase(productId: string): Promise<number | null>;
}

export const noForecast: ReorderPointProvider = {
  reorderPointBase: () => Promise.resolve(null),
};

/** An alert the current stock says should exist. Not yet compared with what is stored. */
export interface DesiredAlert {
  dedupeKey: string;
  kind: 'expiry' | 'low_stock' | 'backup';
  severity: Severity;
  /** Escalation rank. A higher tier than the stored one re-alerts; the same tier never does. */
  tier: number;
  productId: string | null;
  batchId: string | null;
  title: string;
  body: string;
  data: Record<string, string | number | boolean | null>;
}

export interface RuleRow {
  kind: string;
  scope_type: string;
  scope_id: string;
  active: number;
  params_json: string;
}

export type RuleMap = Map<string, RuleRow>;

export async function loadRules(db: Db, kind: 'expiry' | 'stock'): Promise<RuleMap> {
  const rows = await db.selectFrom('alert_rules').selectAll().where('kind', '=', kind).execute();
  return new Map(rows.map((r) => [`${r.scope_type}:${r.scope_id}`, r]));
}

/**
 * The most specific rule wins: product, then category (therapeutic class), then global.
 * A rule that exists but is inactive MUTES that scope (a product can opt out of a global rule).
 */
export function resolveRule(
  rules: RuleMap,
  productId: string,
  category: string | null,
): { rule: RuleRow | null; muted: boolean } {
  const hit =
    rules.get(`product:${productId}`) ??
    (category ? rules.get(`category:${category}`) : undefined) ??
    rules.get('global:');
  if (!hit) return { rule: null, muted: false };
  return hit.active === 1 ? { rule: hit, muted: false } : { rule: null, muted: true };
}

function daysBetween(fromIso: string, toIso: string): number {
  const f = Date.parse(`${fromIso}T00:00:00Z`);
  const t = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((t - f) / 86_400_000);
}

function isoToDmy(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export interface UnitRow {
  level: string;
  name: string;
  base_qty: number;
}

/** "3 Box (100) + 4 Tablet": largest units first, never fractional. */
export function qtyLabel(totalBase: number, units: readonly UnitRow[]): string {
  if (totalBase <= 0) return '0';
  const parts = decomposeBaseUnits(
    baseQty(totalBase),
    units.map((u) => ({ level: u.level, name: u.name, baseQty: baseQty(u.base_qty) })),
  );
  return parts.length > 0
    ? parts.map((p) => `${String(p.qty)} ${p.name}`).join(' + ')
    : `${String(totalBase)}`;
}

function productLabel(p: {
  brand_name: string;
  strength_value: string | null;
  strength_unit: string | null;
}): string {
  return p.strength_value
    ? `${p.brand_name} ${p.strength_value}${p.strength_unit ?? ''}`
    : p.brand_name;
}

export async function unitsByProduct(
  db: Db,
  productIds: readonly string[],
): Promise<Map<string, UnitRow[]>> {
  const map = new Map<string, UnitRow[]>();
  const CHUNK = 500;
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const ids = productIds.slice(i, i + CHUNK);
    if (ids.length === 0) continue;
    const rows = await db
      .selectFrom('product_units')
      .select(['product_id', 'level', 'name', 'base_qty'])
      .where('product_id', 'in', ids)
      .execute();
    for (const r of rows) {
      const list = map.get(r.product_id) ?? [];
      list.push({ level: r.level, name: r.name, base_qty: r.base_qty });
      map.set(r.product_id, list);
    }
  }
  return map;
}

/** Expiry tiers: 0 = none yet; 1..n = lead times reached (tightest last); n+1 = expired. */
export function expiryTier(
  leads: readonly ExpiryLead[],
  daysLeft: number,
): { tier: number; severity: Severity } | null {
  if (daysLeft < 0) return { tier: leads.length + 1, severity: 'critical' };
  const sorted = [...leads].sort((a, b) => b.days - a.days);
  let tier = 0;
  let severity: Severity = 'info';
  for (const lead of sorted) {
    if (daysLeft <= lead.days) {
      tier += 1;
      severity = lead.severity;
    }
  }
  return tier === 0 ? null : { tier, severity };
}

/** Runs `read` for all products (`ids` undefined) or for `ids` in chunks of 500. */
async function forProducts<T>(
  ids: readonly string[] | undefined,
  read: (chunk: readonly string[] | undefined) => Promise<T[]>,
): Promise<T[]> {
  if (ids === undefined) return read(undefined);
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 500) out.push(...(await read(ids.slice(i, i + 500))));
  return out;
}

async function expiryAlerts(
  db: Db,
  asOfDateIso: string,
  productIds?: readonly string[],
): Promise<DesiredAlert[]> {
  const rules = await loadRules(db, 'expiry');
  const ruleLeads = (r: RuleRow): ExpiryLead[] =>
    (JSON.parse(r.params_json) as { leads: ExpiryLead[] }).leads;
  // Nothing can alert beyond the widest lead time, so bound the query by it.
  const widest = Math.max(
    ...DEFAULT_EXPIRY_LEADS.map((l) => l.days),
    ...[...rules.values()]
      .filter((r) => r.active === 1)
      .flatMap((r) => ruleLeads(r).map((l) => l.days)),
  );
  const horizon = new Date(Date.parse(`${asOfDateIso}T00:00:00Z`) + widest * 86_400_000)
    .toISOString()
    .slice(0, 10);

  const rows = await forProducts(productIds, (ids) => {
    let q = db
      .selectFrom('batches as b')
      .innerJoin('products as p', 'p.id', 'b.product_id')
      .innerJoin('stock_levels as sl', 'sl.batch_id', 'b.id')
      .leftJoin('suppliers as s', 's.id', 'b.supplier_id')
      .select([
        'b.id as batch_id',
        'b.batch_no',
        'b.expiry_date',
        'b.cost_per_base_unit',
        'sl.qty_base',
        'p.id as product_id',
        'p.brand_name',
        'p.strength_value',
        'p.strength_unit',
        'p.therapeutic_class',
        's.name as supplier_name',
        's.return_policy_months',
      ])
      .where('sl.qty_base', '>', 0)
      // Damaged and recalled stock has its own handling; everything else on the shelf is watched.
      .where('b.status', 'not in', ['damaged', 'recalled'])
      .where('b.expiry_date', '<=', horizon);
    if (ids) q = q.where('b.product_id', 'in', ids);
    return q.execute();
  });

  const units = await unitsByProduct(db, [...new Set(rows.map((r) => r.product_id))]);
  const out: DesiredAlert[] = [];
  for (const r of rows) {
    const { rule, muted } = resolveRule(rules, r.product_id, r.therapeutic_class);
    if (muted) continue;
    const leads = rule ? ruleLeads(rule) : DEFAULT_EXPIRY_LEADS;
    const daysLeft = daysBetween(asOfDateIso, r.expiry_date);
    const hit = expiryTier(leads, daysLeft);
    if (!hit) continue;

    const name = productLabel(r);
    const qty = qtyLabel(r.qty_base, units.get(r.product_id) ?? []);
    const valueUgx = r.qty_base * r.cost_per_base_unit;
    const returnBy =
      r.return_policy_months !== null ? addMonthsIso(r.expiry_date, -r.return_policy_months) : null;
    const when =
      daysLeft < 0
        ? `expired ${String(-daysLeft)} day${daysLeft === -1 ? '' : 's'} ago`
        : daysLeft === 0
          ? 'expires today'
          : `expires in ${String(daysLeft)} day${daysLeft === 1 ? '' : 's'}`;
    // No cost in the stored text: it is shared by every user, and only `costs.view` may see it
    // (`shapeAlertForViewer` adds the value for those who may; `data.valueUgx` carries it).
    let body = `${qty} on hand. Expiry ${r.expiry_date.slice(5, 7)}/${r.expiry_date.slice(0, 4)}.`;
    if (returnBy && r.supplier_name && daysLeft >= 0) {
      body +=
        returnBy >= asOfDateIso
          ? ` ${r.supplier_name} accepts returns until ${isoToDmy(returnBy)}.`
          : ` ${r.supplier_name}'s return window closed on ${isoToDmy(returnBy)}.`;
    }
    out.push({
      dedupeKey: `expiry:${r.batch_id}`,
      kind: 'expiry',
      severity: hit.severity,
      tier: hit.tier,
      productId: r.product_id,
      batchId: r.batch_id,
      title: `${name} (batch ${r.batch_no}) ${when}`,
      body,
      data: {
        productName: name,
        batchNo: r.batch_no,
        expiryDate: r.expiry_date,
        daysLeft,
        qtyBase: r.qty_base,
        qtyLabel: qty,
        valueUgx,
        supplierName: r.supplier_name,
        returnBy: daysLeft >= 0 ? returnBy : null,
      },
    });
  }
  return out;
}

async function stockAlerts(
  db: Db,
  asOfDateIso: string,
  forecast: ReorderPointProvider,
  hasForecast: boolean,
  productIds?: readonly string[],
): Promise<DesiredAlert[]> {
  const rules = await loadRules(db, 'stock');
  if (rules.size === 0 && !hasForecast) return [];

  const rows = await forProducts(productIds, (ids) => {
    let q = db
      .selectFrom('products as p')
      .leftJoin('batches as b', 'b.product_id', 'p.id')
      .leftJoin('stock_levels as sl', 'sl.batch_id', 'b.id')
      .select([
        'p.id as product_id',
        'p.brand_name',
        'p.strength_value',
        'p.strength_unit',
        'p.therapeutic_class',
        sql<number>`COALESCE(SUM(CASE WHEN b.status = 'available' AND b.expiry_date >= ${asOfDateIso} THEN sl.qty_base ELSE 0 END), 0)`.as(
          'sellable',
        ),
        sql<number>`COUNT(b.id)`.as('batch_count'),
      ])
      .where('p.active', '=', 1);
    if (ids) q = q.where('p.id', 'in', ids);
    return q.groupBy('p.id').execute();
  });

  const units = await unitsByProduct(
    db,
    rows.map((r) => r.product_id),
  );
  const out: DesiredAlert[] = [];
  for (const r of rows) {
    // A product that never had stock is not "running low".
    if (Number(r.batch_count) === 0) continue;
    const { rule, muted } = resolveRule(rules, r.product_id, r.therapeutic_class);
    if (muted) continue;
    const productUnits = units.get(r.product_id) ?? [];
    let userMin = 0;
    if (rule) {
      const p = JSON.parse(rule.params_json) as { minQty: number; unitLevel: string };
      const unit = productUnits.find((u) => u.level === p.unitLevel);
      // A category / global rule applies only to products that have that unit.
      if (unit) userMin = p.minQty * unit.base_qty;
    }
    const forecastMin = hasForecast ? await forecast.reorderPointBase(r.product_id) : null;
    // If a user minimum and a forecast reorder point both exist, the higher one wins.
    const threshold = Math.max(userMin, forecastMin ?? 0);
    if (threshold <= 0) continue;
    const onHand = Math.max(0, Number(r.sellable));
    if (onHand >= threshold) continue;

    const name = productLabel(r);
    const out0 = onHand === 0;
    const minimumLabel = qtyLabel(threshold, productUnits);
    const onHandLabel = qtyLabel(onHand, productUnits);
    // Placeholder suggestion until forecasting: refill to twice the minimum.
    const suggested = Math.max(0, threshold * 2 - onHand);
    out.push({
      dedupeKey: `low_stock:${r.product_id}`,
      kind: 'low_stock',
      severity: out0 ? 'critical' : 'warning',
      tier: out0 ? 2 : 1,
      productId: r.product_id,
      batchId: null,
      title: out0 ? `${name} is out of stock` : `${name} is low: ${onHandLabel} left`,
      body: `${onHandLabel} on hand, minimum ${minimumLabel}. Suggested order: ${qtyLabel(suggested, productUnits)}.`,
      data: {
        productName: name,
        onHandBase: onHand,
        onHandLabel,
        thresholdBase: threshold,
        minimumLabel,
        suggestedOrderBase: suggested,
        suggestedOrderLabel: qtyLabel(suggested, productUnits),
        forecastBase: forecastMin,
      },
    });
  }
  return out;
}

function hoursLabel(hours: number): string {
  if (hours < 48) return `${String(hours)} hour${hours === 1 ? '' : 's'}`;
  return `${String(Math.floor(hours / 24))} days`;
}

/**
 * "Backups are overdue" (M12, PLAN §3.4 / §8.1). The newest finished backup of any kind (an
 * encrypted file or a Google Drive snapshot, from `backup_status`) is older than the owner's
 * threshold (`backup.overdueAfterHours`, default 48). With no backup at all, the clock starts at
 * the first op, so a brand-new install is not nagged on day one. Warning past the threshold,
 * critical past three times it. It resolves itself the moment a backup finishes.
 */
async function backupAlerts(db: Db, nowMs: number): Promise<DesiredAlert[]> {
  const settings = await loadSettings(db);
  const threshold = settings.backup.overdueAfterHours;
  const last = await db
    .selectFrom('backup_status')
    .select(['last_at'])
    .orderBy('last_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  let referenceMs: number;
  let lastBackupLabel: string;
  if (last) {
    referenceMs = Date.parse(last.last_at);
    if (Number.isNaN(referenceMs)) return [];
    lastBackupLabel = last.last_at.slice(0, 16).replace('T', ' ');
  } else {
    const first = await db
      .selectFrom('ops')
      .select('hlc')
      .orderBy('hlc', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!first) return [];
    referenceMs = parseHlc(first.hlc).wallMs;
    lastBackupLabel = 'never';
  }
  const hours = Math.floor((nowMs - referenceMs) / 3_600_000);
  if (hours < threshold) return [];
  const critical = hours >= threshold * 3;
  const what = last
    ? `The last backup was ${hoursLabel(hours)} ago`
    : `No backup has ever been made (this pharmacy has been in use for ${hoursLabel(hours)})`;
  return [
    {
      dedupeKey: 'backup:overdue',
      kind: 'backup',
      severity: critical ? 'critical' : 'warning',
      tier: critical ? 2 : 1,
      productId: null,
      batchId: null,
      title: last ? 'Backups are overdue' : 'No backup has been made yet',
      body: `${what}. Back up now (Backups page): if this computer is lost, stolen or damaged, anything since the last backup is gone.`,
      data: { lastBackupLabel, hoursAgo: hours, thresholdHours: threshold },
    },
  ];
}

/**
 * Everything the stock says should currently be alerting (pure read, no writes). With
 * `productIds`, only the expiry and stock alerts of those products (and every batch of them).
 */
export async function computeDesiredAlerts(
  db: Db,
  opts: {
    asOfDateIso: string;
    forecast?: ReorderPointProvider;
    nowMs?: number;
    productIds?: readonly string[];
  },
): Promise<DesiredAlert[]> {
  const forecast = opts.forecast ?? noForecast;
  const [expiry, stock, backup] = await Promise.all([
    expiryAlerts(db, opts.asOfDateIso, opts.productIds),
    stockAlerts(db, opts.asOfDateIso, forecast, opts.forecast !== undefined, opts.productIds),
    opts.nowMs !== undefined ? backupAlerts(db, opts.nowMs) : Promise.resolve([]),
  ]);
  return [...expiry, ...stock, ...backup];
}

/**
 * Where a pass began reading the ledger: the newest op and the newest stock movement, each by its
 * place in this database file (rowid) and its id. The next pass reads only what came after.
 */
export interface AlertPassMark {
  opRowid: number;
  opId: string;
  movementRowid: number;
  movementId: string | null;
  /**
   * The pending projection replay when the pass began (`sync_local.replay_due`), or null. Ops
   * stored for a deferred replay are in the ledger before the tables show them, so a pass that ran
   * while one was due read stale tables: once that replay has run, the next pass looks at
   * everything (PR #172 review).
   */
  replayDue?: string | null;
}

/**
 * Op types that change nothing an alert reads, except through stock movements (and every movement
 * names its product): a sale, a void or refund, a wholesale invoice or return, a shift, the
 * alerts' and e-mail's own ops. When only these are new since the last pass, only the products
 * that moved need a look. Anything else (a product, unit, rule or setting, a batch received or its
 * status changed, a stock count, a backup, a restore) makes the pass a full one, as before.
 */
const STOCK_ONLY_OP_TYPES: ReadonlySet<string> = new Set([
  'sale.completed',
  'sale.voided',
  'sale.refunded',
  'wholesale.invoice_issued',
  'wholesale.return_posted',
  'wholesale.payment_received',
  'wholesale.signed_order_received',
  'shift.opened',
  'shift.closed',
  'duty.started',
  'duty.ended',
  'prescription.dispensed',
  'prescription.items_matched',
  'patient.accessed',
  'receipt.reprinted',
  'alert.raised',
  'alert.resolved',
  'alert.read',
  'alert.dismissed',
  'expiry.acknowledged',
  'outbox.queued',
  'outbox.status_changed',
]);

/** The ledger's newest op and stock movement right now, in one statement (null: no ops yet). */
async function readPassMark(db: Db): Promise<AlertPassMark | null> {
  const r = await sql<{
    op_rowid: number | null;
    op_id: string | null;
    mv_rowid: number | null;
    mv_id: string | null;
    replay_due: string | null;
  }>`
    SELECT ops.rowid AS op_rowid, ops.id AS op_id,
           stock_movements.rowid AS mv_rowid, stock_movements.id AS mv_id,
           (SELECT value FROM sync_local WHERE key = 'replay_due') AS replay_due
    FROM (SELECT 1)
    LEFT JOIN ops ON ops.rowid = (SELECT max(rowid) FROM ops)
    LEFT JOIN stock_movements
      ON stock_movements.rowid = (SELECT max(rowid) FROM stock_movements)
  `.execute(db);
  const row = r.rows[0];
  if (!row || row.op_rowid === null || row.op_id === null) return null;
  return {
    opRowid: Number(row.op_rowid),
    opId: row.op_id,
    movementRowid: row.mv_rowid === null ? 0 : Number(row.mv_rowid),
    movementId: row.mv_id,
    replayDue: row.replay_due,
  };
}

type PassScope =
  | { kind: 'all' }
  | { kind: 'none'; notices: boolean }
  | { kind: 'products'; productIds: string[]; notices: boolean };

/**
 * Ops that change what the alerts centre shows or what e-mail is owed, not what is alerted. This
 * device's own raises, resolves and mail are the alerts cycle's own writes, already counted; from
 * another device they are news. A read or dismissal is news from anywhere.
 */
const NOTICE_OP_TYPES: ReadonlySet<string> = new Set([
  'alert.raised',
  'alert.resolved',
  'alert.read',
  'alert.dismissed',
  'outbox.queued',
  'outbox.status_changed',
]);
const PERSON_NOTICE_OP_TYPES: ReadonlySet<string> = new Set(['alert.read', 'alert.dismissed']);

/**
 * What changed between two marks, in one statement: nothing, only stock of some products (moved by
 * sales and the like), or something else (look at everything). If the ledger behind the old mark is
 * not there any more (a restore, a start-over, projections rebuilt or replayed), everything.
 */
async function changesBetween(
  db: Db,
  since: AlertPassMark,
  now: AlertPassMark,
  deviceId: string,
): Promise<PassScope> {
  if (now.opRowid < since.opRowid || now.movementRowid < since.movementRowid) {
    return { kind: 'all' };
  }
  // The last pass read tables still waiting for a replay, and that replay has run since.
  if ((since.replayDue ?? null) !== null && since.replayDue !== (now.replayDue ?? null)) {
    return { kind: 'all' };
  }
  const r = await sql<{
    op_anchor: string | null;
    mv_anchor: string | null;
    types: string;
    foreign_types: string;
    products: string;
  }>`
    SELECT
      (SELECT id FROM ops WHERE rowid = ${since.opRowid}) AS op_anchor,
      (SELECT id FROM stock_movements WHERE rowid = ${since.movementRowid}) AS mv_anchor,
      (SELECT json_group_array(DISTINCT type) FROM ops
        WHERE rowid > ${since.opRowid} AND rowid <= ${now.opRowid}) AS types,
      (SELECT json_group_array(DISTINCT type) FROM ops
        WHERE rowid > ${since.opRowid} AND rowid <= ${now.opRowid}
          AND device_id <> ${deviceId}) AS foreign_types,
      (SELECT json_group_array(DISTINCT product_id) FROM stock_movements
        WHERE rowid > ${since.movementRowid} AND rowid <= ${now.movementRowid}) AS products
  `.execute(db);
  const row = r.rows[0];
  if (!row || row.op_anchor !== since.opId || row.mv_anchor !== since.movementId) {
    return { kind: 'all' };
  }
  const types = JSON.parse(row.types) as string[];
  if (types.some((t) => !STOCK_ONLY_OP_TYPES.has(t))) return { kind: 'all' };
  const notices =
    types.some((t) => PERSON_NOTICE_OP_TYPES.has(t)) ||
    (JSON.parse(row.foreign_types) as string[]).some((t) => NOTICE_OP_TYPES.has(t));
  const productIds = JSON.parse(row.products) as string[];
  return productIds.length === 0
    ? { kind: 'none', notices }
    : { kind: 'products', productIds, notices };
}

/**
 * The stored state of every alert these products can have: `low_stock:<product>` and
 * `expiry:<batch>` for each of their batches (whatever its stock or status, so a sold-out batch's
 * alert is found and resolved). Seeks on the alerts' key, never a read of every alert.
 */
async function storedAlertsOf(
  db: Db,
  productIds: readonly string[],
): Promise<Map<string, StoredAlertState>> {
  const stored = new Map<string, StoredAlertState>();
  // 400 ids bind 800 values: under the 999 limit of older SQLite builds (as notifications.ts).
  for (let i = 0; i < productIds.length; i += 400) {
    const ids = productIds.slice(i, i + 400);
    const rows = await sql<{ dedupe_key: string; status: string; tier: number }>`
      SELECT alerts.dedupe_key, alerts.status, alerts.tier
      FROM batches JOIN alerts ON alerts.dedupe_key = 'expiry:' || batches.id
      WHERE batches.product_id IN (${sql.join(ids)})
      UNION ALL
      SELECT dedupe_key, status, tier FROM alerts
      WHERE dedupe_key IN (${sql.join(ids.map((id) => `low_stock:${id}`))})
    `.execute(db);
    for (const r of rows.rows) stored.set(r.dedupe_key, { status: r.status, tier: r.tier });
  }
  return stored;
}

export interface StoredAlertState {
  status: string;
  tier: number;
}

export interface AlertPlan {
  raise: { desired: DesiredAlert; change: 'new' | 'escalated' | 'downgraded' }[];
  resolve: string[];
}

/**
 * Alerts fire on a STATE CHANGE (PLAN §8.2), never on a clock:
 *  - not open yet (or resolved earlier) -> raise `new`;
 *  - open at a lower tier -> `escalated` (notifies again);
 *  - open at a higher tier -> `downgraded` (silent refresh, so it can escalate again later);
 *  - same tier -> nothing, however often this runs, and a dismissed alert stays dismissed;
 *  - open but no longer wanted (restocked, sold, quarantined) -> resolved.
 */
export function planAlertChanges(
  desired: readonly DesiredAlert[],
  stored: ReadonlyMap<string, StoredAlertState>,
): AlertPlan {
  const plan: AlertPlan = { raise: [], resolve: [] };
  const wanted = new Set<string>();
  for (const d of desired) {
    wanted.add(d.dedupeKey);
    const cur = stored.get(d.dedupeKey);
    if (!cur || cur.status === 'resolved') plan.raise.push({ desired: d, change: 'new' });
    else if (d.tier > cur.tier) plan.raise.push({ desired: d, change: 'escalated' });
    else if (d.tier < cur.tier) plan.raise.push({ desired: d, change: 'downgraded' });
  }
  for (const [key, cur] of stored) {
    if (cur.status !== 'resolved' && !wanted.has(key)) plan.resolve.push(key);
  }
  return plan;
}

export interface RaisedAlert {
  alertId: string;
  change: 'new' | 'escalated';
  desired: DesiredAlert;
  raisedAt: string;
}

export interface EvaluationResult {
  /** Alerts that should notify (new or escalated); silent downgrades are not included. */
  raised: RaisedAlert[];
  resolved: string[];
  unchanged: number;
  /** What this pass looked at: everything, the products that moved since `since`, or nothing. */
  scope: 'all' | 'products' | 'none';
  /** Pass it back as `since` next time (null while the ledger has no ops). */
  mark: AlertPassMark | null;
  /**
   * Nothing for the alerts centre or e-mail since `since`: this pass looked only at what changed,
   * wrote nothing, and nobody read or dismissed an alert, nor did another device raise, resolve or
   * mail one. A caller can skip re-counting unread alerts and queueing mail; its full pass on a
   * timer still does both.
   */
  quiet: boolean;
}

/** Raises and resolves are written this many to a transaction: one commit (one fsync) each. */
export const ALERT_WRITE_CHUNK = 200;

/**
 * Compares stock with the stored alerts and dispatches only the differences, as ledger ops.
 * Safe to run at any time and from several tabs: the command layer rejects a duplicate raise
 * (`NotificationStateError`), which is ignored here.
 *
 * With `since` (the `mark` of the previous pass), only what changed after it is looked at: after a
 * sale, the products it moved (their stock rule and the expiry of every batch of theirs), so the
 * pass reads a few rows instead of the whole shelf. If anything else changed, or `since` is
 * null, it is a full pass. Time-based changes (a date crossing a lead time, a backup growing
 * old) are found by the full pass the app runs on a timer.
 *
 * Writes go in chunks of `ALERT_WRITE_CHUNK` through `dispatchBatch`: each chunk is one
 * transaction, so an alert op and its stored state commit together or not at all.
 */
export async function runAlertEvaluation(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
  opts: {
    forecast?: ReorderPointProvider;
    /** Set false to leave the backup-overdue alert out (tests of stock and expiry alerts). */
    backup?: boolean;
    /** The previous pass's `mark`: look only at what changed since. Null or absent: everything. */
    since?: AlertPassMark | null;
  } = {},
): Promise<EvaluationResult> {
  const nowMs = ctx.nowMs ?? Date.now();
  const asOfDateIso = ctx.asOfDateIso ?? toKampalaIsoDate(nowMs);
  // Taken first: whatever is written while this pass runs is after the mark, so the next pass
  // looks at it (at worst twice, never not at all).
  const mark = await readPassMark(db);
  const scope: PassScope =
    opts.since && mark ? await changesBetween(db, opts.since, mark, ctx.deviceId) : { kind: 'all' };
  if (scope.kind === 'none') {
    return { raised: [], resolved: [], unchanged: 0, scope: 'none', mark, quiet: !scope.notices };
  }

  let desired: DesiredAlert[];
  let stored: Map<string, StoredAlertState>;
  if (scope.kind === 'products') {
    desired = await computeDesiredAlerts(db, {
      asOfDateIso,
      productIds: scope.productIds,
      ...(opts.forecast ? { forecast: opts.forecast } : {}),
    });
    stored = await storedAlertsOf(db, scope.productIds);
  } else {
    desired = await computeDesiredAlerts(db, {
      asOfDateIso,
      ...(opts.backup === false ? {} : { nowMs }),
      ...(opts.forecast ? { forecast: opts.forecast } : {}),
    });
    const storedRows = await db
      .selectFrom('alerts')
      .select(['dedupe_key', 'status', 'tier'])
      .execute();
    stored = new Map(storedRows.map((r) => [r.dedupe_key, { status: r.status, tier: r.tier }]));
  }
  const plan = planAlertChanges(desired, stored);
  const iso = new Date(nowMs).toISOString();

  const result: EvaluationResult = {
    raised: [],
    resolved: [],
    unchanged: 0,
    scope: scope.kind,
    mark,
    quiet: false,
  };
  // Each write keeps the time and id it had when the pass wrote one op per transaction.
  const writes: { cmd: LedgerCommand; done: () => void }[] = [];
  for (const { desired: d, change } of plan.raise) {
    const alertId = `al-${generateUlid(nowMs + writes.length)}`;
    writes.push({
      cmd: {
        type: 'alert.raised',
        payload: {
          alertId,
          dedupeKey: d.dedupeKey,
          kind: d.kind,
          change,
          severity: d.severity,
          tier: d.tier,
          productId: d.productId,
          batchId: d.batchId,
          title: d.title,
          body: d.body,
          data: d.data,
          raisedAt: iso,
        },
      },
      done: () => {
        if (change !== 'downgraded') {
          result.raised.push({ alertId, change, desired: d, raisedAt: iso });
        }
      },
    });
  }
  for (const dedupeKey of plan.resolve) {
    writes.push({
      cmd: {
        type: 'alert.resolved',
        payload: { dedupeKey, resolvedAt: iso, reason: 'No longer applies' },
      },
      done: () => result.resolved.push(dedupeKey),
    });
  }
  for (let i = 0; i < writes.length; i += ALERT_WRITE_CHUNK) {
    const chunk = writes.slice(i, i + ALERT_WRITE_CHUNK);
    try {
      await bus.dispatchBatch(
        chunk.map((w) => w.cmd),
        { ...ctx, nowMs: nowMs + i },
      );
      for (const w of chunk) w.done();
    } catch (err) {
      if (!(err instanceof NotificationStateError)) throw err;
      // Another tab or device recorded one of these first, so the whole chunk rolled back. Write
      // this chunk one op at a time and skip what is already recorded, as a single write would.
      for (const [j, w] of chunk.entries()) {
        try {
          await bus.dispatch(w.cmd, { ...ctx, nowMs: nowMs + i + j });
          w.done();
        } catch (e) {
          if (!(e instanceof NotificationStateError)) throw e;
        }
      }
    }
  }
  result.unchanged = desired.length - plan.raise.length;
  result.quiet = scope.kind === 'products' && !scope.notices && writes.length === 0;
  return result;
}

const COST_CLAUSE = /, worth UGX [\d,]+ at cost/;

/**
 * An alert's text and data as ONE viewer may see them. Cost (what the stock is worth at cost)
 * needs `costs.view`: without it the value is removed from the text and from the data. With it,
 * the value is added to the text of an expiry alert (older alerts already carry it).
 */
export function shapeAlertForViewer(
  body: string,
  data: Record<string, unknown>,
  canSeeCosts: boolean,
): { body: string; data: Record<string, unknown> } {
  if (!canSeeCosts) {
    const { valueUgx: _drop, ...rest } = data;
    void _drop;
    return { body: body.replace(COST_CLAUSE, ''), data: rest };
  }
  const value = data['valueUgx'];
  if (typeof value === 'number' && Number.isSafeInteger(value) && !COST_CLAUSE.test(body)) {
    return {
      body: body.replace(
        ' on hand.',
        () => ` on hand, worth UGX ${value.toLocaleString('en-US')} at cost.`,
      ),
      data,
    };
  }
  return { body, data };
}

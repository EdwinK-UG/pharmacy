import type { LedgerDatabase } from '@dawa/db';
import type { Severity } from '@dawa/notify';
import { sql, type Kysely } from 'kysely';
import { NotificationStateError } from './alert-guards.js';
import type { CommandBus, CommandContext } from './command-bus.js';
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

async function expiryAlerts(db: Db, asOfDateIso: string): Promise<DesiredAlert[]> {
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

  const rows = await db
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
    .where('b.expiry_date', '<=', horizon)
    .execute();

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
): Promise<DesiredAlert[]> {
  const rules = await loadRules(db, 'stock');
  if (rules.size === 0 && !hasForecast) return [];

  const rows = await db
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
    .where('p.active', '=', 1)
    .groupBy('p.id')
    .execute();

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

/** Everything the stock says should currently be alerting (pure read, no writes). */
export async function computeDesiredAlerts(
  db: Db,
  opts: { asOfDateIso: string; forecast?: ReorderPointProvider; nowMs?: number },
): Promise<DesiredAlert[]> {
  const forecast = opts.forecast ?? noForecast;
  const [expiry, stock, backup] = await Promise.all([
    expiryAlerts(db, opts.asOfDateIso),
    stockAlerts(db, opts.asOfDateIso, forecast, opts.forecast !== undefined),
    opts.nowMs !== undefined ? backupAlerts(db, opts.nowMs) : Promise.resolve([]),
  ]);
  return [...expiry, ...stock, ...backup];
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
}

/**
 * Compares stock with the stored alerts and dispatches only the differences, as ledger ops.
 * Safe to run at any time and from several tabs: the command layer rejects a duplicate raise
 * (`NotificationStateError`), which is ignored here.
 */
export async function runAlertEvaluation(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
  opts: {
    forecast?: ReorderPointProvider;
    /** Set false to leave the backup-overdue alert out (tests of stock and expiry alerts). */
    backup?: boolean;
  } = {},
): Promise<EvaluationResult> {
  const nowMs = ctx.nowMs ?? Date.now();
  const asOfDateIso = ctx.asOfDateIso ?? toKampalaIsoDate(nowMs);
  const desired = await computeDesiredAlerts(db, {
    asOfDateIso,
    ...(opts.backup === false ? {} : { nowMs }),
    ...(opts.forecast ? { forecast: opts.forecast } : {}),
  });
  const storedRows = await db
    .selectFrom('alerts')
    .select(['dedupe_key', 'status', 'tier'])
    .execute();
  const stored = new Map(storedRows.map((r) => [r.dedupe_key, { status: r.status, tier: r.tier }]));
  const plan = planAlertChanges(desired, stored);
  const iso = new Date(nowMs).toISOString();

  const result: EvaluationResult = { raised: [], resolved: [], unchanged: 0 };
  let step = 0;
  const stepCtx = (): CommandContext => ({ ...ctx, nowMs: nowMs + step++ });

  for (const { desired: d, change } of plan.raise) {
    const alertId = `al-${generateUlid(nowMs + step)}`;
    try {
      await bus.dispatch(
        {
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
        stepCtx(),
      );
      if (change !== 'downgraded') {
        result.raised.push({ alertId, change, desired: d, raisedAt: iso });
      }
    } catch (err) {
      if (!(err instanceof NotificationStateError)) throw err;
    }
  }
  for (const dedupeKey of plan.resolve) {
    try {
      await bus.dispatch(
        {
          type: 'alert.resolved',
          payload: { dedupeKey, resolvedAt: iso, reason: 'No longer applies' },
        },
        stepCtx(),
      );
      result.resolved.push(dedupeKey);
    } catch (err) {
      if (!(err instanceof NotificationStateError)) throw err;
    }
  }
  result.unchanged = desired.length - plan.raise.length;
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

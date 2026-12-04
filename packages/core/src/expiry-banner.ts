import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import { loadRules, qtyLabel, resolveRule, unitsByProduct, type ExpiryLead } from './alerts.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import { EXPIRY_TIER_RANK, type LedgerOpPayloadMap, type LedgerOpType } from './ops.js';
import { addMonthsIso } from './pricing.js';
import { NO_EXPIRY_DATE } from './product-kind.js';

/**
 * The expiry banner (EX1, PLAN §8.1): a warning shown on every screen while stock that is about to
 * expire (or already has) is still on the shelf, until someone with the right role answers it.
 *
 * It only READS stock and the owner's expiry rules and it never blocks selling: the sale of an
 * expired batch is stopped by the existing guards (`fefo.ts`), not by this module.
 */

export type ExpiryBannerTier = LedgerOpPayloadMap['expiry.acknowledged']['tier'];
export type ExpiryAckAction = LedgerOpPayloadMap['expiry.acknowledged']['action'];

/** Most urgent first. */
export const BANNER_TIERS_BY_URGENCY: readonly ExpiryBannerTier[] = [
  'expired',
  'urgent',
  'soon',
  'watch',
];

/** Last day (inclusive) of each tier. `null` = that tier cannot occur with these lead times. */
export interface TierCutoffs {
  /** Expiring on or before this day: `urgent` (default: 1 month). */
  urgent: string;
  /** ... `soon` (default: 2 months). */
  soon: string;
  /** ... `watch`, the outer lead time (default: 3 months). */
  watch: string;
}

/** The out-of-the-box lead times when the owner has set none: 3, 2 and 1 months. */
export const DEFAULT_BANNER_MONTHS = { urgent: 1, soon: 2, watch: 3 } as const;

/**
 * The tier boundaries for one batch, as dates.
 *
 * With no owner rule (`leads` null) they are 1, 2 and 3 calendar months from `asOf`. With the
 * owner's lead times (days), sorted shortest first: the shortest is `urgent`, the next `soon`, and
 * the longest is the outer `watch` limit. One lead time means only `urgent`; two mean `urgent` and
 * `soon`. (180/90/30 gives watch 180, soon 90, urgent 30.)
 */
export function tierCutoffs(asOfIso: string, leads: readonly ExpiryLead[] | null): TierCutoffs {
  if (!leads || leads.length === 0) {
    return {
      urgent: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.urgent),
      soon: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.soon),
      watch: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.watch),
    };
  }
  const days = [...new Set(leads.map((l) => l.days))].sort((a, b) => a - b);
  const plus = (n: number): string =>
    new Date(Date.parse(`${asOfIso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const first = days[0] ?? 0;
  const second = days[1] ?? first;
  const last = days[days.length - 1] ?? first;
  return { urgent: plus(first), soon: plus(second), watch: plus(last) };
}

/**
 * The tier of a batch that expires on `expiryIso`, or null when it is further away than the outer
 * lead time. A batch is expired from the day AFTER its expiry date (it can still be sold on its
 * last day), the same rule the sale guards use.
 */
export function bannerTierOf(
  expiryIso: string,
  asOfIso: string,
  cutoffs: TierCutoffs,
): ExpiryBannerTier | null {
  if (expiryIso === NO_EXPIRY_DATE) return null;
  if (expiryIso < asOfIso) return 'expired';
  if (expiryIso <= cutoffs.urgent) return 'urgent';
  if (expiryIso <= cutoffs.soon) return 'soon';
  if (expiryIso <= cutoffs.watch) return 'watch';
  return null;
}

/** The answer already recorded for a batch (the latest, at the highest tier). */
export interface ExpiryAck {
  tier: ExpiryBannerTier;
  action: ExpiryAckAction;
  by: string;
  /** The person's name, when they are still a user. */
  byName: string | null;
  at: string;
  note: string | null;
}

/**
 * Does this batch still need an answer?
 *  - Expired stock in stock always does: it clears only when the batch is quarantined, returned or
 *    written off (it then has no stock or no sellable status and is not listed at all).
 *  - Otherwise it does until someone answers at this tier or a more urgent one, so a batch that
 *    moves to a more urgent tier brings the banner back.
 */
export function needsResponse(tier: ExpiryBannerTier, ack: ExpiryAck | null): boolean {
  if (tier === 'expired') return true;
  if (!ack) return true;
  return EXPIRY_TIER_RANK[ack.tier] < EXPIRY_TIER_RANK[tier];
}

/** Actions allowed for a tier: expired stock cannot be left on the shelf or discounted. */
export function allowedActions(tier: ExpiryBannerTier): ExpiryAckAction[] {
  return tier === 'expired'
    ? ['return_to_supplier', 'quarantine', 'write_off']
    : ['return_to_supplier', 'quarantine', 'discount', 'leave_on_shelf'];
}

export interface BannerBatch {
  batchId: string;
  productId: string;
  product: string;
  batchNo: string;
  expiryDate: string;
  /** Negative = already expired. */
  daysLeft: number;
  tier: ExpiryBannerTier;
  status: string;
  qtyBase: number;
  /** "3 Box (100) + 4 Tablet": the stock in the units people count in. */
  qtyLabel: string;
  supplier: string | null;
  ack: ExpiryAck | null;
  needsResponse: boolean;
}

export type TierCounts = Record<ExpiryBannerTier, number>;

export interface ExpiryBannerState {
  asOfDateIso: string;
  /** Every batch in a tier, most urgent (then soonest) first. */
  batches: BannerBatch[];
  /** Batches in each tier, answered or not. */
  counts: TierCounts;
  /** Batches that still need an answer, per tier: what the banner shows. */
  pending: TierCounts;
  /** The most urgent tier that still needs an answer; null when the banner is clear. */
  topPending: ExpiryBannerTier | null;
}

const emptyCounts = (): TierCounts => ({ expired: 0, urgent: 0, soon: 0, watch: 0 });

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000,
  );
}

const TIER_BY_RANK = Object.fromEntries(
  Object.entries(EXPIRY_TIER_RANK).map(([k, v]) => [v, k]),
) as Record<number, ExpiryBannerTier>;

interface RuleLeadsRow {
  params_json: string;
}
const leadsOf = (r: RuleLeadsRow): ExpiryLead[] =>
  (JSON.parse(r.params_json) as { leads: ExpiryLead[] }).leads;

type Db = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/**
 * The lead times that apply to a product, from the owner's rules (product, then category, then
 * global; a rule that is switched off mutes that scope), else null for the defaults.
 */
async function leadsFor(
  rules: Awaited<ReturnType<typeof loadRules>>,
  productId: string,
  category: string | null,
): Promise<{ leads: ExpiryLead[] | null; muted: boolean }> {
  const { rule, muted } = resolveRule(rules, productId, category);
  return { leads: rule ? leadsOf(rule) : null, muted };
}

/**
 * What the banner shows: batches with stock on hand (qty > 0) in a tier, from the projections with
 * indexed reads (`batches(expiry_date)`, `stock_levels` by primary key). Quarantined, recalled and
 * damaged batches are already out of sale and not listed. Expired stock in stock is always listed,
 * even where the owner muted the product's expiry alerts (selling it is blocked either way).
 */
export async function loadExpiryBanner(
  db: Db,
  opts: { asOfDateIso: string },
): Promise<ExpiryBannerState> {
  const { asOfDateIso } = opts;
  const rules = await loadRules(db as Kysely<LedgerDatabase>, 'expiry');
  // Nothing is listed beyond the widest outer lead time of any rule (or the 3-month default).
  let horizon = tierCutoffs(asOfDateIso, null).watch;
  for (const r of rules.values()) {
    if (r.active !== 1) continue;
    const w = tierCutoffs(asOfDateIso, leadsOf(r)).watch;
    if (w > horizon) horizon = w;
  }

  const rows = await db
    .selectFrom('batches as b')
    .innerJoin('stock_levels as sl', 'sl.batch_id', 'b.id')
    .innerJoin('products as p', 'p.id', 'b.product_id')
    .leftJoin('suppliers as s', 's.id', 'b.supplier_id')
    .leftJoin('expiry_acks as a', 'a.batch_id', 'b.id')
    .leftJoin('users as u', 'u.id', 'a.ack_by')
    .select([
      'b.id as batch_id',
      'b.batch_no',
      'b.expiry_date',
      'b.status',
      'p.id as product_id',
      'p.brand_name',
      'p.strength_value',
      'p.strength_unit',
      'p.therapeutic_class',
      'sl.qty_base',
      's.name as supplier_name',
      'a.tier as ack_tier',
      'a.action as ack_action',
      'a.ack_by',
      'u.display_name as ack_by_name',
      'a.ack_at',
      'a.note as ack_note',
    ])
    .where('b.expiry_date', '<=', horizon)
    .where('sl.qty_base', '>', 0)
    // 'expired' is a status the sale guard also uses; both it and 'available' are still on the shelf.
    .where('b.status', 'in', ['available', 'expired'])
    .execute();

  const batches: BannerBatch[] = [];
  for (const r of rows) {
    const { leads, muted } = await leadsFor(rules, r.product_id, r.therapeutic_class);
    const tier = bannerTierOf(r.expiry_date, asOfDateIso, tierCutoffs(asOfDateIso, leads));
    if (!tier) continue;
    if (muted && tier !== 'expired') continue;
    const ack: ExpiryAck | null =
      r.ack_tier !== null && r.ack_action !== null && r.ack_by !== null && r.ack_at !== null
        ? {
            tier: TIER_BY_RANK[r.ack_tier] ?? 'watch',
            action: r.ack_action as ExpiryAckAction,
            by: r.ack_by,
            byName: r.ack_by_name,
            at: r.ack_at,
            note: r.ack_note,
          }
        : null;
    const name = r.strength_value
      ? `${r.brand_name} ${r.strength_value}${r.strength_unit ?? ''}`
      : r.brand_name;
    batches.push({
      batchId: r.batch_id,
      productId: r.product_id,
      product: name,
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      daysLeft: daysBetween(asOfDateIso, r.expiry_date),
      tier,
      status: r.status,
      qtyBase: r.qty_base,
      qtyLabel: '',
      supplier: r.supplier_name,
      ack,
      needsResponse: needsResponse(tier, ack),
    });
  }
  const units = await unitsByProduct(db as Kysely<LedgerDatabase>, [
    ...new Set(batches.map((b) => b.productId)),
  ]);
  for (const b of batches) b.qtyLabel = qtyLabel(b.qtyBase, units.get(b.productId) ?? []);
  batches.sort(
    (x, y) =>
      EXPIRY_TIER_RANK[y.tier] - EXPIRY_TIER_RANK[x.tier] ||
      x.expiryDate.localeCompare(y.expiryDate) ||
      x.batchId.localeCompare(y.batchId),
  );
  const counts = emptyCounts();
  const pending = emptyCounts();
  for (const b of batches) {
    counts[b.tier] += 1;
    if (b.needsResponse) pending[b.tier] += 1;
  }
  const topPending = BANNER_TIERS_BY_URGENCY.find((t) => pending[t] > 0) ?? null;
  return { asOfDateIso, batches, counts, pending, topPending };
}

/** "3 batches expired · 5 expire within 1 month · 12 within 2 months" (the banner's headline). */
export function bannerSummary(pending: TierCounts, outerLabel = '3 months'): string {
  const parts: string[] = [];
  if (pending.expired > 0) {
    parts.push(`${String(pending.expired)} batch${pending.expired === 1 ? '' : 'es'} expired`);
  }
  if (pending.urgent > 0) {
    parts.push(`${String(pending.urgent)} expire${pending.urgent === 1 ? 's' : ''} within 1 month`);
  }
  if (pending.soon > 0) parts.push(`${String(pending.soon)} within 2 months`);
  if (pending.watch > 0) parts.push(`${String(pending.watch)} within ${outerLabel}`);
  return parts.join(' · ');
}

/** An expiry answer that does not apply (already answered, expired stock left on the shelf ...). */
export class ExpiryAckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpiryAckError';
  }
}

/**
 * Validates `expiry.acknowledged` against the stock inside the dispatch transaction.
 *  - The batch must exist and be in the tier the answer names (the screen may be a day old: the
 *    caller reloads and answers again).
 *  - Expired stock cannot be answered with "leave on the shelf" or "discount".
 *  - Answering the same tier (or a higher one) twice is refused, so a double click or a second
 *    tab never writes a second answer. Callers that race on purpose ignore `ExpiryAckError`.
 */
export async function guardExpiryAck(
  trx: Transaction<LedgerDatabase>,
  payload: LedgerOpPayloadMap['expiry.acknowledged'],
  asOfDateIso: string,
): Promise<void> {
  const row = await trx
    .selectFrom('batches as b')
    .innerJoin('products as p', 'p.id', 'b.product_id')
    .select(['b.expiry_date', 'p.id as product_id', 'p.therapeutic_class'])
    .where('b.id', '=', payload.batchId)
    .executeTakeFirst();
  if (!row) throw new ExpiryAckError(`Unknown batch: ${payload.batchId}`);
  const rules = await loadRules(trx, 'expiry');
  const { leads } = await leadsFor(rules, row.product_id, row.therapeutic_class);
  const actual = bannerTierOf(row.expiry_date, asOfDateIso, tierCutoffs(asOfDateIso, leads));
  if (actual !== payload.tier) {
    throw new ExpiryAckError(
      actual
        ? `This batch is now in a different expiry tier (${actual}): review it again`
        : 'This batch is not near expiry',
    );
  }
  if (!allowedActions(payload.tier).includes(payload.action)) {
    throw new ExpiryAckError(
      payload.tier === 'expired'
        ? 'Expired stock cannot be left on the shelf or discounted: quarantine, return or write it off'
        : 'Write-off is only for expired stock',
    );
  }
  const prior = await trx
    .selectFrom('expiry_acks')
    .select('tier')
    .where('batch_id', '=', payload.batchId)
    .executeTakeFirst();
  if (prior && prior.tier >= EXPIRY_TIER_RANK[payload.tier]) {
    throw new ExpiryAckError('This batch has already been answered at this expiry tier');
  }
}

/** Types of ops that may change what the banner shows (screens refresh on these). */
export const BANNER_RELEVANT_OPS: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'batch.received',
  'batch.status_changed',
  'stock.moved',
  'sale.completed',
  'expiry.acknowledged',
]);

/**
 * Records the answer. Idempotent: answering a batch at a tier that was already answered (a double
 * click, a second tab) does nothing and returns false.
 */
export async function acknowledgeExpiry(
  bus: CommandBus,
  ctx: CommandContext,
  input: {
    batchId: string;
    tier: ExpiryBannerTier;
    action: ExpiryAckAction;
    note?: string | null;
  },
): Promise<boolean> {
  const nowMs = ctx.nowMs ?? Date.now();
  try {
    await bus.dispatch(
      {
        type: 'expiry.acknowledged',
        payload: {
          batchId: input.batchId,
          tier: input.tier,
          action: input.action,
          note: input.note?.trim() ? input.note.trim() : null,
          acknowledgedAt: new Date(nowMs).toISOString(),
        },
      },
      { ...ctx, nowMs },
    );
    return true;
  } catch (err) {
    if (err instanceof ExpiryAckError && /already been answered/.test(err.message)) return false;
    throw err;
  }
}

/** Today in Africa/Kampala, for callers that do not carry a context date. */
export const bannerToday = (nowMs: number = Date.now()): string => toKampalaIsoDate(nowMs);

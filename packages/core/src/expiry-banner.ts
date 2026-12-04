import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import { loadRules, qtyLabel, resolveRule, unitsByProduct } from './alerts.js';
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
 * The tier boundaries, as dates: FIXED calendar months from `asOf` (1, 2 and 3), whatever the owner's
 * alert rules say. The owner asked for these tiers, and the words on the banner say "1 month",
 * "2 months" and "3 months", so the cutoffs must be exactly those. The alert rules (lead days for
 * notifications) are separate; the only thing a rule does here is mute a product.
 */
export function tierCutoffs(asOfIso: string): TierCutoffs {
  return {
    urgent: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.urgent),
    soon: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.soon),
    watch: addMonthsIso(asOfIso, DEFAULT_BANNER_MONTHS.watch),
  };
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

/**
 * The words for each tier. They state the real limits (the tiers ARE fixed calendar months), and
 * the banner, the review and the headline counts all read them from here.
 */
export const TIER_TEXT: Record<ExpiryBannerTier, { word: string; headline: string }> = {
  expired: { word: 'Expired', headline: 'Expired stock on the shelf' },
  urgent: { word: 'Within 1 month', headline: 'Stock expires within 1 month' },
  soon: { word: 'Within 2 months', headline: 'Stock expires within 2 months' },
  watch: { word: 'Within 3 months', headline: 'Stock is nearing expiry (within 3 months)' },
};

/** The answers that take the stock off the shelf. */
const EXIT_ACTIONS: readonly ExpiryAckAction[] = ['return_to_supplier', 'quarantine', 'write_off'];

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

type Db = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/** A product whose expiry alerts the owner switched off stays quiet (except expired stock). */
const isMuted = (
  rules: Awaited<ReturnType<typeof loadRules>>,
  productId: string,
  category: string | null,
): boolean => resolveRule(rules, productId, category).muted;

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
  const cutoffs = tierCutoffs(asOfDateIso);
  const horizon = cutoffs.watch;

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
    const tier = bannerTierOf(r.expiry_date, asOfDateIso, cutoffs);
    if (!tier) continue;
    if (tier !== 'expired' && isMuted(rules, r.product_id, r.therapeutic_class)) continue;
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
export function bannerSummary(pending: TierCounts): string {
  const parts: string[] = [];
  if (pending.expired > 0) {
    parts.push(`${String(pending.expired)} batch${pending.expired === 1 ? '' : 'es'} expired`);
  }
  if (pending.urgent > 0) {
    parts.push(`${String(pending.urgent)} expire${pending.urgent === 1 ? 's' : ''} within 1 month`);
  }
  if (pending.soon > 0) parts.push(`${String(pending.soon)} within 2 months`);
  if (pending.watch > 0) parts.push(`${String(pending.watch)} within 3 months`);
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
    .leftJoin('stock_levels as sl', 'sl.batch_id', 'b.id')
    .select([
      'b.expiry_date',
      'b.status',
      'p.id as product_id',
      'p.therapeutic_class',
      'sl.qty_base',
    ])
    .where('b.id', '=', payload.batchId)
    .executeTakeFirst();
  if (!row) throw new ExpiryAckError(`Unknown batch: ${payload.batchId}`);
  const actual = bannerTierOf(row.expiry_date, asOfDateIso, tierCutoffs(asOfDateIso));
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
  // The banner only lists batches that are on the shelf (stock on hand, still on sale). An answer
  // for one that is not is refused, with one exception: how it LEFT the shelf (quarantine, return,
  // write-off) is recorded just after the stock change itself, so those three are accepted.
  const onShelf =
    (row.qty_base ?? 0) > 0 && (row.status === 'available' || row.status === 'expired');
  if (!onShelf && !EXIT_ACTIONS.includes(payload.action)) {
    throw new ExpiryAckError('This batch is no longer on the shelf, so there is nothing to answer');
  }
  if (onShelf && payload.tier !== 'expired') {
    const rules = await loadRules(trx, 'expiry');
    if (isMuted(rules, row.product_id, row.therapeutic_class)) {
      throw new ExpiryAckError('Expiry alerts are switched off for this product');
    }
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

/**
 * Reserved `refType` on `stock.moved`: "take the WHOLE batch out" (return to supplier or expiry
 * write-off). The command bus swaps the placeholder quantity for the quantity on hand, read inside
 * the same write transaction, so a sale on another till can neither make the batch go negative nor
 * leave stock behind. The op that is stored carries the real quantity and `refType` 'expiry_banner'.
 */
export const REMOVE_ALL_REF = 'expiry_banner_all';

/** Called by the command bus for every `stock.moved`; a no-op unless it is the reserved kind. */
export async function resolveRemoveAll(
  trx: Transaction<LedgerDatabase>,
  payload: LedgerOpPayloadMap['stock.moved'],
): Promise<LedgerOpPayloadMap['stock.moved']> {
  if (payload.refType !== REMOVE_ALL_REF) return payload;
  if (payload.movementType !== 'return_supplier' && payload.movementType !== 'expire_writeoff') {
    throw new ExpiryAckError('Only a return or a write-off can take a whole batch out');
  }
  const row = await trx
    .selectFrom('batches as b')
    .innerJoin('stock_levels as sl', 'sl.batch_id', 'b.id')
    .select(['b.status', 'b.product_id', 'sl.qty_base'])
    .where('b.id', '=', payload.batchId)
    .executeTakeFirst();
  if (!row || row.qty_base <= 0) throw new ExpiryAckError('This batch has no stock left');
  if (row.status !== 'available' && row.status !== 'expired') {
    throw new ExpiryAckError(`This batch is ${row.status}, not on sale: nothing to move`);
  }
  if (row.product_id !== payload.productId) {
    throw new ExpiryAckError('This batch belongs to a different product');
  }
  return { ...payload, qtyBase: -row.qty_base, refType: 'expiry_banner' };
}

/**
 * Takes a whole batch off the shelf by returning it to the supplier or writing it off. The
 * quantity moved is the one on hand when the write happens (`resolveRemoveAll`, same transaction).
 * Returns the base units moved.
 */
export async function removeBatchStock(
  db: Kysely<LedgerDatabase>,
  bus: CommandBus,
  ctx: CommandContext,
  input: {
    batchId: string;
    movementType: 'return_supplier' | 'expire_writeoff';
    movementId: string;
    reason: string;
  },
): Promise<number> {
  const batch = await db
    .selectFrom('batches')
    .select('product_id')
    .where('id', '=', input.batchId)
    .executeTakeFirst();
  if (!batch) throw new ExpiryAckError(`Unknown batch: ${input.batchId}`);
  const op = await bus.dispatch(
    {
      type: 'stock.moved',
      payload: {
        movementId: input.movementId,
        batchId: input.batchId,
        productId: batch.product_id,
        qtyBase: -1, // placeholder: replaced inside the transaction
        movementType: input.movementType,
        refType: REMOVE_ALL_REF,
        refId: input.batchId,
        reason: input.reason,
      },
    },
    ctx,
  );
  return -op.payload.qtyBase;
}

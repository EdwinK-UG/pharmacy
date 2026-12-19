import { readStoredVoiceRecord } from './voice-sale/record.js';
import type { LedgerDatabase } from '@dawa/db';
import { CompiledQuery, sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import {
  sha256Hex,
  verifyHashChain,
  type ChainedOp,
  type HashChainError,
  type VerifyChainOptions,
} from './hash-chain.js';
import { mergedCostPerBaseUnit } from './batch-merge.js';
import {
  NOT_PERMITTED_CONFLICT,
  noteOpApplied,
  opPermittedHere,
  recordNotPermittedOp,
  withCheckFactsKept,
} from './op-permission-check.js';
import {
  KEY_AFTER_RESTORE_CONFLICT,
  NOT_SIGNED_CONFLICT,
  opSignatureState,
  recordSignatureState,
} from './op-signature-check.js';
import { parseHlc } from './hlc.js';
import { formatUgx, ugx } from './money.js';
import { canonicalJson } from './canonical.js';
import {
  ERASED_NAME,
  isScrubPlaceholder,
  normaliseSearchName,
  scrubbedUpsertPayload,
} from './patients.js';
import { compareOpOrder, SCRUB_PENDING_PREFIX } from './sync-order.js';
import { retainUntil } from './rx-checklist.js';
import {
  EXPIRY_TIER_RANK,
  validateOpPayload,
  type LedgerOpPayloadMap,
  type LedgerOpType,
  type Op,
} from './ops.js';

type DbOrTrx = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/**
 * The hot projection statements as SQL text built once per shape and run without Kysely's per-call
 * build and compile (R1-P2 (b): about 10 us a statement, a large part of a 100k-op replay's time
 * outside SQLite). Only for statements whose text is fixed by the code: table and column names
 * are constants, every value is a bound parameter.
 */
const SQL_TEXT = new Map<string, string>();

/** `INSERT INTO table (columns) VALUES (?, ...), ... <tail>` for `rows` rows. */
function insertSql(table: string, columns: readonly string[], rows: number, tail = ''): string {
  const key = `${table}\u0000${columns.join(',')}\u0000${String(rows)}\u0000${tail}`;
  let text = SQL_TEXT.get(key);
  if (!text) {
    const row = `(${columns.map(() => '?').join(', ')})`;
    text =
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES ` +
      Array.from({ length: rows }, () => row).join(', ') +
      (tail ? ` ${tail}` : '');
    SQL_TEXT.set(key, text);
  }
  return text;
}

/** Runs prepared SQL text in the caller's transaction; `undefined` values are bound as NULL. */
async function runSql<R = Record<string, unknown>>(
  trx: DbOrTrx,
  text: string,
  params: readonly unknown[],
): Promise<R[]> {
  const bound = params.map((v) => (v === undefined ? null : v));
  return (await trx.executeQuery<R>(CompiledQuery.raw(text, bound))).rows;
}

const LWW_COLUMNS = ['entity_type', 'entity_id', 'field', 'hlc', 'op_id'] as const;
// The row is written only when the candidate is newer (higher hlc; on a tie, higher op id).
const LWW_TAIL =
  'ON CONFLICT ("entity_type", "entity_id", "field") DO UPDATE SET "hlc" = excluded."hlc", ' +
  '"op_id" = excluded."op_id" WHERE "entity_field_hlc"."hlc" < excluded."hlc" OR ' +
  '("entity_field_hlc"."hlc" = excluded."hlc" AND "entity_field_hlc"."op_id" < excluded."op_id") ' +
  'RETURNING "field"';

/**
 * Per-field last-writer-wins for several fields of one entity: records (hlc, op id) for each field
 * this op is the newest writer of and returns those fields. A field a newer op (or this same op)
 * already wrote is left alone. ONE statement for all of an op's fields (R2-P5, R1-P2 (a): it was a
 * read then a write per field): each row's upsert only updates when the candidate is newer, and
 * RETURNING says which rows were written. HLCs and op ids are ASCII, so SQLite's text order is the
 * same as JavaScript's string order.
 */
async function winningFields(
  trx: DbOrTrx,
  entityType: string,
  entityId: string,
  fields: readonly string[],
  hlc: string,
  opId: string,
): Promise<Set<string>> {
  const won = new Set<string>();
  for (const chunk of chunked(fields, rowsPerInsert(LWW_COLUMNS.length))) {
    const rows = await runSql<{ field: string }>(
      trx,
      insertSql('entity_field_hlc', LWW_COLUMNS, chunk.length, LWW_TAIL),
      chunk.flatMap((f) => [entityType, entityId, f, hlc, opId]),
    );
    for (const r of rows) won.add(r.field);
  }
  return won;
}

/** `winningFields` for one field. */
async function shouldApplyField(
  trx: DbOrTrx,
  entityType: string,
  entityId: string,
  field: string,
  hlc: string,
  opId: string,
): Promise<boolean> {
  return (await winningFields(trx, entityType, entityId, [field], hlc, opId)).has(field);
}

/**
 * The column updates an op wins under per-field last-writer-wins, for `[field, column, value]`
 * entries (an `undefined` value is not part of the op): one statement for all of them.
 */
async function lwwUpdates(
  trx: DbOrTrx,
  entityType: string,
  entityId: string,
  fieldMap: ReadonlyArray<readonly [string, string, unknown]>,
  hlc: string,
  opId: string,
): Promise<Record<string, unknown>> {
  const present = fieldMap.filter(([, , value]) => value !== undefined);
  const updates: Record<string, unknown> = {};
  if (present.length === 0) return updates;
  const won = await winningFields(
    trx,
    entityType,
    entityId,
    present.map(([field]) => field),
    hlc,
    opId,
  );
  for (const [field, column, value] of present) if (won.has(field)) updates[column] = value;
  return updates;
}

/**
 * Erasure is the ONE place an op's payload is rewritten after the fact (ADR-024 section 6). Every
 * earlier `patient.upserted` op of the erased patient listed in `scrubbedOps` has its personal data
 * replaced by the empty-field placeholder. It runs when the erase is first applied, when a
 * rebuild replays it (already scrubbed: nothing to do) and when an erase arrives from elsewhere
 * with the original ops (they are scrubbed on arrival). The op's `hash` is never touched: the
 * integrity check proves the chain by link plus the recorded digest of the placeholder.
 */
export async function patientScrubDigest(patientId: string, createdAt?: string): Promise<string> {
  return sha256Hex(canonicalJson(scrubbedUpsertPayload(patientId, createdAt)));
}

export async function scrubPatientOps(
  trx: DbOrTrx,
  p: LedgerOpPayloadMap['patient.erased'],
): Promise<void> {
  for (const [opId, digest] of Object.entries(p.scrubbedOps)) {
    const row = await trx
      .selectFrom('ops')
      .select(['id', 'type', 'payload'])
      .where('id', '=', opId)
      .executeTakeFirst();
    if (!row || row.type !== 'patient.upserted') continue;
    const current = JSON.parse(row.payload) as { patientId?: string; createdAt?: string };
    if (current.patientId !== p.patientId) continue;
    const placeholder = scrubbedUpsertPayload(p.patientId, current.createdAt);
    const placeholderJson = canonicalJson(placeholder);
    if ((await sha256Hex(placeholderJson)) !== digest) continue; // not the placeholder the erase vouched for
    if (canonicalJson(current) === placeholderJson) continue;
    await trx
      .updateTable('ops')
      .set({ payload: JSON.stringify(placeholder) })
      .where('id', '=', opId)
      .execute();
  }
}

/** Rows per multi-row INSERT, so a statement never binds more than ~900 values (SQLite floor 999). */
function rowsPerInsert(columns: number): number {
  return Math.max(1, Math.floor(900 / columns));
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface MovementInput {
  id: string;
  opId: string;
  batchId: string;
  productId: string;
  qtyBase: number;
  type: string;
  refType?: string | null;
  refId?: string | null;
  reason?: string | null;
}

/**
 * Records stock movements and keeps `stock_levels` equal to SUM(stock_movements.qty_base) per batch.
 * Stock quantities are NEVER written directly: a level only ever changes by the movements just
 * recorded. The movements go in with one multi-row INSERT that returns the ids it really inserted
 * (a movement already there, an op applied again, changes nothing), then each touched batch's level
 * is raised by the sum of ITS new movements in one upsert (R1-P5, R2-P5: the old way read
 * SUM(qty_base) over all of a batch's movements after every movement). Integer additions commute,
 * so the level is the same in any order, and `verifyLedgerIntegrity` still recomputes every level
 * from the movements as its check. The level's product is the last new movement's, as before.
 */
async function recordMovements(trx: DbOrTrx, movements: readonly MovementInput[]): Promise<void> {
  if (movements.length === 0) return;
  const inserted = new Set<string>();
  for (const chunk of chunked(movements, rowsPerInsert(MOVEMENT_COLUMNS.length))) {
    const rows = await runSql<{ id: string }>(
      trx,
      insertSql('stock_movements', MOVEMENT_COLUMNS, chunk.length, MOVEMENT_TAIL),
      chunk.flatMap((m) => [
        m.id,
        m.opId,
        m.batchId,
        m.productId,
        m.qtyBase,
        m.type,
        m.refType ?? null,
        m.refId ?? null,
        m.reason ?? null,
      ]),
    );
    for (const r of rows) inserted.add(r.id);
  }
  const perBatch = new Map<string, { productId: string; qtyBase: number }>();
  for (const m of movements) {
    if (!inserted.delete(m.id)) continue;
    const level = perBatch.get(m.batchId);
    if (level) {
      level.productId = m.productId;
      level.qtyBase += m.qtyBase;
    } else {
      perBatch.set(m.batchId, { productId: m.productId, qtyBase: m.qtyBase });
    }
  }
  for (const chunk of chunked([...perBatch], rowsPerInsert(LEVEL_COLUMNS.length))) {
    await runSql(
      trx,
      insertSql('stock_levels', LEVEL_COLUMNS, chunk.length, LEVEL_TAIL),
      chunk.flatMap(([batchId, l]) => [batchId, l.productId, l.qtyBase]),
    );
  }
}

const MOVEMENT_COLUMNS = [
  'id',
  'op_id',
  'batch_id',
  'product_id',
  'qty_base',
  'type',
  'ref_type',
  'ref_id',
  'reason',
] as const;
const MOVEMENT_TAIL = 'ON CONFLICT ("id") DO NOTHING RETURNING "id"';
const LEVEL_COLUMNS = ['batch_id', 'product_id', 'qty_base'] as const;
const LEVEL_TAIL =
  'ON CONFLICT ("batch_id") DO UPDATE SET "product_id" = excluded."product_id", ' +
  '"qty_base" = "stock_levels"."qty_base" + excluded."qty_base"';

function recordMovement(trx: DbOrTrx, movement: MovementInput): Promise<void> {
  return recordMovements(trx, [movement]);
}

/**
 * Reconciles unresolved negative-stock movements for `productId` against a newly received batch,
 * strictly capped by `receivedQtyBase` so the batch never drops below 0. Any uncovered negative
 * remainder stays open (`reconciled_batch_id IS NULL`) for the next batch or GRN (Q06 FEFO).
 */
async function reconcileUnallocatedStockForBatch(
  trx: DbOrTrx,
  opId: string,
  batchId: string,
  productId: string,
  receivedQtyBase: number,
  reason: string,
): Promise<void> {
  let remainingInBatch = receivedQtyBase;
  if (remainingInBatch <= 0) return;

  const unresolved = await trx
    .selectFrom('unallocated_stock_movements')
    .selectAll()
    .where('product_id', '=', productId)
    .where('reconciled_batch_id', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  for (const neg of unresolved) {
    if (remainingInBatch <= 0) break;
    const needed = Math.abs(neg.qty_base);
    if (needed <= 0) continue;
    const take = Math.min(needed, remainingInBatch);

    await recordMovement(trx, {
      id: `reconcile-${neg.id}-${batchId}`,
      opId,
      batchId,
      productId,
      qtyBase: -take,
      type: 'sale',
      refType: 'negative_reconcile',
      refId: neg.id,
      reason,
    });

    remainingInBatch -= take;
    if (take === needed) {
      await trx
        .updateTable('unallocated_stock_movements')
        .set({
          qty_base: 0,
          reconciled_batch_id: batchId,
          reconciled_op_id: opId,
        })
        .where('id', '=', neg.id)
        .execute();
    } else {
      // Partial coverage: keep the remaining negative balance open for the next batch/GRN
      await trx
        .updateTable('unallocated_stock_movements')
        .set({
          qty_base: -(needed - take),
        })
        .where('id', '=', neg.id)
        .execute();
    }
  }
}

/**
 * An opening stock count reads what is on the shelf NOW. Goods sold before that moment on "no stock"
 * (the till's negative-stock path, Q06) were already gone from the shelf when the person counted, so
 * charging them to the counted batch again would count them twice: the count settles those rows
 * with no movement (marker `COUNTED`). Goods sold after `countedAt` were still on the shelf when it
 * was counted, so they ARE charged to the batch (the normal `negative_reconcile` movement, capped
 * at the batch quantity). Returns the quantity settled each way.
 */
async function settleUnallocatedForOpeningCount(
  trx: DbOrTrx,
  opId: string,
  batchId: string,
  productId: string,
  countedAt: string,
  qtyBase: number,
): Promise<{ absorbedBase: number; reconciledBase: number }> {
  const earlier = await trx
    .selectFrom('unallocated_stock_movements')
    .selectAll()
    .where('product_id', '=', productId)
    .where('reconciled_batch_id', 'is', null)
    .where('created_at', '<=', countedAt)
    .execute();
  let absorbedBase = 0;
  for (const row of earlier) {
    absorbedBase += Math.abs(row.qty_base);
    await trx
      .updateTable('unallocated_stock_movements')
      .set({ qty_base: 0, reconciled_batch_id: 'COUNTED', reconciled_op_id: opId })
      .where('id', '=', row.id)
      .execute();
  }
  await reconcileUnallocatedStockForBatch(
    trx,
    opId,
    batchId,
    productId,
    qtyBase,
    'Reconciled a no-stock sale made after the opening count of this item',
  );
  const sold = await trx
    .selectFrom('stock_movements')
    .select(sql<number>`COALESCE(SUM(qty_base), 0)`.as('total'))
    .where('batch_id', '=', batchId)
    .where('ref_type', '=', 'negative_reconcile')
    .where('op_id', '=', opId)
    .executeTakeFirst();
  return { absorbedBase, reconciledBase: Math.abs(Number(sold?.total ?? 0)) };
}

/** Cash that stayed in the drawer for a sale: cash tendered minus the change handed back. */
async function saleNetCashUgx(trx: DbOrTrx, saleId: string): Promise<number> {
  const sale = await trx
    .selectFrom('sales')
    .select('total')
    .where('id', '=', saleId)
    .executeTakeFirst();
  if (!sale) return 0;
  const pays = await trx
    .selectFrom('payments')
    .select(['method', 'amount'])
    .where('sale_id', '=', saleId)
    .execute();
  const tendered = pays.reduce((a, x) => a + x.amount, 0);
  const cash = pays.filter((x) => x.method === 'cash').reduce((a, x) => a + x.amount, 0);
  return Math.max(0, cash - Math.max(0, tendered - sale.total));
}

/**
 * Remembers that a retail void or refund happened in `shiftId`, with the cash that left the drawer
 * (final review A, item 7). Ops without a shift (written before the field existed) leave nothing:
 * the Z-report then nets them in the sale's own shift as it always did.
 */
async function recordSaleReversalCash(
  trx: DbOrTrx,
  kind: 'sale_void' | 'sale_refund',
  id: string,
  saleId: string,
  shiftId: string | null | undefined,
  at: string,
): Promise<void> {
  if (!shiftId) return;
  await trx
    .insertInto('shift_cash_events')
    .values({
      id,
      kind,
      shift_id: shiftId,
      sale_id: saleId,
      amount_ugx: await saleNetCashUgx(trx, saleId),
      at,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
}

const SALE_REVERSAL_TYPES = ['sale.voided', 'sale.refunded'] as const;

interface StoredOp {
  id: string;
  hlc: string;
  type: string;
  payload: string;
}

/** Every void and refund of `saleId` in the ledger, in (hlc, id) order. */
function saleReversalOps(trx: DbOrTrx, saleId: string): Promise<StoredOp[]> {
  return storedOpsAbout(trx, SALE_REVERSAL_TYPES, 'originalSaleId', saleId);
}

function reversalId(row: StoredOp): string | undefined {
  const p = JSON.parse(row.payload) as { voidId?: unknown; refundId?: unknown };
  const id = row.type === 'sale.voided' ? p.voidId : p.refundId;
  return typeof id === 'string' ? id : undefined;
}

/**
 * A sale is reversed (voided or refunded) once. Two tills can each reverse the same sale while
 * offline; after sync the first reversal in (hlc, id) order is the one that counts on every device,
 * and this later one changes neither stock nor the shift's cash (R1-M1). Its till still paid the
 * customer, so the clash is recorded for the owner (`sync_conflicts`, kind `sale_reversal`): the
 * contested "code" is the sale, the winner and loser are the reversal ids (`voidId` / `refundId`).
 *
 * Reversals of one sale never commute (footprint `reversal:S` is `rw`), so they are always applied
 * in (hlc, id) order and the one that set the status is the first stored reversal that sorts before
 * this op. Applying that first reversal again finds none before it and records nothing. One till's
 * own ledger never gets here: the command bus refuses a second void or refund of a sale.
 */
async function recordSecondSaleReversal(
  trx: DbOrTrx,
  op: Op,
  saleId: string,
  loserReversalId: string,
): Promise<void> {
  const first = (await saleReversalOps(trx, saleId)).find(
    (r) => r.id !== op.id && compareOpOrder(r, op) < 0,
  );
  const winnerId = first ? reversalId(first) : undefined;
  if (!winnerId) return;
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: 'sale_reversal',
      code: saleId,
      winner_id: winnerId,
      winner_product_id: null,
      loser_id: loserReversalId,
      loser_product_id: null,
      device_id: op.deviceId,
      at_hlc: op.hlc,
    })
    .onConflict((oc) => oc.column('op_id').doNothing())
    .execute();
}

type ReturnPayload = LedgerOpPayloadMap['wholesale.return_posted'];

/** A return line with the invoice line and batch it takes back (lines with neither are skipped). */
interface ResolvedReturnLine {
  line: ReturnPayload['lines'][number];
  original: Selectable<LedgerDatabase['sale_lines']> & { batch_id: string };
  origBatch: Selectable<LedgerDatabase['batches']>;
}

/** Base units of `originalLineId` that the credit notes `notes` took back (all others if null). */
async function takenBack(
  trx: DbOrTrx,
  originalLineId: string,
  creditNoteId: string,
  notes: readonly string[] | null,
): Promise<number> {
  if (notes?.length === 0) return 0;
  let q = trx
    .selectFrom('credit_note_lines')
    .select(sql<number>`COALESCE(SUM(qty_base), 0)`.as('total'))
    .where('original_line_id', '=', originalLineId)
    .where('document_id', '!=', creditNoteId);
  if (notes) q = q.where('document_id', 'in', notes);
  return Number((await q.executeTakeFirst())?.total ?? 0);
}

/** The first line of `lines` that goes over what is still returnable, given `notes` (see above). */
async function firstLineOver(
  trx: DbOrTrx,
  creditNoteId: string,
  lines: readonly ResolvedReturnLine[],
  notes: readonly string[] | null,
): Promise<string | null> {
  const taken = new Map<string, number>();
  for (const { line, original } of lines) {
    const already =
      (taken.get(line.originalLineId) ??
        (await takenBack(trx, line.originalLineId, creditNoteId, notes))) + line.qtyBase;
    taken.set(line.originalLineId, already);
    if (already > original.qty_base) return line.originalLineId;
  }
  return null;
}

/**
 * Whether this return takes back more of an invoice line than is still returnable (ADR-031): sold,
 * minus what the returns before it in ledger order took back, minus its own earlier lines. The same
 * rule as the bus's check (`listReturnableLines`), so a return written on one desk is never over:
 * only two desks taking back the same goods offline get here. The quick check counts every other
 * credit note applied so far (in ledger order that is exactly the earlier ones); only when it finds
 * one over is the answer confirmed against the returns that really sort before this op, so applying
 * a return again, even after later ones, gives the same answer. Returns the invoice line that went
 * over and the earlier returns of the invoice, or null.
 */
async function overReturn(
  trx: DbOrTrx,
  op: Op,
  p: ReturnPayload,
  lines: readonly ResolvedReturnLine[],
): Promise<{ lineId: string; earlier: ReturnPayload[] } | null> {
  if ((await firstLineOver(trx, p.creditNoteId, lines, null)) === null) return null;
  const earlier = (
    await storedOpsAbout(
      trx,
      ['wholesale.return_posted'],
      'originalDocumentId',
      p.originalDocumentId,
    )
  )
    .filter((r) => r.id !== op.id && compareOpOrder(r, op) < 0)
    .map((r) => JSON.parse(r.payload) as ReturnPayload);
  const lineId = await firstLineOver(
    trx,
    p.creditNoteId,
    lines,
    earlier.map((r) => r.creditNoteId),
  );
  return lineId === null ? null : { lineId, earlier };
}

/** Every stored op of `types` whose payload has `value` at `$.<field>`, in (hlc, id) order. */
async function storedOpsAbout(
  trx: DbOrTrx,
  types: readonly LedgerOpType[],
  field: string,
  value: string,
): Promise<StoredOp[]> {
  const rows = await trx
    .selectFrom('ops')
    .select(['id', 'hlc', 'type', 'payload'])
    .where('type', 'in', types)
    .where(sql<boolean>`json_extract(payload, ${`$.${field}`}) = ${value}`)
    .execute();
  return rows.sort(compareOpOrder);
}

/**
 * A return that went over (ADR-031) is recorded for the owner (`sync_conflicts`, kind
 * `wholesale_return`): the contested "code" is the invoice, the loser this credit note, and the
 * winner the return it clashed with: the latest earlier return that took back goods of the same
 * invoice line and counts in the books (is not itself a loser of such a clash). Earlier returns are
 * applied first in canonical order, so this is the same on every device and in a rebuild. When
 * none qualifies, the first earlier return on the line; the return itself when none did (it went
 * over on its own). The money it did not count is read from its op.
 */
async function recordConcurrentReturn(
  trx: DbOrTrx,
  op: Op,
  p: ReturnPayload,
  over: { lineId: string; earlier: readonly ReturnPayload[] },
): Promise<void> {
  const onLine = over.earlier.filter((r) => r.lines.some((l) => l.originalLineId === over.lineId));
  const losers = new Set(
    (
      await trx
        .selectFrom('sync_conflicts')
        .select('loser_id')
        .where('kind', '=', 'wholesale_return')
        .where('code', '=', p.originalDocumentId)
        .execute()
    ).map((r) => r.loser_id),
  );
  const first = [...onLine].reverse().find((r) => !losers.has(r.creditNoteId)) ?? onLine[0];
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: 'wholesale_return',
      code: p.originalDocumentId,
      winner_id: first?.creditNoteId ?? p.creditNoteId,
      winner_product_id: null,
      loser_id: p.creditNoteId,
      loser_product_id: null,
      device_id: op.deviceId,
      at_hlc: op.hlc,
    })
    .onConflict((oc) => oc.column('op_id').doNothing())
    .execute();
}

/**
 * Voids one no-stock sale line (Q06). The line is found by `sale_lines.movement_id`, not by
 * quantity. Every `negative_reconcile` movement a delivery already booked against it is
 * compensated (the stock goes back into the batch that was charged), then whatever part is still
 * open is cancelled so a later GRN does not charge it (final review A, MUST 2).
 */
async function voidUnallocatedSaleLine(
  trx: DbOrTrx,
  opId: string,
  voidId: string,
  reason: string,
  saleId: string,
  line: { movementId: string; originalMovementId: string },
): Promise<void> {
  const saleLine = await trx
    .selectFrom('sale_lines')
    .select(['id', 'product_id'])
    .where('movement_id', '=', line.originalMovementId)
    .where('sale_id', '=', saleId)
    .executeTakeFirst();
  if (!saleLine) return;

  const covered = await trx
    .selectFrom('stock_movements')
    .select(['id', 'batch_id', 'product_id', 'qty_base'])
    .where('ref_type', '=', 'negative_reconcile')
    .where('ref_id', '=', line.originalMovementId)
    .orderBy('id', 'asc')
    .execute();
  for (const m of covered) {
    await recordMovement(trx, {
      id: `${line.movementId}:${m.id}`,
      opId,
      batchId: m.batch_id,
      productId: m.product_id,
      qtyBase: -m.qty_base,
      type: 'refund',
      refType: 'sale_void',
      refId: voidId,
      reason,
    });
  }

  // The part no delivery has covered yet is cancelled (a fully covered row is already settled).
  await trx
    .updateTable('unallocated_stock_movements')
    .set({ qty_base: 0, reconciled_batch_id: 'VOIDED', reconciled_op_id: opId })
    .where('id', '=', line.originalMovementId)
    .where('reconciled_batch_id', 'is', null)
    .execute();
}

/** Derives `sales_documents.status` from totals so replays and syncs converge identically. */
async function refreshDocumentStatus(trx: DbOrTrx, documentId: string): Promise<void> {
  const doc = await trx
    .selectFrom('sales_documents')
    .select(['total_ugx', 'paid_ugx', 'credited_ugx'])
    .where('id', '=', documentId)
    .executeTakeFirst();
  if (!doc) return;
  const outstanding = doc.total_ugx - doc.paid_ugx - doc.credited_ugx;
  const status =
    outstanding <= 0 ? 'paid' : doc.paid_ugx + doc.credited_ugx > 0 ? 'partial' : 'issued';
  await trx.updateTable('sales_documents').set({ status }).where('id', '=', documentId).execute();
}

type SaleCompletedPayload = LedgerOpPayloadMap['sale.completed'];

/** Inserts the `sales` / `sale_lines` / `payments` rows and stock movements for one sale. */
async function applySaleCompleted(trx: DbOrTrx, op: Op, p: SaleCompletedPayload): Promise<void> {
  const saleRow = (number: string) => [
    p.saleId,
    number,
    op.branchId,
    op.deviceId,
    p.cashierId,
    p.customerId ?? null,
    p.patientId ?? null,
    p.channel,
    'completed',
    p.subtotalUgx,
    p.discountUgx,
    p.taxUgx,
    p.totalUgx,
    p.roundingUgx,
    p.createdAt,
    p.shiftId ?? null,
    p.efrisFdn ?? null,
  ];
  // Nothing comes back when the sale is already there, or when another sale has its number.
  const inserted = await runSql(
    trx,
    insertSql('sales', SALE_COLUMNS, 1, ON_ANY_DO_NOTHING_RETURNING_ID),
    saleRow(p.number),
  );
  if (inserted.length === 0) await saleNumberTaken(trx, op, p, saleRow);

  // One multi-row INSERT per table instead of one per line (R1-P5: each statement is an IPC hop on
  // the PWA and the desktop). Rows keep the order of the lines.
  for (const chunk of chunked(p.lines, rowsPerInsert(SALE_LINE_COLUMNS.length))) {
    await runSql(
      trx,
      insertSql('sale_lines', SALE_LINE_COLUMNS, chunk.length, ON_ID_DO_NOTHING),
      chunk.flatMap((line) => [
        line.lineId,
        p.saleId,
        line.productId,
        line.batchId,
        line.unitLevel,
        line.qty,
        line.qtyBase,
        line.unitPriceUgx,
        line.discountUgx,
        line.costBaseUgx,
        line.labelInstructions ?? null,
        line.movementId,
      ]),
    );
  }

  const movements: MovementInput[] = [];
  const unallocated: SaleCompletedPayload['lines'] = [];
  for (const line of p.lines) {
    if (line.batchId) {
      movements.push({
        id: line.movementId,
        opId: op.id,
        batchId: line.batchId,
        productId: line.productId,
        qtyBase: -line.qtyBase,
        type: 'sale',
        refType: 'sale',
        refId: p.saleId,
      });
    } else {
      unallocated.push(line);
    }
  }
  await recordMovements(trx, movements);

  // Unallocated negative-stock sales (Q06): tracked until reconciled on the next GRN.
  for (const chunk of chunked(unallocated, rowsPerInsert(UNALLOCATED_COLUMNS.length))) {
    await runSql(
      trx,
      insertSql('unallocated_stock_movements', UNALLOCATED_COLUMNS, chunk.length, ON_ID_DO_NOTHING),
      chunk.flatMap((line) => [
        line.movementId,
        op.id,
        line.productId,
        -line.qtyBase,
        null,
        null,
        p.createdAt,
      ]),
    );
  }

  for (const chunk of chunked(p.payments, rowsPerInsert(PAYMENT_COLUMNS.length))) {
    await runSql(
      trx,
      insertSql('payments', PAYMENT_COLUMNS, chunk.length, ON_ID_DO_NOTHING),
      chunk.flatMap((pay) => [pay.paymentId, p.saleId, pay.method, pay.amountUgx, pay.ref ?? null]),
    );
  }
}

const ON_ID_DO_NOTHING = 'ON CONFLICT ("id") DO NOTHING';
const ON_ANY_DO_NOTHING_RETURNING_ID = 'ON CONFLICT DO NOTHING RETURNING "id"';

/** The `sync_conflicts` kind for a sale whose number another sale already had. */
export const SALE_NUMBER_CONFLICT = 'sale_number';

/** Numbers this transaction found taken while writing a sale (see `takeSaleNumberClash`). */
const numberClashes = new WeakMap<object, string>();

/**
 * The number a sale written in this transaction asked for, when another sale already had it.
 * The command bus refuses such a sale on the device that writes it; from another device it is
 * kept under its own name (see `saleNumberTaken`). Reading it clears it.
 */
export function takeSaleNumberClash(trx: DbOrTrx): string | null {
  const number = numberClashes.get(trx) ?? null;
  numberClashes.delete(trx);
  return number;
}

/**
 * A receipt or invoice number names one sale. When a sale's number is already taken (two devices,
 * or a number given twice), the first sale in ledger order keeps it; the later one is kept, with
 * its stock and money, as "<number> (<sale id>)", and the pair is listed for the owner. The
 * footprint `salenumber:N` orders the two, so every device and a rebuild agree.
 */
async function saleNumberTaken(
  trx: DbOrTrx,
  op: Op,
  p: SaleCompletedPayload,
  saleRow: (number: string) => unknown[],
): Promise<void> {
  const taken = async (number: string) =>
    trx.selectFrom('sales').select('id').where('number', '=', number).executeTakeFirst();
  const same = await trx
    .selectFrom('sales')
    .select('id')
    .where('id', '=', p.saleId)
    .executeTakeFirst();
  if (same) return; // already written (the sale id is its key)
  const holder = await taken(p.number);
  let number = `${p.number} (${p.saleId})`;
  for (let n = 2; await taken(number); n += 1) number = `${p.number} (${p.saleId}) (${String(n)})`;
  await runSql(trx, insertSql('sales', SALE_COLUMNS, 1, ON_ID_DO_NOTHING), saleRow(number));
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: SALE_NUMBER_CONFLICT,
      code: p.number,
      winner_id: holder?.id ?? '',
      winner_product_id: null,
      loser_id: p.saleId,
      loser_product_id: null,
      device_id: op.deviceId,
      at_hlc: op.hlc,
    })
    .onConflict((oc) => oc.column('op_id').doNothing())
    .execute();
  numberClashes.set(trx, p.number);
}
const SALE_COLUMNS = [
  'id',
  'number',
  'branch_id',
  'device_id',
  'cashier_id',
  'customer_id',
  'patient_id',
  'channel',
  'status',
  'subtotal',
  'discount',
  'tax',
  'total',
  'rounding',
  'created_at',
  'shift_id',
  'efris_fdn',
] as const;
const SALE_LINE_COLUMNS = [
  'id',
  'sale_id',
  'product_id',
  'batch_id',
  'unit_level',
  'qty',
  'qty_base',
  'unit_price',
  'discount',
  'cost_base',
  'label_instructions',
  'movement_id',
] as const;
const UNALLOCATED_COLUMNS = [
  'id',
  'op_id',
  'product_id',
  'qty_base',
  'reconciled_batch_id',
  'reconciled_op_id',
  'created_at',
] as const;
const PAYMENT_COLUMNS = ['id', 'sale_id', 'method', 'amount', 'ref'] as const;

/** Two shelves were given one code (ADR-025): kept for the owner to rename one. */
async function recordShelfClash(
  trx: DbOrTrx,
  op: Op,
  code: string,
  winnerId: string,
  loserId: string,
): Promise<void> {
  await trx
    .insertInto('sync_conflicts')
    .values({
      op_id: op.id,
      kind: 'shelf_code',
      code,
      winner_id: winnerId,
      winner_product_id: null,
      loser_id: loserId,
      loser_product_id: null,
      device_id: op.deviceId,
      at_hlc: op.hlc,
    })
    .onConflict((oc) => oc.column('op_id').doNothing())
    .execute();
}

/**
 * Applies a single validated Op to SQLite projection tables inside an existing transaction.
 * Designed to be idempotent and order-independent (per-field LWW for attributes + commutative
 * movement sums for stock) so ops from multiple devices converge identically.
 */
export async function applyOpToProjections(trx: DbOrTrx, op: Op): Promise<void> {
  // Who may change users, roles, owner settings and patient records is checked again here, in
  // ledger order, so an op from another device counts only when its writer held the right
  // (ADR-033). Ops written on this device passed the same check before they were written.
  if (!(await opPermittedHere(trx, op))) {
    await recordNotPermittedOp(trx, op);
    return;
  }
  // Once a person has a signing key, these changes count only with their signature (ADR-035).
  const signature = await opSignatureState(trx, op);
  if (signature !== 'ok') {
    await recordSignatureState(trx, op, signature);
    if (signature === 'not_signed') return;
  }
  switch (op.type) {
    case 'generic.upserted': {
      const p = validateOpPayload('generic.upserted', op.payload);
      const existing = await trx
        .selectFrom('generics')
        .select('id')
        .where('id', '=', p.genericId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('generics')
          .values({
            id: p.genericId,
            inn_name: p.fields.innName ?? p.genericId,
            synonyms: JSON.stringify(p.fields.synonyms ?? []),
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      const updates: Record<string, unknown> = {};
      if (p.fields.innName !== undefined) {
        if (await shouldApplyField(trx, 'generic', p.genericId, 'innName', op.hlc, op.id)) {
          updates.inn_name = p.fields.innName;
        }
      }
      if (p.fields.synonyms !== undefined) {
        if (await shouldApplyField(trx, 'generic', p.genericId, 'synonyms', op.hlc, op.id)) {
          updates.synonyms = JSON.stringify(p.fields.synonyms);
        }
      }
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('generics').set(updates).where('id', '=', p.genericId).execute();
      }
      return;
    }

    case 'product.upserted': {
      const payload = validateOpPayload('product.upserted', op.payload);
      const existing = await trx
        .selectFrom('products')
        .select('id')
        .where('id', '=', payload.productId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('products')
          .values({
            id: payload.productId,
            generic_id: payload.fields.genericId ?? null,
            brand_name: payload.fields.brandName ?? payload.productId,
            strength_value: payload.fields.strengthValue ?? null,
            strength_unit: payload.fields.strengthUnit ?? null,
            dosage_form: payload.fields.dosageForm ?? null,
            route: payload.fields.route ?? null,
            manufacturer: payload.fields.manufacturer ?? null,
            nda_reg_no: payload.fields.ndaRegNo ?? null,
            reg_class: payload.fields.regClass ?? 'OTC',
            kind: payload.fields.kind ?? 'medicine',
            is_controlled: payload.fields.isControlled ? 1 : 0,
            cold_chain: payload.fields.coldChain ? 1 : 0,
            storage_note: payload.fields.storageNote ?? null,
            therapeutic_class: payload.fields.therapeuticClass ?? null,
            lasa_flag: payload.fields.lasaFlag ? 1 : 0,
            active: payload.fields.active === false ? 0 : 1,
            lifecycle: payload.fields.active === false ? 'discontinued' : 'active',
            vat_code: payload.fields.vatCode ?? null,
            efris_commodity_code: payload.fields.efrisCommodityCode ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      const fieldMap: Array<
        [
          keyof LedgerOpPayloadMap['product.upserted']['fields'],
          keyof LedgerDatabase['products'],
          unknown,
        ]
      > = [
        ['genericId', 'generic_id', payload.fields.genericId],
        ['brandName', 'brand_name', payload.fields.brandName],
        ['strengthValue', 'strength_value', payload.fields.strengthValue],
        ['strengthUnit', 'strength_unit', payload.fields.strengthUnit],
        ['dosageForm', 'dosage_form', payload.fields.dosageForm],
        ['route', 'route', payload.fields.route],
        ['manufacturer', 'manufacturer', payload.fields.manufacturer],
        ['ndaRegNo', 'nda_reg_no', payload.fields.ndaRegNo],
        ['regClass', 'reg_class', payload.fields.regClass],
        ['kind', 'kind', payload.fields.kind],
        [
          'isControlled',
          'is_controlled',
          payload.fields.isControlled === undefined
            ? undefined
            : payload.fields.isControlled
              ? 1
              : 0,
        ],
        [
          'coldChain',
          'cold_chain',
          payload.fields.coldChain === undefined ? undefined : payload.fields.coldChain ? 1 : 0,
        ],
        ['storageNote', 'storage_note', payload.fields.storageNote],
        ['therapeuticClass', 'therapeutic_class', payload.fields.therapeuticClass],
        [
          'lasaFlag',
          'lasa_flag',
          payload.fields.lasaFlag === undefined ? undefined : payload.fields.lasaFlag ? 1 : 0,
        ],
        ['vatCode', 'vat_code', payload.fields.vatCode],
        ['efrisCommodityCode', 'efris_commodity_code', payload.fields.efrisCommodityCode],
      ];

      const updates = await lwwUpdates(trx, 'product', payload.productId, fieldMap, op.hlc, op.id);

      // Switching a product off or on by hand IS discontinuing or reactivating it, so it shares the
      // one `lifecycle` register with those ops (devices converge), and a removed product stays removed.
      if (payload.fields.active !== undefined) {
        const cur = await trx
          .selectFrom('products')
          .select('lifecycle')
          .where('id', '=', payload.productId)
          .executeTakeFirst();
        if (
          cur?.lifecycle !== 'removed' &&
          (await shouldApplyField(trx, 'product', payload.productId, 'lifecycle', op.hlc, op.id))
        ) {
          updates.active = payload.fields.active ? 1 : 0;
          updates.lifecycle = payload.fields.active ? 'active' : 'discontinued';
        }
      }

      if (Object.keys(updates).length > 0) {
        await trx
          .updateTable('products')
          .set(updates)
          .where('id', '=', payload.productId)
          .execute();
      }
      return;
    }

    case 'product.removed':
    case 'product.discontinued':
    case 'product.reactivated': {
      // One last-writer-wins field per product, so ops from several devices converge identically.
      const p = validateOpPayload(op.type, op.payload);
      if (!(await shouldApplyField(trx, 'product', p.productId, 'lifecycle', op.hlc, op.id)))
        return;
      const lifecycle =
        op.type === 'product.removed'
          ? 'removed'
          : op.type === 'product.discontinued'
            ? 'discontinued'
            : 'active';
      await trx
        .updateTable('products')
        .set({ lifecycle, active: lifecycle === 'active' ? 1 : 0 })
        .where('id', '=', p.productId)
        .execute();
      if (lifecycle === 'removed') {
        // A removed product gives its barcodes and supplier aliases back, so the real pack barcode
        // can be put on the product added again (barcodes are unique across the catalogue).
        await trx.deleteFrom('product_barcodes').where('product_id', '=', p.productId).execute();
        await trx.deleteFrom('supplier_aliases').where('product_id', '=', p.productId).execute();
        await trx
          .updateTable('product_units')
          .set({ barcode: null })
          .where('product_id', '=', p.productId)
          .execute();
      }
      return;
    }

    case 'product_unit.upserted': {
      const p = validateOpPayload('product_unit.upserted', op.payload);
      const unitEntityId = `${p.productId}:${p.level}`;
      const win = await shouldApplyField(trx, 'product_unit', unitEntityId, 'unit', op.hlc, op.id);
      if (!win) return;

      await trx
        .insertInto('product_units')
        .values({
          product_id: p.productId,
          level: p.level,
          name: p.name,
          base_qty: p.baseQty,
          sell_price: p.sellPriceUgx,
          barcode: p.barcode ?? null,
          splittable: p.splittable ? 1 : 0,
        })
        .onConflict((oc) =>
          oc.columns(['product_id', 'level']).doUpdateSet({
            name: p.name,
            base_qty: p.baseQty,
            sell_price: p.sellPriceUgx,
            barcode: p.barcode ?? null,
            splittable: p.splittable ? 1 : 0,
          }),
        )
        .execute();
      return;
    }

    case 'product_barcode.upserted': {
      const p = validateOpPayload('product_barcode.upserted', op.payload);
      const win = await shouldApplyField(
        trx,
        'product_barcode',
        p.barcodeId,
        'barcode',
        op.hlc,
        op.id,
      );
      if (!win) return;

      // Codes are unique across the catalogue. Two devices can give one code to two products while
      // offline; the first claim in ledger order keeps it everywhere (ADR-025), the later one is
      // not applied (it is still in the ledger and shows in the audit).
      const holder = await trx
        .selectFrom('product_barcodes')
        .select(['id', 'product_id'])
        .where('code', '=', p.code)
        .where('id', '!=', p.barcodeId)
        .executeTakeFirst();
      if (holder) {
        await trx.deleteFrom('product_barcodes').where('id', '=', p.barcodeId).execute();
        // Recorded for the owner: scanning this code now finds the OTHER product.
        await trx
          .insertInto('sync_conflicts')
          .values({
            op_id: op.id,
            kind: 'barcode_code',
            code: p.code,
            winner_id: holder.id,
            winner_product_id: holder.product_id,
            loser_id: p.barcodeId,
            loser_product_id: p.productId,
            device_id: op.deviceId,
            at_hlc: op.hlc,
          })
          .onConflict((oc) => oc.column('op_id').doNothing())
          .execute();
        return;
      }

      await trx
        .insertInto('product_barcodes')
        .values({
          id: p.barcodeId,
          product_id: p.productId,
          code: p.code,
          symbology: p.symbology,
          unit_level: p.unitLevel,
        })
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({
            product_id: p.productId,
            code: p.code,
            symbology: p.symbology,
            unit_level: p.unitLevel,
          }),
        )
        .execute();
      return;
    }

    case 'supplier.upserted': {
      const p = validateOpPayload('supplier.upserted', op.payload);
      const existing = await trx
        .selectFrom('suppliers')
        .select('id')
        .where('id', '=', p.supplierId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('suppliers')
          .values({
            id: p.supplierId,
            name: p.fields.name ?? p.supplierId,
            tin: p.fields.tin ?? null,
            phone: p.fields.phone ?? null,
            email: p.fields.email ?? null,
            address: p.fields.address ?? null,
            return_policy_months: p.fields.returnPolicyMonths ?? null,
            active: p.fields.active === false ? 0 : 1,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      const fieldMap: Array<
        [
          keyof LedgerOpPayloadMap['supplier.upserted']['fields'],
          keyof LedgerDatabase['suppliers'],
          unknown,
        ]
      > = [
        ['name', 'name', p.fields.name],
        ['tin', 'tin', p.fields.tin],
        ['phone', 'phone', p.fields.phone],
        ['email', 'email', p.fields.email],
        ['address', 'address', p.fields.address],
        ['returnPolicyMonths', 'return_policy_months', p.fields.returnPolicyMonths],
        ['active', 'active', p.fields.active === undefined ? undefined : p.fields.active ? 1 : 0],
      ];

      const updates = await lwwUpdates(trx, 'supplier', p.supplierId, fieldMap, op.hlc, op.id);
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('suppliers').set(updates).where('id', '=', p.supplierId).execute();
      }
      return;
    }

    case 'location.upserted': {
      const p = validateOpPayload('location.upserted', op.payload);
      const existing = await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', p.locationId)
        .executeTakeFirst();

      if (!existing) {
        const branchId = p.fields.branchId ?? op.branchId;
        const wanted = p.fields.code ?? p.locationId;
        const codeTaken = await trx
          .selectFrom('locations')
          .select('id')
          .where('branch_id', '=', branchId)
          .where('code', '=', wanted)
          .executeTakeFirst();
        if (codeTaken) await recordShelfClash(trx, op, wanted, codeTaken.id, p.locationId);
        await trx
          .insertInto('locations')
          .values({
            id: p.locationId,
            branch_id: branchId,
            // Taken by another shelf (named alike on two devices): keep the id until renamed.
            code: codeTaken ? p.locationId : wanted,
            name: p.fields.name ?? p.locationId,
            kind: p.fields.kind ?? 'shelf',
            active: p.fields.active === false ? 0 : 1,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      const fieldMap: Array<
        [
          keyof LedgerOpPayloadMap['location.upserted']['fields'],
          keyof LedgerDatabase['locations'],
          unknown,
        ]
      > = [
        ['branchId', 'branch_id', p.fields.branchId],
        ['code', 'code', p.fields.code],
        ['name', 'name', p.fields.name],
        ['kind', 'kind', p.fields.kind],
        ['active', 'active', p.fields.active === undefined ? undefined : p.fields.active ? 1 : 0],
      ];

      const updates = await lwwUpdates(trx, 'location', p.locationId, fieldMap, op.hlc, op.id);
      // A code is unique per branch: if another location already holds it (two devices named two
      // shelves alike while offline), the first in ledger order keeps it (ADR-025).
      if (updates.code !== undefined) {
        const cur = await trx
          .selectFrom('locations')
          .select('branch_id')
          .where('id', '=', p.locationId)
          .executeTakeFirst();
        const taken = await trx
          .selectFrom('locations')
          .select('id')
          .where(
            'branch_id',
            '=',
            (updates.branch_id as string | undefined) ?? cur?.branch_id ?? '',
          )
          .where('code', '=', updates.code as string)
          .where('id', '!=', p.locationId)
          .executeTakeFirst();
        if (taken) {
          await recordShelfClash(trx, op, String(updates.code), taken.id, p.locationId);
          delete updates.code;
        }
      }
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('locations').set(updates).where('id', '=', p.locationId).execute();
      }
      return;
    }

    case 'batch.received': {
      const p = validateOpPayload('batch.received', op.payload);
      const existing = await trx
        .selectFrom('batches')
        .select('id')
        .where('id', '=', p.batchId)
        .executeTakeFirst();

      if (!existing) {
        await trx
          .insertInto('batches')
          .values({
            id: p.batchId,
            product_id: p.productId,
            batch_no: p.batchNo,
            expiry_date: p.expiryDate,
            gtin: p.gtin ?? null,
            supplier_id: p.supplierId ?? null,
            cost_per_base_unit: p.costPerBaseUnit,
            received_at: p.receivedAt,
            status: 'available',
            location_id: p.locationId ?? null,
            batch_auto: p.batchAuto ? 1 : 0,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
        await shouldApplyField(trx, 'batch', p.batchId, 'status', op.hlc, op.id);
      }

      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: p.batchId,
        productId: p.productId,
        qtyBase: p.qtyBase,
        type: 'receive',
        refType: p.refType ?? 'grn',
        refId: p.refId ?? null,
      });

      // Q06 FEFO reconciliation: cap allocation by received batch quantity so a batch never goes
      // negative; any uncovered remainder stays unresolved for the next batch/GRN.
      await reconcileUnallocatedStockForBatch(
        trx,
        op.id,
        p.batchId,
        p.productId,
        p.qtyBase,
        'Reconciled unallocated negative-stock sale on GRN receipt',
      );
      return;
    }

    case 'batch.status_changed': {
      const p = validateOpPayload('batch.status_changed', op.payload);
      const win = await shouldApplyField(trx, 'batch', p.batchId, 'status', op.hlc, op.id);
      if (win) {
        await trx
          .updateTable('batches')
          .set({ status: p.status })
          .where('id', '=', p.batchId)
          .execute();
      }
      return;
    }

    case 'stock.moved': {
      const p = validateOpPayload('stock.moved', op.payload);
      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: p.batchId,
        productId: p.productId,
        qtyBase: p.qtyBase,
        type: p.movementType,
        refType: p.refType ?? null,
        refId: p.refId ?? null,
        reason: p.reason ?? null,
      });
      return;
    }

    case 'opening_stock.counted': {
      const p = validateOpPayload('opening_stock.counted', op.payload);
      await trx
        .insertInto('opening_count_sections')
        .values({
          id: p.sectionId,
          label: p.sectionLabel?.trim() || null,
          started_at: p.countedAt,
          started_by: op.actorUserId,
          finished_at: null,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await trx
        .insertInto('batches')
        .values({
          id: p.batchId,
          product_id: p.productId,
          batch_no: p.batchNo,
          expiry_date: p.expiryDate,
          gtin: p.gtin ?? null,
          supplier_id: null,
          cost_per_base_unit: p.costPerBaseUnit,
          received_at: p.countedAt,
          status: 'available',
          location_id: p.locationId ?? null,
          batch_auto: p.batchAuto ? 1 : 0,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await shouldApplyField(trx, 'batch', p.batchId, 'status', op.hlc, op.id);
      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: p.batchId,
        productId: p.productId,
        qtyBase: p.qtyBase,
        type: 'receive',
        refType: 'opening_count',
        refId: p.sectionId,
        reason: 'Opening stock count',
      });
      const settled = await settleUnallocatedForOpeningCount(
        trx,
        op.id,
        p.batchId,
        p.productId,
        p.countedAt,
        p.qtyBase,
      );
      await trx
        .insertInto('opening_count_entries')
        .values({
          id: p.entryId,
          section_id: p.sectionId,
          product_id: p.productId,
          batch_id: p.batchId,
          movement_id: p.movementId,
          qty_base: p.qtyBase,
          unit_level: p.unitLevel,
          unit_qty: p.unitQty,
          batch_no: p.batchNo,
          batch_auto: p.batchAuto ? 1 : 0,
          expiry_date: p.expiryDate,
          cost_per_base_unit: p.costPerBaseUnit,
          counted_at: p.countedAt,
          counted_by: op.actorUserId,
          status: 'active',
          voided_at: null,
          absorbed_base: settled.absorbedBase,
          reconciled_base: settled.reconciledBase,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return;
    }

    case 'opening_stock.voided': {
      const p = validateOpPayload('opening_stock.voided', op.payload);
      const entry = await trx
        .selectFrom('opening_count_entries')
        .selectAll()
        .where('id', '=', p.entryId)
        .executeTakeFirst();
      if (!entry || entry.status === 'voided') return;
      await recordMovement(trx, {
        id: p.movementId,
        opId: op.id,
        batchId: entry.batch_id,
        productId: entry.product_id,
        qtyBase: -entry.qty_base,
        type: 'adjust',
        refType: 'opening_count_void',
        refId: entry.id,
        reason: p.reason?.trim() || 'Opening stock line taken back',
      });
      await trx
        .updateTable('opening_count_entries')
        .set({ status: 'voided', voided_at: p.voidedAt })
        .where('id', '=', entry.id)
        .execute();
      return;
    }

    case 'opening_section.finished': {
      const p = validateOpPayload('opening_section.finished', op.payload);
      await trx
        .updateTable('opening_count_sections')
        .set({ finished_at: p.finishedAt })
        .where('id', '=', p.sectionId)
        .where('finished_at', 'is', null)
        .execute();
      return;
    }

    case 'sale.completed': {
      const p = validateOpPayload('sale.completed', op.payload);
      await applySaleCompleted(trx, op, p);
      // Present only when the owner turned compliance.logOverrides on (the command layer strips it).
      for (const [i, o] of (p.complianceOverrides ?? []).entries()) {
        await trx
          .insertInto('compliance_overrides')
          .values({
            id: `${p.saleId}:ovr:${String(i)}`,
            document_id: p.saleId,
            rule_id: o.ruleId,
            reason: o.reason ?? null,
            at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      return;
    }

    case 'sale.refunded': {
      const p = validateOpPayload('sale.refunded', op.payload);
      const existingSale = await trx
        .selectFrom('sales')
        .select(['id', 'status'])
        .where('id', '=', p.originalSaleId)
        .executeTakeFirst();
      // Reversed once: a later void or refund of the same sale (another till, offline) is a clash.
      if (existingSale && existingSale.status !== 'completed') {
        await recordSecondSaleReversal(trx, op, p.originalSaleId, p.refundId);
        return;
      }

      await trx
        .updateTable('sales')
        .set({ status: 'refunded' })
        .where('id', '=', p.originalSaleId)
        .execute();

      for (const line of p.lines) {
        await recordMovement(trx, {
          id: line.movementId,
          opId: op.id,
          batchId: line.batchId,
          productId: line.productId,
          qtyBase: line.qtyBase,
          type: 'refund',
          refType: 'sale_refund',
          refId: p.refundId,
          reason: p.reason,
        });
      }
      await recordSaleReversalCash(
        trx,
        'sale_refund',
        p.refundId,
        p.originalSaleId,
        p.shiftId,
        p.createdAt,
      );
      return;
    }

    case 'sale.voided': {
      const p = validateOpPayload('sale.voided', op.payload);
      const existingSale = await trx
        .selectFrom('sales')
        .select(['id', 'status'])
        .where('id', '=', p.originalSaleId)
        .executeTakeFirst();
      // Same rule as a refund (R1-M1): only a completed sale is voided. A void that sorts after a
      // refund of the same sale (two tills, offline) used to apply too: stock came back twice and
      // both drawers paid out.
      if (existingSale && existingSale.status !== 'completed') {
        await recordSecondSaleReversal(trx, op, p.originalSaleId, p.voidId);
        return;
      }

      await trx
        .updateTable('sales')
        .set({ status: 'voided' })
        .where('id', '=', p.originalSaleId)
        .execute();

      for (const line of p.lines) {
        if (line.batchId !== null) {
          await recordMovement(trx, {
            id: line.movementId,
            opId: op.id,
            batchId: line.batchId,
            productId: line.productId,
            qtyBase: line.qtyBase,
            type: 'refund',
            refType: 'sale_void',
            refId: p.voidId,
            reason: p.reason,
          });
        } else if (line.originalMovementId) {
          await voidUnallocatedSaleLine(trx, op.id, p.voidId, p.reason, p.originalSaleId, {
            movementId: line.movementId,
            originalMovementId: line.originalMovementId,
          });
        }
      }
      await recordSaleReversalCash(
        trx,
        'sale_void',
        p.voidId,
        p.originalSaleId,
        p.shiftId,
        p.voidedAt,
      );
      return;
    }

    case 'shift.opened': {
      const p = validateOpPayload('shift.opened', op.payload);
      await trx
        .insertInto('shifts')
        .values({
          id: p.shiftId,
          branch_id: op.branchId,
          device_id: op.deviceId,
          user_id: p.userId,
          opened_at: p.openedAt,
          closed_at: null,
          opening_float: p.openingFloatUgx,
          counted_cash: null,
          expected_cash: null,
          status: 'open',
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return;
    }

    case 'shift.closed': {
      const p = validateOpPayload('shift.closed', op.payload);
      if (await shouldApplyField(trx, 'shift', p.shiftId, 'status', op.hlc, op.id)) {
        await trx
          .updateTable('shifts')
          .set({
            closed_at: p.closedAt,
            counted_cash: p.countedCashUgx,
            expected_cash: p.expectedCashUgx,
            status: 'closed',
          })
          .where('id', '=', p.shiftId)
          .execute();
      }
      return;
    }

    case 'grn.posted': {
      const p = validateOpPayload('grn.posted', op.payload);
      await trx
        .insertInto('grns')
        .values({
          id: p.grnId,
          grn_no: p.grnNo,
          supplier_id: p.supplierId,
          invoice_no: p.invoiceNo,
          invoice_date: p.invoiceDate,
          status: 'posted',
          subtotal_ugx: p.subtotalUgx,
          discount_ugx: p.discountUgx,
          tax_ugx: p.taxUgx,
          total_ugx: p.totalUgx,
          verified_by: p.verifiedBy,
          posted_at: p.postedAt,
          created_at: p.postedAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();

      // Process lines in FEFO order (earliest expiry first) so any unresolved negative-stock
      // movements for the same product reconcile to the earliest-expiring received batch.
      const sortedLines = [...p.lines].sort(
        (a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.lineId.localeCompare(b.lineId),
      );

      for (const line of sortedLines) {
        await trx
          .insertInto('grn_lines')
          .values({
            id: line.lineId,
            grn_id: p.grnId,
            product_id: line.productId,
            batch_id: line.batchId,
            description: line.description,
            pack_text: line.packText ?? null,
            invoiced_qty: line.invoicedQty,
            received_qty: line.receivedQty,
            free_qty: line.freeQty,
            unit_level: line.unitLevel,
            unit_base_qty: line.unitBaseQty,
            qty_base_received: line.qtyBaseReceived,
            unit_cost_ugx: line.unitCostUgx,
            line_total_ugx: line.lineTotalUgx,
            batch_no: line.batchNo,
            expiry_date: line.expiryDate,
            discrepancy_reason: line.discrepancyReason ?? null,
            verified: line.verified ? 1 : 0,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();

        if (line.qtyBaseReceived > 0) {
          const existingBatch = await trx
            .selectFrom('batches')
            .select('id')
            .where('id', '=', line.batchId)
            .executeTakeFirst();

          const alreadyApplied = await trx
            .selectFrom('stock_movements')
            .select('id')
            .where('id', '=', line.movementId)
            .executeTakeFirst();
          if (existingBatch && !alreadyApplied) {
            // More of a batch the product already has (ADR-022): the batch keeps its number and
            // expiry, and its cost becomes the weighted average of what was in it and this receipt.
            // Computed here, from the ledger, so a rebuild gives the same number.
            const prior = await trx
              .selectFrom('batches')
              .select('cost_per_base_unit')
              .where('id', '=', line.batchId)
              .executeTakeFirst();
            const basis = await trx
              .selectFrom('stock_movements')
              .select(sql<number>`COALESCE(SUM(qty_base), 0)`.as('q'))
              .where('batch_id', '=', line.batchId)
              .where('qty_base', '>', 0)
              .executeTakeFirst();
            const mergedCost = mergedCostPerBaseUnit(
              Number(prior?.cost_per_base_unit ?? 0),
              Number(basis?.q ?? 0),
              line.costPerBaseUnitUgx,
              line.qtyBaseReceived,
            );
            await trx
              .updateTable('batches')
              .set({ cost_per_base_unit: mergedCost })
              .where('id', '=', line.batchId)
              .execute();
          }
          if (!existingBatch) {
            await trx
              .insertInto('batches')
              .values({
                id: line.batchId,
                product_id: line.productId,
                batch_no: line.batchNo,
                expiry_date: line.expiryDate,
                gtin: line.gtin ?? null,
                supplier_id: p.supplierId,
                cost_per_base_unit: line.costPerBaseUnitUgx,
                received_at: p.postedAt,
                status: 'available',
                location_id: line.locationId ?? null,
                batch_auto: line.batchAuto ? 1 : 0,
              })
              .onConflict((oc) => oc.column('id').doNothing())
              .execute();
            await shouldApplyField(trx, 'batch', line.batchId, 'status', op.hlc, op.id);
          }

          await recordMovement(trx, {
            id: line.movementId,
            opId: op.id,
            batchId: line.batchId,
            productId: line.productId,
            qtyBase: line.qtyBaseReceived,
            type: 'receive',
            refType: 'grn',
            refId: p.grnId,
          });

          // Q06 FEFO reconciliation: cap allocation by received batch qty so Batch A exhausts to 0
          // and any remaining negative balance spills to Batch B or stays open for the next GRN.
          await reconcileUnallocatedStockForBatch(
            trx,
            op.id,
            line.batchId,
            line.productId,
            line.qtyBaseReceived,
            `Reconciled unallocated negative-stock sale on GRN ${p.grnNo}`,
          );
        }

        // Apply owner-accepted markup selling price suggestion if provided
        if (line.newSellPriceUgx !== undefined && line.newSellPriceUgx !== null) {
          const unitEntityId = `${line.productId}:${line.unitLevel}`;
          if (
            await shouldApplyField(trx, 'product_unit', unitEntityId, 'sellPrice', op.hlc, op.id)
          ) {
            await trx
              .updateTable('product_units')
              .set({ sell_price: line.newSellPriceUgx })
              .where('product_id', '=', line.productId)
              .where('level', '=', line.unitLevel)
              .execute();
          }
        }
      }

      await trx
        .insertInto('supplier_payables')
        .values({
          id: p.payableId,
          supplier_id: p.supplierId,
          grn_id: p.grnId,
          invoice_no: p.invoiceNo,
          amount_ugx: p.totalUgx,
          paid_ugx: 0,
          due_date: p.dueDate ?? null,
          status: p.totalUgx === 0 ? 'paid' : 'open',
          created_at: p.postedAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return;
    }

    case 'supplier.alias_learned': {
      const p = validateOpPayload('supplier.alias_learned', op.payload);
      const existing = await trx
        .selectFrom('supplier_aliases')
        .select('id')
        .where('id', '=', p.aliasId)
        .executeTakeFirst();
      if (!existing) {
        await trx
          .insertInto('supplier_aliases')
          .values({
            id: p.aliasId,
            supplier_id: p.supplierId,
            supplier_code: p.supplierCode ?? null,
            normalized_description: p.normalizedDescription,
            product_id: p.productId,
            unit_level: p.unitLevel,
            created_at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      if (await shouldApplyField(trx, 'supplier_alias', p.aliasId, 'mapping', op.hlc, op.id)) {
        await trx
          .updateTable('supplier_aliases')
          .set({
            supplier_code: p.supplierCode ?? null,
            normalized_description: p.normalizedDescription,
            product_id: p.productId,
            unit_level: p.unitLevel,
          })
          .where('id', '=', p.aliasId)
          .execute();
      }
      return;
    }

    case 'supplier.template_saved': {
      const p = validateOpPayload('supplier.template_saved', op.payload);
      const existing = await trx
        .selectFrom('supplier_import_templates')
        .select('id')
        .where('id', '=', p.templateId)
        .executeTakeFirst();
      if (!existing) {
        await trx
          .insertInto('supplier_import_templates')
          .values({
            id: p.templateId,
            supplier_id: p.supplierId,
            name: p.name,
            source_kind: p.sourceKind,
            column_map_json: p.columnMapJson,
            updated_at: p.updatedAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      if (await shouldApplyField(trx, 'supplier_template', p.templateId, 'map', op.hlc, op.id)) {
        await trx
          .updateTable('supplier_import_templates')
          .set({
            name: p.name,
            source_kind: p.sourceKind,
            column_map_json: p.columnMapJson,
            updated_at: p.updatedAt,
          })
          .where('id', '=', p.templateId)
          .execute();
      }
      return;
    }

    case 'setting.changed': {
      const p = validateOpPayload('setting.changed', op.payload);
      if (await shouldApplyField(trx, 'setting', p.key, 'value', op.hlc, op.id)) {
        await trx
          .insertInto('settings')
          .values({ key: p.key, value_json: JSON.stringify(p.value) })
          .onConflict((oc) => oc.column('key').doUpdateSet({ value_json: JSON.stringify(p.value) }))
          .execute();
      }
      return;
    }

    case 'customer.upserted': {
      const p = validateOpPayload('customer.upserted', op.payload);
      const existing = await trx
        .selectFrom('customers')
        .select('id')
        .where('id', '=', p.customerId)
        .executeTakeFirst();
      if (!existing) {
        await trx
          .insertInto('customers')
          .values({
            id: p.customerId,
            name: p.fields.name ?? p.customerId,
            type: p.fields.type ?? 'other',
            contact_name: p.fields.contactName ?? null,
            phone: p.fields.phone ?? null,
            email: p.fields.email ?? null,
            address: p.fields.address ?? null,
            route: p.fields.route ?? null,
            tin: p.fields.tin ?? null,
            licence_no: p.fields.licenceNo ?? null,
            licence_expiry: p.fields.licenceExpiry ?? null,
            price_list_id: p.fields.priceListId ?? null,
            credit_limit: p.fields.creditLimitUgx ?? null,
            terms_days: p.fields.termsDays ?? 0,
            min_shelf_life_months: p.fields.minShelfLifeMonths ?? null,
            rep_user_id: p.fields.repUserId ?? null,
            active: p.fields.active === false ? 0 : 1,
            created_at: p.createdAt ?? new Date(parseHlc(op.hlc).wallMs).toISOString(),
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      } else {
        // The earliest creation time wins, so ops arriving in any order give the same row (ADR-025).
        const createdAt = p.createdAt ?? new Date(parseHlc(op.hlc).wallMs).toISOString();
        await trx
          .updateTable('customers')
          .set({ created_at: createdAt })
          .where('id', '=', p.customerId)
          .where('created_at', '>', createdAt)
          .execute();
      }

      const f = p.fields;
      const fieldMap: Array<[string, keyof LedgerDatabase['customers'], unknown]> = [
        ['name', 'name', f.name],
        ['type', 'type', f.type],
        ['contactName', 'contact_name', f.contactName],
        ['phone', 'phone', f.phone],
        ['email', 'email', f.email],
        ['address', 'address', f.address],
        ['route', 'route', f.route],
        ['tin', 'tin', f.tin],
        ['licenceNo', 'licence_no', f.licenceNo],
        ['licenceExpiry', 'licence_expiry', f.licenceExpiry],
        ['priceListId', 'price_list_id', f.priceListId],
        ['creditLimitUgx', 'credit_limit', f.creditLimitUgx],
        ['termsDays', 'terms_days', f.termsDays],
        ['minShelfLifeMonths', 'min_shelf_life_months', f.minShelfLifeMonths],
        ['repUserId', 'rep_user_id', f.repUserId],
        ['active', 'active', f.active === undefined ? undefined : f.active ? 1 : 0],
      ];
      const updates = await lwwUpdates(trx, 'customer', p.customerId, fieldMap, op.hlc, op.id);
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('customers').set(updates).where('id', '=', p.customerId).execute();
      }
      return;
    }

    case 'price_list.upserted': {
      const p = validateOpPayload('price_list.upserted', op.payload);
      const existing = await trx
        .selectFrom('price_lists')
        .select('id')
        .where('id', '=', p.priceListId)
        .executeTakeFirst();
      if (!existing) {
        await trx
          .insertInto('price_lists')
          .values({
            id: p.priceListId,
            name: p.fields.name ?? p.priceListId,
            kind: p.fields.kind ?? 'wholesale',
            active: p.fields.active === false ? 0 : 1,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      const fieldMap: Array<[string, keyof LedgerDatabase['price_lists'], unknown]> = [
        ['name', 'name', p.fields.name],
        ['kind', 'kind', p.fields.kind],
        ['active', 'active', p.fields.active === undefined ? undefined : p.fields.active ? 1 : 0],
      ];
      const updates = await lwwUpdates(trx, 'price_list', p.priceListId, fieldMap, op.hlc, op.id);
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('price_lists').set(updates).where('id', '=', p.priceListId).execute();
      }
      return;
    }

    case 'price_list_item.set': {
      const p = validateOpPayload('price_list_item.set', op.payload);
      const entityId = `${p.priceListId}:${p.productId}:${p.unitLevel}:${String(p.minQty)}`;
      if (!(await shouldApplyField(trx, 'price_list_item', entityId, 'price', op.hlc, op.id))) {
        return;
      }
      if (p.priceUgx === null) {
        await trx
          .deleteFrom('price_list_items')
          .where('price_list_id', '=', p.priceListId)
          .where('product_id', '=', p.productId)
          .where('unit_level', '=', p.unitLevel)
          .where('min_qty', '=', p.minQty)
          .execute();
      } else {
        const price = p.priceUgx;
        await trx
          .insertInto('price_list_items')
          .values({
            price_list_id: p.priceListId,
            product_id: p.productId,
            unit_level: p.unitLevel,
            min_qty: p.minQty,
            price,
          })
          .onConflict((oc) =>
            oc
              .columns(['price_list_id', 'product_id', 'unit_level', 'min_qty'])
              .doUpdateSet({ price }),
          )
          .execute();
      }
      return;
    }

    case 'wholesale.invoice_issued': {
      const p = validateOpPayload('wholesale.invoice_issued', op.payload);
      const subtotal = p.lines.reduce((acc, l) => acc + l.qty * l.unitPriceUgx, 0);
      // The sale rows (channel = 'wholesale') feed stock, Z-reports and gross-profit reports.
      await applySaleCompleted(trx, op, {
        saleId: p.saleId,
        number: p.number,
        channel: 'wholesale',
        cashierId: p.cashierId,
        customerId: p.customerId,
        shiftId: p.shiftId ?? null,
        subtotalUgx: subtotal,
        discountUgx: p.discountUgx,
        taxUgx: p.taxUgx,
        totalUgx: p.totalUgx,
        roundingUgx: 0,
        createdAt: p.createdAt,
        lines: p.lines.map((l) => ({
          lineId: l.lineId,
          productId: l.productId,
          batchId: l.batchId,
          movementId: l.movementId,
          unitLevel: l.unitLevel,
          qty: l.qty,
          qtyBase: l.qtyBase,
          unitPriceUgx: l.unitPriceUgx,
          discountUgx: l.discountUgx,
          costBaseUgx: l.costBaseUgx,
        })),
        payments: [
          ...p.payments,
          ...(p.creditUgx > 0
            ? [
                {
                  paymentId: `${p.documentId}:credit`,
                  method: 'credit' as const,
                  amountUgx: p.creditUgx,
                  ref: null,
                },
              ]
            : []),
        ],
      });

      const paidAtDesk = p.payments.reduce((acc, x) => acc + x.amountUgx, 0);
      await trx
        .insertInto('sales_documents')
        .values({
          id: p.documentId,
          kind: 'invoice',
          number: p.number,
          delivery_note_no: p.deliveryNoteNo,
          device_id: op.deviceId,
          customer_id: p.customerId,
          customer_name: p.customerName,
          sale_id: p.saleId,
          ref_document_id: null,
          status: p.creditUgx === 0 ? 'paid' : paidAtDesk > 0 ? 'partial' : 'issued',
          total_ugx: p.totalUgx,
          paid_ugx: paidAtDesk,
          credited_ugx: 0,
          due_date: p.dueDate ?? null,
          reason: null,
          created_at: p.createdAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();

      if (p.customerId) {
        await trx
          .insertInto('customer_ledger')
          .values({
            id: `${p.documentId}:inv`,
            customer_id: p.customerId,
            doc_id: p.documentId,
            kind: 'invoice',
            debit: p.totalUgx,
            credit: 0,
            at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
        for (const pay of p.payments) {
          await trx
            .insertInto('customer_ledger')
            .values({
              id: `${pay.paymentId}:led`,
              customer_id: p.customerId,
              doc_id: p.documentId,
              kind: 'payment',
              debit: 0,
              credit: pay.amountUgx,
              at: p.createdAt,
            })
            .onConflict((oc) => oc.column('id').doNothing())
            .execute();
        }
      }

      const signed = p.signedOrder;
      if (signed) {
        await trx
          .insertInto('signed_orders')
          .values({
            id: signed.signedOrderId,
            document_id: p.documentId,
            mode: signed.mode,
            ref: signed.ref ?? null,
            purchaser_name: signed.purchaserName ?? null,
            purchaser_address: signed.purchaserAddress ?? null,
            occupation: signed.occupation ?? null,
            purpose: signed.purpose ?? null,
            due_by: null,
            received_at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      } else if (p.signedOrderFollowUp) {
        await trx
          .insertInto('signed_orders')
          .values({
            id: p.signedOrderFollowUp.signedOrderId,
            document_id: p.documentId,
            mode: 'reference',
            ref: null,
            purchaser_name: null,
            purchaser_address: null,
            occupation: null,
            purpose: null,
            due_by: p.signedOrderFollowUp.dueBy,
            received_at: null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      for (const [i, o] of (p.complianceOverrides ?? []).entries()) {
        await trx
          .insertInto('compliance_overrides')
          .values({
            id: `${p.documentId}:ovr:${String(i)}`,
            document_id: p.documentId,
            rule_id: o.ruleId,
            reason: o.reason ?? null,
            at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      return;
    }

    case 'wholesale.payment_received': {
      const p = validateOpPayload('wholesale.payment_received', op.payload);
      await trx
        .insertInto('customer_ledger')
        .values({
          id: `${p.paymentId}:led`,
          customer_id: p.customerId,
          doc_id: p.paymentId,
          kind: 'payment',
          debit: 0,
          credit: p.amountUgx,
          at: p.receivedAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      for (const alloc of p.allocations) {
        await trx
          .updateTable('sales_documents')
          .set((eb) => ({ paid_ugx: eb('paid_ugx', '+', alloc.amountUgx) }))
          .where('id', '=', alloc.documentId)
          .execute();
        await refreshDocumentStatus(trx, alloc.documentId);
      }
      // Cash taken at a till is part of that shift's expected cash (final review A, item 8).
      if (p.method === 'cash' && p.shiftId) {
        await trx
          .insertInto('shift_cash_events')
          .values({
            id: p.paymentId,
            kind: 'wholesale_payment',
            shift_id: p.shiftId,
            sale_id: null,
            amount_ugx: p.amountUgx,
            at: p.receivedAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      return;
    }

    case 'wholesale.return_posted': {
      const p = validateOpPayload('wholesale.return_posted', op.payload);
      const doc = await trx
        .selectFrom('sales_documents')
        .selectAll()
        .where('id', '=', p.originalDocumentId)
        .executeTakeFirst();
      if (!doc?.sale_id) return;

      const resolved: ResolvedReturnLine[] = [];
      for (const line of p.lines) {
        const original = await trx
          .selectFrom('sale_lines')
          .selectAll()
          .where('id', '=', line.originalLineId)
          .executeTakeFirst();
        if (!original?.batch_id) continue;
        const origBatch = await trx
          .selectFrom('batches')
          .selectAll()
          .where('id', '=', original.batch_id)
          .executeTakeFirst();
        if (!origBatch) continue;
        resolved.push({ line, original: { ...original, batch_id: original.batch_id }, origBatch });
      }
      // ADR-031: two desks can take back the same goods while offline. The goods always come
      // back (below); the money only when no line goes over what is still returnable.
      const over = await overReturn(trx, op, p, resolved);
      const credited = over === null;

      let totalCredit = 0;
      for (const { line, original, origBatch } of resolved) {
        const lineCredit = credited ? line.creditUgx : 0;
        totalCredit += lineCredit;

        // Returned goods are received into a NEW quarantined batch (same product, batch number
        // and expiry) so the good stock of the original batch is never blocked (PLAN §10.4).
        await trx
          .insertInto('batches')
          .values({
            id: line.quarantineBatchId,
            product_id: original.product_id,
            batch_no: origBatch.batch_no,
            expiry_date: origBatch.expiry_date,
            gtin: origBatch.gtin,
            supplier_id: origBatch.supplier_id,
            cost_per_base_unit: origBatch.cost_per_base_unit,
            received_at: p.createdAt,
            status: 'quarantined',
            location_id: null,
            batch_auto: origBatch.batch_auto,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
        await shouldApplyField(trx, 'batch', line.quarantineBatchId, 'status', op.hlc, op.id);

        await recordMovement(trx, {
          id: line.movementId,
          opId: op.id,
          batchId: line.quarantineBatchId,
          productId: original.product_id,
          qtyBase: line.qtyBase,
          type: 'refund',
          refType: 'customer_return',
          refId: p.creditNoteId,
          reason: p.reason,
        });

        await trx
          .insertInto('credit_note_lines')
          .values({
            id: line.lineId,
            document_id: p.creditNoteId,
            original_line_id: line.originalLineId,
            product_id: original.product_id,
            original_batch_id: original.batch_id,
            quarantine_batch_id: line.quarantineBatchId,
            unit_level: line.unitLevel,
            qty: line.qty,
            qty_base: line.qtyBase,
            unit_price: original.unit_price,
            line_total: lineCredit,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }

      await trx
        .insertInto('sales_documents')
        .values({
          id: p.creditNoteId,
          kind: 'credit_note',
          number: p.number,
          delivery_note_no: null,
          device_id: op.deviceId,
          customer_id: p.customerId,
          customer_name: doc.customer_name,
          sale_id: null,
          ref_document_id: p.originalDocumentId,
          status: 'issued',
          total_ugx: totalCredit,
          paid_ugx: 0,
          credited_ugx: 0,
          due_date: null,
          reason: p.reason,
          created_at: p.createdAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();

      if (over) {
        // No invoice credit, no customer account rows, no cash refund: recorded for the owner.
        await recordConcurrentReturn(trx, op, p, over);
        return;
      }

      // The credit reduces what the customer still owes on the original invoice.
      // `appliedToInvoiceUgx` is carried in the payload (order independent); ops written before
      // M08 lack it, so those fall back to deriving it from the current invoice row.
      const outstanding = doc.total_ugx - doc.paid_ugx - doc.credited_ugx;
      const applied = p.appliedToInvoiceUgx ?? Math.max(0, Math.min(totalCredit, outstanding));
      if (applied > 0) {
        await trx
          .updateTable('sales_documents')
          .set((eb) => ({ credited_ugx: eb('credited_ugx', '+', applied) }))
          .where('id', '=', p.originalDocumentId)
          .execute();
        await refreshDocumentStatus(trx, p.originalDocumentId);
      }

      // Cash handed back from a till: remembered per shift so the Z-report nets it (walk-ins
      // included, who have no customer ledger). A refund by the original non-cash method (mobile
      // money, card) never touched the drawer, so the Z-report does not see it.
      if (p.cashRefundUgx > 0 && (p.refundMethod ?? 'cash') === 'cash') {
        await trx
          .insertInto('wholesale_cash_refunds')
          .values({
            credit_note_id: p.creditNoteId,
            shift_id: p.shiftId ?? null,
            amount_ugx: p.cashRefundUgx,
            at: p.createdAt,
          })
          .onConflict((oc) => oc.column('credit_note_id').doNothing())
          .execute();
      }

      if (p.customerId) {
        await trx
          .insertInto('customer_ledger')
          .values({
            id: `${p.creditNoteId}:cn`,
            customer_id: p.customerId,
            doc_id: p.creditNoteId,
            kind: 'credit_note',
            debit: 0,
            credit: totalCredit,
            at: p.createdAt,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
        if (p.cashRefundUgx > 0) {
          await trx
            .insertInto('customer_ledger')
            .values({
              id: `${p.creditNoteId}:refund`,
              customer_id: p.customerId,
              doc_id: p.creditNoteId,
              kind: 'refund',
              debit: p.cashRefundUgx,
              credit: 0,
              at: p.createdAt,
            })
            .onConflict((oc) => oc.column('id').doNothing())
            .execute();
        }
      }
      return;
    }

    // ---- M08 alerts & notifications (PLAN §8) -------------------------------------------
    case 'alert_rule.set': {
      const p = validateOpPayload('alert_rule.set', op.payload);
      const scopeId = p.scopeId ?? '';
      if (
        await shouldApplyField(
          trx,
          'alert_rule',
          `${p.kind}:${p.scopeType}:${scopeId}`,
          'rule',
          op.hlc,
          op.id,
        )
      ) {
        await trx
          .insertInto('alert_rules')
          .values({
            kind: p.kind,
            scope_type: p.scopeType,
            scope_id: scopeId,
            active: p.active ? 1 : 0,
            params_json: JSON.stringify(p.params),
          })
          .onConflict((oc) =>
            oc.columns(['kind', 'scope_type', 'scope_id']).doUpdateSet({
              active: p.active ? 1 : 0,
              params_json: JSON.stringify(p.params),
            }),
          )
          .execute();
      }
      return;
    }

    case 'alert_rule.removed': {
      const p = validateOpPayload('alert_rule.removed', op.payload);
      const scopeId = p.scopeId ?? '';
      if (
        await shouldApplyField(
          trx,
          'alert_rule',
          `${p.kind}:${p.scopeType}:${scopeId}`,
          'rule',
          op.hlc,
          op.id,
        )
      ) {
        await trx
          .deleteFrom('alert_rules')
          .where('kind', '=', p.kind)
          .where('scope_type', '=', p.scopeType)
          .where('scope_id', '=', scopeId)
          .execute();
      }
      return;
    }

    case 'alert.raised': {
      const p = validateOpPayload('alert.raised', op.payload);
      const existing = await trx
        .selectFrom('alerts')
        .selectAll()
        .where('dedupe_key', '=', p.dedupeKey)
        .executeTakeFirst();
      const body = {
        severity: p.severity,
        tier: p.tier,
        title: p.title,
        body: p.body,
        data_json: JSON.stringify(p.data),
      };
      if (existing && existing.status !== 'resolved') {
        if (p.change === 'downgraded') {
          // A lower tier refreshes the details silently: same id, so read state and a
          // dismissal are kept and nobody is notified again.
          await trx.updateTable('alerts').set(body).where('dedupe_key', '=', p.dedupeKey).execute();
          return;
        }
        // Two devices may raise the same alert before they sync: a strictly higher tier changes an
        // open alert, and at the same tier the earliest raise (by HLC) is kept. That is a maximum,
        // so raises arriving in any order give the same row (ADR-025); on one device the earliest
        // raise is also the first, as before.
        if (p.tier < existing.tier) return;
        if (p.tier === existing.tier && (existing.raised_hlc ?? '') <= op.hlc) return;
      }
      await trx
        .insertInto('alerts')
        .values({
          dedupe_key: p.dedupeKey,
          id: p.alertId,
          kind: p.kind,
          status: 'open',
          product_id: p.productId,
          batch_id: p.batchId,
          raised_at: p.raisedAt,
          raised_hlc: op.hlc,
          resolved_at: null,
          dismissed_at: null,
          ...body,
        })
        .onConflict((oc) =>
          oc.column('dedupe_key').doUpdateSet({
            id: p.alertId,
            kind: p.kind,
            status: 'open',
            product_id: p.productId,
            batch_id: p.batchId,
            raised_at: p.raisedAt,
            raised_hlc: op.hlc,
            resolved_at: null,
            dismissed_at: null,
            ...body,
          }),
        )
        .execute();
      return;
    }

    case 'alert.resolved': {
      const p = validateOpPayload('alert.resolved', op.payload);
      await trx
        .updateTable('alerts')
        .set({ status: 'resolved', resolved_at: p.resolvedAt })
        .where('dedupe_key', '=', p.dedupeKey)
        .where('status', '!=', 'resolved')
        .execute();
      return;
    }

    case 'alert.read': {
      const p = validateOpPayload('alert.read', op.payload);
      for (const alertId of p.alertIds) {
        await trx
          .insertInto('alert_reads')
          .values({ alert_id: alertId, user_id: p.userId, read_at: p.readAt })
          .onConflict((oc) => oc.columns(['alert_id', 'user_id']).doNothing())
          .execute();
      }
      return;
    }

    case 'alert.dismissed': {
      const p = validateOpPayload('alert.dismissed', op.payload);
      await trx
        .updateTable('alerts')
        .set({ status: 'dismissed', dismissed_at: p.dismissedAt })
        .where('dedupe_key', '=', p.dedupeKey)
        .where('status', '=', 'open')
        .execute();
      return;
    }

    case 'patient.upserted': {
      const p = validateOpPayload('patient.upserted', op.payload);
      const existing = await trx
        .selectFrom('patients')
        .select(['id', 'erased_at'])
        .where('id', '=', p.patientId)
        .executeTakeFirst();
      if (existing?.erased_at) return; // an erased patient never takes new personal data
      if (!existing) {
        await trx
          .insertInto('patients')
          .values({
            id: p.patientId,
            name: p.fields.name ?? p.patientId,
            name_search: normaliseSearchName(p.fields.name ?? p.patientId),
            phone: null,
            phone_search: null,
            sex: null,
            date_of_birth: null,
            dob_approximate: 0,
            address: null,
            allergies_text: null,
            allergy_classes: '[]',
            chronic_conditions: null,
            notes: null,
            consent_records: 0,
            consent_records_at: null,
            consent_records_by: null,
            consent_contact: 0,
            consent_contact_at: null,
            consent_contact_by: null,
            consent_cloud_reading: 0,
            consent_cloud_reading_at: null,
            consent_cloud_reading_by: null,
            active: 1,
            erased_at: null,
            created_by: op.actorUserId,
            created_at: p.createdAt ?? op.hlc,
            last_contacted_at: null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      const f = p.fields;
      const updates: Record<string, unknown> = {};
      const apply = async (field: string, apply: () => void): Promise<void> => {
        if (await shouldApplyField(trx, 'patient', p.patientId, field, op.hlc, op.id)) apply();
      };
      if (f.name !== undefined) {
        await apply('name', () => {
          updates['name'] = f.name;
          updates['name_search'] = normaliseSearchName(f.name ?? '');
        });
      }
      if (f.phone !== undefined) {
        await apply('phone', () => {
          updates['phone'] = f.phone;
          updates['phone_search'] = f.phone ? f.phone.slice(-9) : null;
        });
      }
      const plain: Array<[string, string, unknown]> = [
        ['sex', 'sex', f.sex],
        ['dateOfBirth', 'date_of_birth', f.dateOfBirth],
        [
          'dobApproximate',
          'dob_approximate',
          f.dobApproximate === undefined ? undefined : f.dobApproximate ? 1 : 0,
        ],
        ['address', 'address', f.address],
        ['allergiesText', 'allergies_text', f.allergiesText],
        [
          'allergyClasses',
          'allergy_classes',
          f.allergyClasses === undefined ? undefined : JSON.stringify(f.allergyClasses),
        ],
        ['chronicConditions', 'chronic_conditions', f.chronicConditions],
        ['notes', 'notes', f.notes],
        ['active', 'active', f.active === undefined ? undefined : f.active ? 1 : 0],
      ];
      for (const [fieldKey, col, val] of plain) {
        if (val === undefined) continue;
        await apply(fieldKey, () => {
          updates[col] = val;
        });
      }
      if (Object.keys(updates).length > 0) {
        await trx.updateTable('patients').set(updates).where('id', '=', p.patientId).execute();
      }
      return;
    }

    case 'patient.consent_recorded': {
      const p = validateOpPayload('patient.consent_recorded', op.payload);
      if (
        !(await shouldApplyField(trx, 'patient', p.patientId, `consent:${p.kind}`, op.hlc, op.id))
      ) {
        return;
      }
      const flag = p.granted ? 1 : 0;
      const at = p.granted ? p.recordedAt : null;
      const by = p.granted ? op.actorUserId : null;
      const set =
        p.kind === 'records'
          ? { consent_records: flag, consent_records_at: at, consent_records_by: by }
          : p.kind === 'contact'
            ? { consent_contact: flag, consent_contact_at: at, consent_contact_by: by }
            : {
                consent_cloud_reading: flag,
                consent_cloud_reading_at: at,
                consent_cloud_reading_by: by,
              };
      await trx
        .updateTable('patients')
        .set(set)
        .where('id', '=', p.patientId)
        .where('erased_at', 'is', null)
        .execute();
      if (p.kind === 'records' && !p.granted) {
        await dropCheckpointIfOlderThan(trx, op);
        // Withdrawing "keep my records" stops the processing of health data: the four health
        // fields are cleared in the same step. Each clear is a last-writer-wins write of its own
        // field (ADR-025): an older edit from another device that arrives later cannot bring the
        // data back, and a newer one wins in any order. The earlier ops still hold the data;
        // erasure on request removes that history too (ADR-024 sections 3 and 6).
        const cleared: Record<string, unknown> = {};
        const health: Array<[string, string, unknown]> = [
          ['allergiesText', 'allergies_text', null],
          ['allergyClasses', 'allergy_classes', '[]'],
          ['chronicConditions', 'chronic_conditions', null],
          ['notes', 'notes', null],
        ];
        for (const [field, col, empty] of health) {
          if (await shouldApplyField(trx, 'patient', p.patientId, field, op.hlc, op.id)) {
            cleared[col] = empty;
          }
        }
        if (Object.keys(cleared).length > 0) {
          await trx
            .updateTable('patients')
            .set(cleared)
            .where('id', '=', p.patientId)
            .where('erased_at', 'is', null)
            .execute();
        }
      }
      return;
    }

    case 'sync.device_code_shown': {
      // The op itself is the record (audit view). No projection holds it.
      validateOpPayload('sync.device_code_shown', op.payload);
      return;
    }

    case 'sync.device_removed': {
      // The op itself is the record (audit view); the cloud and the licence do the removing.
      validateOpPayload('sync.device_removed', op.payload);
      return;
    }

    case 'patient.accessed': {
      // The op itself is the record (audit view). No projection holds it.
      validateOpPayload('patient.accessed', op.payload);
      return;
    }

    case 'receipt.reprinted': {
      // The op itself is the record (audit view, ADR-034). No projection holds it.
      validateOpPayload('receipt.reprinted', op.payload);
      return;
    }

    case 'guided_sale.recorded': {
      // Read straight from `ops` by the coaching report (guided-sale/coaching.ts). No projection.
      validateOpPayload('guided_sale.recorded', op.payload);
      return;
    }

    case 'voice_sale.recorded': {
      // Audit op only (ADR-038). No projection.
      readStoredVoiceRecord(op.payload);
      return;
    }

    case 'patient.contacted': {
      const p = validateOpPayload('patient.contacted', op.payload);
      // A contact from another device that sorts after the erase is not linked to the record.
      const contacted = await trx
        .selectFrom('patients')
        .select('erased_at')
        .where('id', '=', p.patientId)
        .executeTakeFirst();
      if (contacted?.erased_at) return;
      await trx
        .insertInto('patient_contacts')
        .values({
          id: op.id,
          patient_id: p.patientId,
          channel: p.channel,
          template_id: p.templateId,
          by_user_id: op.actorUserId,
          at: p.at,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await trx
        .updateTable('patients')
        .set({ last_contacted_at: p.at })
        .where('id', '=', p.patientId)
        .where((eb) =>
          eb.or([eb('last_contacted_at', 'is', null), eb('last_contacted_at', '<', p.at)]),
        )
        .execute();
      return;
    }

    case 'patient.erased': {
      const p = validateOpPayload('patient.erased', op.payload);
      await trx
        .updateTable('patients')
        .set({
          name: ERASED_NAME,
          name_search: normaliseSearchName(ERASED_NAME),
          phone: null,
          phone_search: null,
          sex: null,
          date_of_birth: null,
          dob_approximate: 0,
          address: null,
          allergies_text: null,
          allergy_classes: '[]',
          chronic_conditions: null,
          notes: null,
          consent_records: 0,
          consent_contact: 0,
          consent_cloud_reading: 0,
          active: 0,
          // The first erase's time: a follow-up erase (sync, ADR-025) does not move it.
          erased_at: sql<string>`COALESCE(erased_at, ${p.erasedAt})`,
        })
        .where('id', '=', p.patientId)
        .execute();
      await trx.deleteFrom('patient_contacts').where('patient_id', '=', p.patientId).execute();
      await dropCheckpointIfOlderThan(trx, op);
      // The field times came from the original payloads here but from the placeholders on a
      // device that only ever saw them scrubbed (and on a rebuild): drop them so every device
      // holds the same. An erased patient takes no further edits, so nothing needs them.
      await trx
        .deleteFrom('entity_field_hlc')
        .where('entity_type', '=', 'patient')
        .where('entity_id', '=', p.patientId)
        .execute();
      await scrubPatientOps(trx, p);
      return;
    }

    case 'prescription.recorded': {
      const p = validateOpPayload('prescription.recorded', op.payload);
      await trx
        .insertInto('prescriptions')
        .values({
          id: p.prescriptionId,
          patient_id: p.patientId ?? null,
          recorded_at: p.recordedAt,
          recorded_by: op.actorUserId,
          source: p.source,
          image_sha256: p.imageSha256 ?? null,
          rx_date: p.rxDate ?? null,
          prescriber_name: p.prescriberName ?? null,
          prescriber_qualification: p.prescriberQualification ?? null,
          prescriber_address: p.prescriberAddress ?? null,
          patient_name: p.patientName ?? null,
          patient_age: p.patientAge ?? null,
          patient_address: p.patientAddress ?? null,
          signed: p.signed ? 1 : 0,
          repeats_allowed: p.repeatsAllowed,
          repeat_interval_days: p.repeatIntervalDays ?? null,
          times_dispensed: 0,
          status: 'active',
          notes: p.notes ?? null,
          checklist_json: JSON.stringify(p.checklist),
          retain_until: retainUntil(p.recordedAt.slice(0, 10)),
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      let lineNo = 0;
      for (const item of p.items) {
        lineNo += 1;
        await trx
          .insertInto('prescription_items')
          .values({
            id: `${p.prescriptionId}:${String(lineNo)}`,
            prescription_id: p.prescriptionId,
            line_no: lineNo,
            drug: item.drug,
            strength: item.strength ?? null,
            form: item.form ?? null,
            dose: item.dose ?? null,
            frequency: item.frequency ?? null,
            duration: item.duration ?? null,
            quantity: item.quantity ?? null,
            repeats: item.repeats ?? null,
            product_id: item.productId ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute();
      }
      return;
    }

    case 'prescription.items_matched': {
      const p = validateOpPayload('prescription.items_matched', op.payload);
      for (const m of p.matches) {
        await trx
          .updateTable('prescription_items')
          .set({ product_id: m.productId })
          .where('prescription_id', '=', p.prescriptionId)
          .where('line_no', '=', m.lineNo)
          .execute();
      }
      return;
    }

    case 'prescription.dispensed': {
      const p = validateOpPayload('prescription.dispensed', op.payload);
      // One supply per op; a rebuild adds them up the same way (never "set to", so replay order
      // cannot lose one).
      await sql`
        UPDATE prescriptions
        SET times_dispensed = times_dispensed + 1,
            status = CASE WHEN times_dispensed + 1 >= 1 + repeats_allowed THEN 'fully_dispensed' ELSE status END
        WHERE id = ${p.prescriptionId}
      `.execute(trx);
      return;
    }

    case 'expiry.acknowledged': {
      const p = validateOpPayload('expiry.acknowledged', op.payload);
      const tier = EXPIRY_TIER_RANK[p.tier];
      // The highest tier wins, so a replay in any order ends on the same answer.
      await sql`
        INSERT INTO expiry_acks (batch_id, tier, action, ack_by, ack_at, note, op_id)
        VALUES (${p.batchId}, ${tier}, ${p.action}, ${op.actorUserId}, ${p.acknowledgedAt}, ${p.note ?? null}, ${op.id})
        ON CONFLICT (batch_id) DO UPDATE SET
          tier = excluded.tier, action = excluded.action, ack_by = excluded.ack_by,
          ack_at = excluded.ack_at, note = excluded.note, op_id = excluded.op_id
        WHERE excluded.tier > expiry_acks.tier
           OR (excluded.tier = expiry_acks.tier AND excluded.ack_at > expiry_acks.ack_at)
           OR (excluded.tier = expiry_acks.tier AND excluded.ack_at = expiry_acks.ack_at
               AND excluded.op_id > expiry_acks.op_id)
      `.execute(trx);
      return;
    }

    case 'notification_pref.set': {
      const p = validateOpPayload('notification_pref.set', op.payload);
      if (
        await shouldApplyField(
          trx,
          'notification_pref',
          `${p.userId}:${p.alertType}`,
          'prefs',
          op.hlc,
          op.id,
        )
      ) {
        if (p.prefs === null) {
          await trx
            .deleteFrom('notification_prefs')
            .where('user_id', '=', p.userId)
            .where('alert_type', '=', p.alertType)
            .execute();
          return;
        }
        await trx
          .insertInto('notification_prefs')
          .values({
            user_id: p.userId,
            alert_type: p.alertType,
            prefs_json: JSON.stringify(p.prefs),
            updated_hlc: op.hlc,
          })
          .onConflict((oc) =>
            oc
              .columns(['user_id', 'alert_type'])
              .doUpdateSet({ prefs_json: JSON.stringify(p.prefs), updated_hlc: op.hlc }),
          )
          .execute();
      }
      return;
    }

    case 'outbox.queued': {
      const p = validateOpPayload('outbox.queued', op.payload);
      const inserted = await trx
        .insertInto('notification_outbox')
        .values({
          id: p.outboxId,
          user_id: p.userId,
          channel: p.channel,
          to_address: p.toAddress,
          kind: p.kind,
          period: p.period ?? null,
          dedupe_key: p.dedupeKey,
          alert_ids_json: JSON.stringify(p.alertIds),
          status: 'queued',
          attempts: 0,
          last_error: null,
          not_before: p.notBefore,
          device_id: op.deviceId,
          created_at: p.createdAt,
          sent_at: null,
        })
        .onConflict((oc) => oc.doNothing())
        .executeTakeFirst();
      // Coverage rows only for a message that was really stored (a duplicate dedupe key from
      // another device is dropped above and must not mark alerts as already told).
      if (Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0) {
        for (const alertId of p.alertIds) {
          await trx
            .insertInto('notification_outbox_alerts')
            .values({ outbox_id: p.outboxId, alert_id: alertId, user_id: p.userId, kind: p.kind })
            .onConflict((oc) => oc.doNothing())
            .execute();
        }
      }
      return;
    }

    case 'outbox.status_changed': {
      const p = validateOpPayload('outbox.status_changed', op.payload);
      if (await shouldApplyField(trx, 'outbox', p.outboxId, 'status', op.hlc, op.id)) {
        await trx
          .updateTable('notification_outbox')
          .set({
            status: p.status,
            attempts: p.attempts,
            last_error: p.error,
            ...(p.notBefore ? { not_before: p.notBefore } : {}),
            sent_at: p.status === 'sent' ? p.at : null,
          })
          .where('id', '=', p.outboxId)
          .execute();
      }
      return;
    }

    case 'wholesale.signed_order_received': {
      const p = validateOpPayload('wholesale.signed_order_received', op.payload);
      if (await shouldApplyField(trx, 'signed_order', p.signedOrderId, 'received', op.hlc, op.id)) {
        await trx
          .updateTable('signed_orders')
          .set({ received_at: p.receivedAt, ref: p.ref ?? null })
          .where('id', '=', p.signedOrderId)
          .execute();
      }
      return;
    }
    case 'user.created': {
      const p = validateOpPayload('user.created', op.payload);
      await trx
        .insertInto('users')
        .values({
          id: p.userId,
          display_name: p.displayName,
          role: p.role,
          initials: p.initials?.trim() || null,
          active: 1,
          pin_hash: p.pinHash,
          password_hash: p.passwordHash ?? null,
          created_at: p.createdAt,
          signing_public_key: p.signingKey?.publicKey ?? null,
          signing_key_wrapped: p.signingKey?.wrapped ?? null,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      // Records when the key was set, for a later key change on another device (LWW).
      if (p.signingKey) await shouldApplyField(trx, 'user', p.userId, 'signingKey', op.hlc, op.id);
      return;
    }

    case 'user.updated': {
      const p = validateOpPayload('user.updated', op.payload);
      const f = p.fields;
      const set: Record<string, string | number | null> = {};
      if (
        f.displayName !== undefined &&
        (await shouldApplyField(trx, 'user', p.userId, 'displayName', op.hlc, op.id))
      ) {
        set['display_name'] = f.displayName;
      }
      if (
        f.role !== undefined &&
        (await shouldApplyField(trx, 'user', p.userId, 'role', op.hlc, op.id))
      ) {
        set['role'] = f.role;
      }
      if (
        f.initials !== undefined &&
        (await shouldApplyField(trx, 'user', p.userId, 'initials', op.hlc, op.id))
      ) {
        set['initials'] = f.initials?.trim() || null;
      }
      if (
        f.active !== undefined &&
        (await shouldApplyField(trx, 'user', p.userId, 'active', op.hlc, op.id))
      ) {
        set['active'] = f.active ? 1 : 0;
      }
      if (Object.keys(set).length > 0) {
        await trx.updateTable('users').set(set).where('id', '=', p.userId).execute();
      }
      return;
    }

    case 'user.credential_set': {
      const p = validateOpPayload('user.credential_set', op.payload);
      const field = p.kind === 'pin' ? 'pinHash' : 'passwordHash';
      if (await shouldApplyField(trx, 'user', p.userId, field, op.hlc, op.id)) {
        await trx
          .updateTable('users')
          .set(p.kind === 'pin' ? { pin_hash: p.hash } : { password_hash: p.hash })
          .where('id', '=', p.userId)
          .execute();
      }
      // A signing key comes with a password only (ADR-035).
      if (
        p.signingKey &&
        p.kind === 'password' &&
        (await shouldApplyField(trx, 'user', p.userId, 'signingKey', op.hlc, op.id))
      ) {
        await trx
          .updateTable('users')
          .set({
            signing_public_key: p.signingKey.publicKey,
            signing_key_wrapped: p.signingKey.wrapped,
          })
          .where('id', '=', p.userId)
          .execute();
      }
      return;
    }

    case 'role.permissions_set': {
      const p = validateOpPayload('role.permissions_set', op.payload);
      if (await shouldApplyField(trx, 'role', p.role, 'permissions', op.hlc, op.id)) {
        await trx
          .insertInto('role_permissions')
          .values({
            role: p.role,
            allow_json: JSON.stringify(p.allow),
            request_json: JSON.stringify(p.request),
          })
          .onConflict((oc) =>
            oc.column('role').doUpdateSet({
              allow_json: JSON.stringify(p.allow),
              request_json: JSON.stringify(p.request),
            }),
          )
          .execute();
      }
      return;
    }

    case 'duty.started': {
      const p = validateOpPayload('duty.started', op.payload);
      await trx
        .insertInto('duty_sessions')
        .values({
          id: p.dutyId,
          user_id: p.userId,
          device_id: op.deviceId,
          started_at: p.startedAt,
          ended_at: null,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return;
    }

    case 'licence.installed': {
      const p = validateOpPayload('licence.installed', op.payload);
      if (await shouldApplyField(trx, 'licence', 'current', 'file', op.hlc, op.id)) {
        let licenceId = 'unknown';
        let revision = 0;
        try {
          const parsed = JSON.parse(p.licenceJson) as { licenceId?: unknown; revision?: unknown };
          if (typeof parsed.licenceId === 'string') licenceId = parsed.licenceId;
          if (typeof parsed.revision === 'number') revision = parsed.revision;
        } catch {
          // The command bus verified the file; a damaged row simply fails verification on read.
        }
        await trx
          .insertInto('licence_state')
          .values({
            id: 'current',
            licence_id: licenceId,
            revision,
            raw_json: p.licenceJson,
            installed_at: p.installedAt,
          })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({
              licence_id: licenceId,
              revision,
              raw_json: p.licenceJson,
              installed_at: p.installedAt,
            }),
          )
          .execute();
      }
      return;
    }

    case 'backup.completed': {
      const p = validateOpPayload('backup.completed', op.payload);
      const existing = await trx
        .selectFrom('backup_status')
        .select(['last_at', 'backup_id'])
        .where('destination', '=', p.destination)
        .executeTakeFirst();
      // Latest snapshot wins, by the time it was taken, ties by backup id: a maximum, so a replay
      // in any order gives the same row (ADR-025).
      if (
        !existing ||
        existing.last_at < p.at ||
        (existing.last_at === p.at && existing.backup_id < p.backupId)
      ) {
        await trx
          .insertInto('backup_status')
          .values({
            destination: p.destination,
            backup_id: p.backupId,
            last_at: p.at,
            last_bytes: p.bytes,
            last_op_count: p.opCount,
            last_digest: p.contentDigest,
            device_id: op.deviceId,
          })
          .onConflict((oc) =>
            oc.column('destination').doUpdateSet({
              backup_id: p.backupId,
              last_at: p.at,
              last_bytes: p.bytes,
              last_op_count: p.opCount,
              last_digest: p.contentDigest,
              device_id: op.deviceId,
            }),
          )
          .execute();
      }
      return;
    }

    case 'ledger.started_over':
      return;
    case 'ledger.restored': {
      const p = validateOpPayload('ledger.restored', op.payload);
      await trx
        .insertInto('ledger_restores')
        .values({
          restore_id: p.restoreId,
          restored_at: p.restoredAt,
          source_backup_id: p.source.backupId,
          source_destination: p.source.destination,
          source_created_at: p.source.createdAt,
          source_device_id: p.source.deviceId,
          content_digest: p.contentDigest,
          key_check: p.keyCheck,
          keyring_json: JSON.stringify(p.keyring),
          op_count: p.opCount,
        })
        .onConflict((oc) => oc.column('restore_id').doNothing())
        .execute();
      for (const [opId, digest] of Object.entries(p.redactedOps)) {
        await trx
          .insertInto('redacted_ops')
          .values({ op_id: opId, restore_id: p.restoreId, payload_digest: digest })
          .onConflict((oc) => oc.column('op_id').doNothing())
          .execute();
      }
      return;
    }

    case 'eula.accepted': {
      const p = validateOpPayload('eula.accepted', op.payload);
      await trx
        .insertInto('eula_acceptances')
        .values({
          id: op.id,
          eula_version: p.eulaVersion,
          text_hash: p.textHash,
          licence_id: p.licenceId,
          accepted_by: p.acceptedByName,
          accepted_at: p.acceptedAt,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return;
    }

    case 'duty.ended': {
      const p = validateOpPayload('duty.ended', op.payload);
      await trx
        .updateTable('duty_sessions')
        .set({ ended_at: p.endedAt })
        .where('id', '=', p.dutyId)
        .where('ended_at', 'is', null)
        .execute();
      return;
    }
  }
}

export function rowToOp(row: LedgerDatabase['ops']): Op {
  const type = row.type as LedgerOpType;
  const parsedPayload = JSON.parse(row.payload) as unknown;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    deviceId: row.device_id,
    seq: row.seq,
    hlc: row.hlc,
    actorUserId: row.actor_user_id,
    approverUserId: row.approver_user_id,
    type,
    payload:
      type === 'voice_sale.recorded'
        ? readStoredVoiceRecord(parsedPayload)
        : validateOpPayload(type, parsedPayload),
    schemaVersion: row.schema_version,
    prevHash: row.prev_hash,
    hash: row.hash,
  } as Op;
}

/**
 * Rebuilds every projection table from scratch by replaying all ops in deterministic
 * (hlc ASC, id ASC) order inside a single transaction (PLAN §3.4, HANDOFF §4 rule 2). Nothing of
 * a half-done rebuild is ever visible: it commits once, or not at all.
 */
export async function rebuildProjections(
  db: Kysely<LedgerDatabase>,
  /** Runs inside the rebuild transaction after the replay (a restore uses it to keep its record). */
  afterReplay?: (trx: Transaction<LedgerDatabase>) => Promise<void>,
  options: {
    /** See `replayProjections`. */
    onProgress?: (done: number, total: number) => void;
    /**
     * Set the sync projection checkpoint (ADR-025 §7) right after the rebuild commits, so a later
     * late op from another device replays from here, not from op 1 (R1-P2 (e)). Not inside a
     * migration's rebuild: `runLedgerMigrations` records the new schema version only after the
     * rebuild returns, and opening the bus then drops a journal stamped with the old one (review
     * #164). The app sets it after the bus opens, and only on a device that syncs.
     */
    checkpoint?: boolean;
    /** Replays where the database lives (the PWA's SQLite worker); see `ReplayRunner`. */
    runner?: ReplayRunner | null;
  } = {},
): Promise<{ replayedOps: number }> {
  const result = await db.transaction().execute(async (trx) => {
    const progress = options.onProgress ? { onProgress: options.onProgress } : {};
    const replayedOps = options.runner
      ? await options.runner({ fromCheckpoint: false, ...progress })
      : await replayProjections(trx, progress);
    if (afterReplay) await afterReplay(trx);
    return { replayedOps };
  });
  if (options.checkpoint) await takeCheckpoint(db);
  return result;
}

/**
 * Runs `replayProjections` where the database lives, inside the transaction the caller has open on
 * the same connection, and returns the number of ops replayed (R1-P2 (d)). The PWA's SQLite worker
 * provides one (`SqliteWasmWorkerExecutor.replayProjections`): a replay is then one message to the
 * worker instead of hundreds of thousands of statement round trips. Same code, same order, same
 * result; without a runner the replay runs here, statement by statement.
 */
export type ReplayRunner = (options: {
  fromCheckpoint: boolean;
  onProgress?: (done: number, total: number) => void;
}) => Promise<number>;

/** How often (in ops) a replay reports its progress. */
export const REPLAY_PROGRESS_EVERY = 500;

/**
 * Ops read per page of a replay (R1-P2 (c)): memory stays about one page of rows instead of the
 * whole ledger (a 100k-op ledger held ~300 MB), and the replay yields between pages.
 */
export const REPLAY_PAGE_OPS = 2_000;

type OpPosition = { hlc: string; id: string };

/**
 * The next page of ops after `after` in (hlc, id) order (keyset paging on idx_ops_hlc_id). The
 * row-value comparison `(hlc, id) > (?, ?)` is what SQLite turns into a range on the index; the
 * equivalent `hlc > ? OR (hlc = ? AND id > ?)` made it walk the index from op 1 for every page, so
 * reading all pages grew with the square of the ledger (review #164: 15 s against 1 s at 1M ops).
 */
function opsPage(
  trx: DbOrTrx,
  after: OpPosition | null,
  limit: number,
): Promise<Array<LedgerDatabase['ops']>> {
  let q = trx.selectFrom('ops').selectAll();
  if (after) {
    q = q.where((eb) => eb(eb.refTuple('hlc', 'id'), '>', eb.tuple(after.hlc, after.id)));
  }
  return q.orderBy('hlc', 'asc').orderBy('id', 'asc').limit(limit).execute();
}

/** Lets the event loop run (a frame paints, input is handled) between pages of a long replay. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Empties every projection table and replays all ops in (hlc ASC, id ASC) order, inside the
 * caller's transaction. `rebuildProjections` and the sync ingest (when ops arrive out of order,
 * ADR-025) share it, so there is exactly one canonical order.
 */
export async function replayProjections(
  trx: Transaction<LedgerDatabase>,
  options: {
    /**
     * Start from the projection checkpoint when it is usable (sync's deferred replay, ADR-025 §7),
     * instead of from op 1. A full rebuild never does.
     */
    fromCheckpoint?: boolean;
    /**
     * Called with (ops applied, ops to apply) before the first op, then every `REPLAY_PROGRESS_EVERY`
     * ops and at the end, so a long replay can show how far it is.
     */
    onProgress?: (done: number, total: number) => void;
    /** Ops per page (default `REPLAY_PAGE_OPS`); tests use a small one to cross page boundaries. */
    pageOps?: number;
  } = {},
): Promise<number> {
  const pageOps = Math.max(1, options.pageOps ?? REPLAY_PAGE_OPS);
  const from = options.fromCheckpoint ? await restoreCheckpoint(trx) : null;
  if (!from) {
    // A replay from op 1 rebuilds everything: no journal of it is kept (the checkpoint goes).
    await dropCheckpoint(trx);
    for (const t of PROJECTION_TABLES) await trx.deleteFrom(t).execute();
  }
  let counted = trx.selectFrom('ops').select((eb) => eb.fn.countAll<number>().as('n'));
  if (from) {
    counted = counted.where((eb) => eb(eb.refTuple('hlc', 'id'), '>', eb.tuple(from.hlc, from.id)));
  }
  const total = Number((await counted.executeTakeFirst())?.n ?? 0);
  const report = options.onProgress;
  report?.(0, total);
  // Page by (hlc, id): the same canonical order as one big read, one page in memory at a time.
  // Ops a page applies may rewrite later ops' payloads (an erasure scrubs them), and the next page
  // reads them as they are now, as a fresh replay from that point would.
  let done = 0;
  let after: OpPosition | null = from;
  await withCheckFactsKept(trx, async () => {
    for (;;) {
      const rows = await opsPage(trx, after, pageOps);
      for (const row of rows) {
        const op = rowToOp(row);
        await applyOpToProjections(trx, op);
        noteOpApplied(trx, op);
        done += 1;
        if (report && done % REPLAY_PROGRESS_EVERY === 0) report(done, total);
      }
      const last = rows[rows.length - 1];
      if (!last || rows.length < pageOps) break;
      after = { hlc: last.hlc, id: last.id };
      await yieldToEventLoop();
    }
  });
  if (report && done % REPLAY_PROGRESS_EVERY !== 0) report(done, total);
  // Every stored op is now shown: a replay sync deferred is no longer due.
  await trx.deleteFrom('sync_local').where('key', '=', 'replay_due').execute();
  return done;
}

/**
 * Every projection table, in the order a full replay empties them (dependents first). A projection
 * checkpoint copies exactly these (ADR-025 §7).
 */
export const PROJECTION_TABLES = [
  'sync_conflicts',
  'redacted_ops',
  'ledger_restores',
  'backup_status',
  'eula_acceptances',
  'licence_state',
  'duty_sessions',
  'role_permissions',
  'users',
  'notification_outbox_alerts',
  'notification_outbox',
  'notification_prefs',
  'alert_reads',
  'expiry_acks',
  'patient_contacts',
  'patients',
  // The photo store is not a projection (a ledger carries no photos): it is left alone.
  'prescription_items',
  'prescriptions',
  'alerts',
  'alert_rules',
  'shift_cash_events',
  'wholesale_cash_refunds',
  'compliance_overrides',
  'signed_orders',
  'customer_ledger',
  'credit_note_lines',
  'sales_documents',
  'price_list_items',
  'price_lists',
  'customers',
  'settings',
  'supplier_payables',
  'supplier_import_templates',
  'supplier_aliases',
  'grn_lines',
  'grns',
  'shifts',
  'payments',
  'sale_lines',
  'sales',
  'opening_count_entries',
  'opening_count_sections',
  'unallocated_stock_movements',
  'stock_levels',
  'stock_movements',
  'batches',
  'product_barcodes',
  'product_units',
  'products',
  'generics',
  'suppliers',
  'locations',
  'entity_field_hlc',
] as const;

/**
 * The version of the projection rules. Bump it whenever how an op is applied changes: a checkpoint
 * stamped with another version is never used (other rules built it).
 *  - 2: a void applies only to a completed sale, and a second reversal is a `sale_reversal` clash
 *    (R1-M1); a wholesale return that takes back more than is still returnable keeps its goods but
 *    not its money, and is a `wholesale_return` clash (ADR-031). Only ledgers where two tills
 *    reversed one sale, or two desks returned the same goods, project differently. (Both changes
 *    ship together: no release between them, so one bump.)
 */
export const PROJECTION_VERSION = 2;

const CHECKPOINT_KEY = 'projection_checkpoint';

/**
 * At most this many journal rows (row images and new-row marks) are kept after a checkpoint. Past
 * it the journal stops and the checkpoint is spoilt: the next replay is a full one, and the app
 * sets a new checkpoint at its next idle moment (it moves it well before this, ADR-025 §7).
 */
export const CHECKPOINT_JOURNAL_CAP_ROWS = 100_000;

/** How many replays started from a checkpoint in this process (tests check the path ran). */
export const checkpointStats = { restores: 0 };

interface CheckpointMeta {
  hlc: string;
  id: string;
  /** The stored hash of the op at that position: if it changed, the checkpoint is not trusted. */
  hash: string;
  schemaVersion: number;
  projectionVersion: number;
  takenAt: string;
}

/*
 * The checkpoint is an UNDO JOURNAL (ADR-025 §7), not a copy: while a checkpoint stands, triggers on
 * every projection table record, the first time a row changes after it, the row as it was
 * (`ckpt_old_<table>`, keyed by rowid) or that the row is new (`ckpt_new`). Rolling back puts back
 * just those rows, so its cost follows the changes since the checkpoint, not the ledger's size.
 * `ckpt_ctl` switches the triggers on and off and records the schema they were built for.
 */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Unexpected table or column name: ${name}`);
  return `"${name}"`;
}

async function userVersion(trx: DbOrTrx): Promise<number> {
  const v = await sql<{ user_version: number }>`PRAGMA user_version`.execute(trx);
  return Number(v.rows[0]?.user_version ?? 0);
}

async function columnsOf(trx: DbOrTrx, table: string): Promise<string[]> {
  const info = await sql<{ name: string; cid: number }>`${sql.raw(
    `PRAGMA table_info(${ident(table)})`,
  )}`.execute(trx);
  return [...info.rows].sort((a, b) => a.cid - b.cid).map((c) => c.name);
}

async function dropJournalObjects(trx: DbOrTrx): Promise<void> {
  const objs = await sql<{ type: string; name: string }>`
    SELECT type, name FROM sqlite_master
    WHERE type IN ('trigger', 'table') AND substr(name, 1, 5) = 'ckpt_'
  `.execute(trx);
  for (const o of objs.rows.filter((r) => r.type === 'trigger')) {
    await sql.raw(`DROP TRIGGER IF EXISTS ${ident(o.name)}`).execute(trx);
  }
  for (const o of objs.rows.filter((r) => r.type === 'table')) {
    await sql.raw(`DROP TABLE IF EXISTS ${ident(o.name)}`).execute(trx);
  }
}

/**
 * Builds the journal tables and triggers for the current schema, once (and again after a schema or
 * projection-rules change, which also discards any checkpoint). Called when the bus opens.
 */
export async function ensureCheckpointJournal(trx: DbOrTrx): Promise<void> {
  const version = await userVersion(trx);
  const ctlExists = await sql<{ n: number }>`
    SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ckpt_ctl'
  `.execute(trx);
  if (Number(ctlExists.rows[0]?.n ?? 0) > 0) {
    // A journal of an earlier format (no `cap` column) is not current either.
    const ctl = await sql<{ schema_version: number; projection_version: number }>`
      SELECT schema_version, projection_version, cap FROM ckpt_ctl WHERE id = 1
    `
      .execute(trx)
      .catch(() => ({ rows: [] as Array<{ schema_version: number; projection_version: number }> }));
    const row = ctl.rows[0];
    if (
      row &&
      Number(row.schema_version) === version &&
      Number(row.projection_version) === PROJECTION_VERSION
    ) {
      return;
    }
  }
  await dropJournalObjects(trx);
  await trx.deleteFrom('sync_local').where('key', '=', CHECKPOINT_KEY).execute();
  await sql`
    CREATE TABLE ckpt_ctl (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      active INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      projection_version INTEGER NOT NULL,
      rows INTEGER NOT NULL DEFAULT 0,
      cap INTEGER NOT NULL,
      overflow INTEGER NOT NULL DEFAULT 0
    )
  `.execute(trx);
  await sql`
    INSERT INTO ckpt_ctl (id, active, schema_version, projection_version, cap)
    VALUES (1, 0, ${version}, ${PROJECTION_VERSION}, ${CHECKPOINT_JOURNAL_CAP_ROWS})
  `.execute(trx);
  await sql`
    CREATE TABLE ckpt_new (tbl TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (tbl, rid))
  `.execute(trx);
  const on = `(SELECT active FROM ckpt_ctl WHERE id = 1) = 1`;
  for (const t of PROJECTION_TABLES) {
    const cols = await columnsOf(trx, t);
    const old = ident(`ckpt_old_${t}`);
    // Untyped columns: the values come back exactly as they were stored.
    await sql
      .raw(`CREATE TABLE ${old} (__rid INTEGER PRIMARY KEY, ${cols.map(ident).join(', ')})`)
      .execute(trx);
    // No OR IGNORE: an outer statement's conflict clause would override it inside a trigger.
    // Each new journal row is counted; at the cap the journal stops and the checkpoint is
    // spoilt (a full replay instead), so a till that is never idle cannot grow it without bound.
    const count = `UPDATE ckpt_ctl SET rows = rows + changes() WHERE id = 1;
      UPDATE ckpt_ctl SET active = 0, overflow = 1 WHERE id = 1 AND rows >= cap;`;
    const capture = `INSERT INTO ${old} (__rid, ${cols.map(ident).join(', ')})
      SELECT OLD.rowid, ${cols.map((c) => `OLD.${ident(c)}`).join(', ')}
      WHERE NOT EXISTS (SELECT 1 FROM ${old} WHERE __rid = OLD.rowid); ${count}`;
    const notNew = `NOT EXISTS (SELECT 1 FROM ckpt_new WHERE tbl = '${t}' AND rid = OLD.rowid)`;
    await sql
      .raw(
        `CREATE TRIGGER ${ident(`ckpt_${t}_upd`)} BEFORE UPDATE ON ${ident(t)}
         WHEN ${on} AND ${notNew} BEGIN ${capture} END`,
      )
      .execute(trx);
    await sql
      .raw(
        `CREATE TRIGGER ${ident(`ckpt_${t}_del`)} BEFORE DELETE ON ${ident(t)}
         WHEN ${on} AND ${notNew} BEGIN ${capture} END`,
      )
      .execute(trx);
    // A row that did not exist at the checkpoint (no old image) is new: a rollback removes it.
    await sql
      .raw(
        `CREATE TRIGGER ${ident(`ckpt_${t}_ins`)} AFTER INSERT ON ${ident(t)}
         WHEN ${on} AND NOT EXISTS (SELECT 1 FROM ${old} WHERE __rid = NEW.rowid)
         BEGIN INSERT INTO ckpt_new (tbl, rid) SELECT '${t}', NEW.rowid
           WHERE NOT EXISTS (SELECT 1 FROM ckpt_new WHERE tbl = '${t}' AND rid = NEW.rowid);
           ${count} END`,
      )
      .execute(trx);
  }
}

async function setJournal(trx: DbOrTrx, active: boolean): Promise<void> {
  await sql`UPDATE ckpt_ctl SET active = ${active ? 1 : 0} WHERE id = 1`.execute(trx);
}

async function clearJournal(trx: DbOrTrx): Promise<void> {
  await sql`UPDATE ckpt_ctl SET rows = 0, overflow = 0 WHERE id = 1`.execute(trx);
  await sql`DELETE FROM ckpt_new`.execute(trx);
  for (const t of PROJECTION_TABLES) {
    await sql.raw(`DELETE FROM ${ident(`ckpt_old_${t}`)}`).execute(trx);
  }
}

async function readCheckpointMeta(trx: DbOrTrx): Promise<CheckpointMeta | null> {
  const row = await trx
    .selectFrom('sync_local')
    .select('value')
    .where('key', '=', CHECKPOINT_KEY)
    .executeTakeFirst();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as CheckpointMeta;
  } catch {
    return null;
  }
}

/** Where the checkpoint stands (its (hlc, id)), or null when there is none. */
export async function checkpointPosition(
  trx: DbOrTrx,
): Promise<{ hlc: string; id: string } | null> {
  const m = await readCheckpointMeta(trx);
  return m ? { hlc: m.hlc, id: m.id } : null;
}

/** Rows the journal holds since the checkpoint (what a rollback would put back). */
export async function checkpointJournalSize(trx: DbOrTrx): Promise<number> {
  if (!(await checkpointPosition(trx)) || !(await journalExists(trx))) return 0;
  const r = await sql<{ rows: number }>`SELECT rows FROM ckpt_ctl WHERE id = 1`.execute(trx);
  return Number(r.rows[0]?.rows ?? 0);
}

async function journalExists(trx: DbOrTrx): Promise<boolean> {
  const r = await sql<{ n: number }>`
    SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ckpt_ctl'
  `.execute(trx);
  return Number(r.rows[0]?.n ?? 0) > 0;
}

/**
 * When the bus opens: a journal built for another schema or projection rules is discarded (it is
 * built again, for this schema, when the next checkpoint is taken).
 */
export async function discardStaleCheckpointJournal(trx: DbOrTrx): Promise<void> {
  if (!(await journalExists(trx))) return;
  const ctl = await sql<{ schema_version: number; projection_version: number }>`
    SELECT schema_version, projection_version, cap FROM ckpt_ctl WHERE id = 1
  `
    .execute(trx)
    .catch(() => ({ rows: [] as Array<{ schema_version: number; projection_version: number }> }));
  const row = ctl.rows[0];
  if (
    row &&
    Number(row.schema_version) === (await userVersion(trx)) &&
    Number(row.projection_version) === PROJECTION_VERSION
  ) {
    return;
  }
  await dropJournalObjects(trx);
  await trx.deleteFrom('sync_local').where('key', '=', CHECKPOINT_KEY).execute();
}

/** Removes the checkpoint: the journal is emptied (zeroed on disk by `secure_delete`) and stopped. */
export async function dropCheckpoint(trx: DbOrTrx): Promise<void> {
  if (await journalExists(trx)) {
    await setJournal(trx, false);
    await clearJournal(trx);
  }
  await trx.deleteFrom('sync_local').where('key', '=', CHECKPOINT_KEY).execute();
}

/**
 * Drops the checkpoint when it is older than `op`. An erasure or a withdrawn consent must not
 * survive as an old row image in the journal (ADR-024 section 6).
 */
async function dropCheckpointIfOlderThan(trx: DbOrTrx, op: Pick<Op, 'hlc' | 'id'>): Promise<void> {
  const at = await checkpointPosition(trx);
  if (at && compareOpOrder(at, op) < 0) await dropCheckpoint(trx);
}

/**
 * Sets the checkpoint at the newest op the projections show: the journal is emptied and started.
 * Independent of the ledger's size: the cost is emptying the journal, O(its rows), at most the
 * 100,000-row cap (ADR-025 §7; 153 ms on the 98k-op reference ledger). Not while a replay is due (the
 * projections do not show every stored op then). Returns false when nothing was set.
 */
export async function takeCheckpoint(db: Kysely<LedgerDatabase>): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await ensureCheckpointJournal(trx);
    const due = await trx
      .selectFrom('sync_local')
      .select('key')
      .where('key', '=', 'replay_due')
      .executeTakeFirst();
    if (due) return false;
    const head = await trx
      .selectFrom('ops')
      .select(['hlc', 'id', 'hash'])
      .orderBy('hlc', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!head) return false;
    await setJournal(trx, false);
    await clearJournal(trx);
    const meta: CheckpointMeta = {
      hlc: head.hlc,
      id: head.id,
      hash: head.hash,
      schemaVersion: await userVersion(trx),
      projectionVersion: PROJECTION_VERSION,
      takenAt: new Date().toISOString(),
    };
    await trx
      .insertInto('sync_local')
      .values({ key: CHECKPOINT_KEY, value: JSON.stringify(meta) })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: JSON.stringify(meta) }))
      .execute();
    await setJournal(trx, true);
    return true;
  });
}

/**
 * Rolls the projections back to the checkpoint and returns its position, or returns null (and
 * drops it) when it cannot be trusted: another schema or projection version, or the op at its
 * position is gone or no longer has the hash it had. The caller then replays everything. The
 * journal is left running, so the ops re-applied after the position are journaled again and the
 * checkpoint stays usable for the next late op.
 */
async function restoreCheckpoint(
  trx: Transaction<LedgerDatabase>,
): Promise<{ hlc: string; id: string } | null> {
  const m = await readCheckpointMeta(trx);
  if (!m) return null;
  if (!(await journalExists(trx))) {
    await dropCheckpoint(trx);
    return null;
  }
  const op = await trx
    .selectFrom('ops')
    .select(['hlc', 'hash'])
    .where('id', '=', m.id)
    .executeTakeFirst();
  const ctl = await sql<{ overflow: number }>`SELECT overflow FROM ckpt_ctl WHERE id = 1`.execute(
    trx,
  );
  const usable =
    Number(ctl.rows[0]?.overflow ?? 1) === 0 &&
    m.projectionVersion === PROJECTION_VERSION &&
    m.schemaVersion === (await userVersion(trx)) &&
    op?.hlc === m.hlc &&
    op.hash === m.hash &&
    (await checkpointPosition(trx)) !== null;
  if (!usable) {
    await dropCheckpoint(trx);
    return null;
  }
  await setJournal(trx, false);
  for (const t of PROJECTION_TABLES) {
    const old = ident(`ckpt_old_${t}`);
    const cols = (await columnsOf(trx, t)).map(ident).join(', ');
    await sql
      .raw(
        `DELETE FROM ${ident(t)} WHERE rowid IN (SELECT rid FROM ckpt_new WHERE tbl = '${t}')
           OR rowid IN (SELECT __rid FROM ${old})`,
      )
      .execute(trx);
    await sql
      .raw(`INSERT INTO ${ident(t)} (rowid, ${cols}) SELECT __rid, ${cols} FROM ${old}`)
      .execute(trx);
  }
  await clearJournal(trx);
  await setJournal(trx, true);
  checkpointStats.restores += 1;
  return { hlc: m.hlc, id: m.id };
}

/**
 * Restores whose database was replaced but whose chained `ledger.restored` op is not appended yet
 * (an interrupted restore). Until that record exists the redactions cannot be authenticated, so
 * integrity reports not-valid and nothing may be backed up (a backup of this state could never be
 * restored). `repairRestoreRecords` finishes them.
 */
export async function unfinishedRestoreIds(db: Kysely<LedgerDatabase>): Promise<string[]> {
  const restoreRows = await db.selectFrom('ledger_restores').select('restore_id').execute();
  if (restoreRows.length === 0) return [];
  const ops = await db
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'ledger.restored')
    .execute();
  const done = new Set(ops.map((o) => (JSON.parse(o.payload) as { restoreId: string }).restoreId));
  return restoreRows.map((r) => r.restore_id).filter((id) => !done.has(id));
}

export interface LedgerIntegrityReport {
  valid: boolean;
  checkedOps: number;
  /** Credential ops restored from a backup, verified by chain link only (ADR-011 §4). */
  linkOnlyOps: number;
  /** Restores whose database was replaced but whose `ledger.restored` op is not appended yet. */
  unfinishedRestores: number;
  hashChainErrors: HashChainError[];
  /**
   * Patient records another device emptied (an erasure) whose erase has not arrived here yet:
   * linked correctly but unproven, so the ledger is not reported valid. Sync stops with a `chain`
   * block if the erase never comes. Shown as "waiting for another device", not as tampering.
   */
  pendingScrubs: Array<{ opId: string; deviceId: string }>;
  stockMismatches: Array<{
    batchId: string;
    projectedQtyBase: number;
    computedQtyBase: number;
  }>;
  /**
   * Business invariants the chain and the stock sums cannot see (R1-T5). REPORT-ONLY: they never
   * make the ledger invalid, so a ledger written before the R1-S1 guards still opens and sells; the
   * owner is shown them. At most 100 of each kind.
   */
  businessWarnings: BusinessWarning[];
}

export interface BusinessWarning {
  /**
   * `sale_subtotal`: a sale's subtotal is not the sum of qty x unit price of its lines.
   * `movement_product`: a stock movement's product is not its batch's product.
   * `reversed_more_than_sold`: the voids and refunds of a sale put back more of a batch than the
   * sale took from it (stock that never existed).
   */
  kind: 'sale_subtotal' | 'movement_product' | 'reversed_more_than_sold';
  /** The sale id (`sale_subtotal`, `reversed_more_than_sold`) or the movement id. */
  ref: string;
  /** In plain words, for the owner. */
  detail: string;
}

const BUSINESS_WARNING_CAP = 100;

/** The report-only business invariants of `verifyLedgerIntegrity` (R1-T5). */
async function businessWarnings(db: Kysely<LedgerDatabase>): Promise<BusinessWarning[]> {
  const out: BusinessWarning[] = [];
  const subtotals = await sql<{ id: string; number: string; subtotal: number; worth: number }>`
    SELECT s.id AS id, s.number AS number, s.subtotal AS subtotal,
           COALESCE(SUM(l.qty * l.unit_price), 0) AS worth
    FROM sales s LEFT JOIN sale_lines l ON l.sale_id = s.id
    GROUP BY s.id
    HAVING s.subtotal <> COALESCE(SUM(l.qty * l.unit_price), 0)
    ORDER BY s.created_at, s.id
    LIMIT ${BUSINESS_WARNING_CAP}
  `.execute(db);
  for (const r of subtotals.rows) {
    out.push({
      kind: 'sale_subtotal',
      ref: r.id,
      detail: `Sale ${r.number}: its lines add up to ${formatUgx(ugx(Number(r.worth)))}, but it was recorded as ${formatUgx(ugx(Number(r.subtotal)))}.`,
    });
  }
  const wrongProduct = await sql<{
    id: string;
    batch_no: string;
    moved: string | null;
    owner: string | null;
  }>`
    SELECT m.id AS id, b.batch_no AS batch_no, pm.brand_name AS moved, pb.brand_name AS owner
    FROM stock_movements m
    JOIN batches b ON b.id = m.batch_id
    LEFT JOIN products pm ON pm.id = m.product_id
    LEFT JOIN products pb ON pb.id = b.product_id
    WHERE m.product_id <> b.product_id
    ORDER BY m.id
    LIMIT ${BUSINESS_WARNING_CAP}
  `.execute(db);
  for (const r of wrongProduct.rows) {
    out.push({
      kind: 'movement_product',
      ref: r.id,
      detail: `A stock change for ${r.moved ?? 'a product'} used batch ${r.batch_no}, which belongs to ${r.owner ?? 'another product'}.`,
    });
  }
  // What each sale took from each batch: its batched lines, plus what deliveries charged to a batch
  // for its no-stock lines (Q06), which a void puts back into that batch.
  const overReversed = await sql<{
    sale_id: string;
    number: string | null;
    batch_no: string | null;
    put_back: number;
    took: number;
  }>`
    WITH rev AS (
      SELECT json_extract(o.payload, '$.originalSaleId') AS sale_id, m.batch_id AS batch_id,
             SUM(m.qty_base) AS qty
      FROM stock_movements m JOIN ops o ON o.id = m.op_id
      WHERE m.ref_type IN ('sale_refund', 'sale_void')
      GROUP BY 1, 2
    ),
    took AS (
      -- Only the reversed sales are compared, so only their lines are summed. A reconcile
      -- movement points at a no-stock line, so the join can use idx_sale_lines_movement.
      SELECT sale_id, batch_id, SUM(qty) AS qty FROM (
        SELECT sale_id, batch_id, qty_base AS qty FROM sale_lines
        WHERE batch_id IS NOT NULL AND sale_id IN (SELECT sale_id FROM rev)
        UNION ALL
        SELECT l.sale_id AS sale_id, m.batch_id AS batch_id, -m.qty_base AS qty
        FROM stock_movements m
        JOIN sale_lines l ON l.movement_id = m.ref_id AND l.batch_id IS NULL
        WHERE m.ref_type = 'negative_reconcile'
      ) GROUP BY sale_id, batch_id
    )
    SELECT rev.sale_id AS sale_id, s.number AS number, b.batch_no AS batch_no,
           rev.qty AS put_back, COALESCE(took.qty, 0) AS took
    FROM rev
    LEFT JOIN took ON took.sale_id = rev.sale_id AND took.batch_id = rev.batch_id
    LEFT JOIN sales s ON s.id = rev.sale_id
    LEFT JOIN batches b ON b.id = rev.batch_id
    WHERE rev.qty > COALESCE(took.qty, 0)
    ORDER BY rev.sale_id, rev.batch_id
    LIMIT ${BUSINESS_WARNING_CAP}
  `.execute(db);
  for (const r of overReversed.rows) {
    out.push({
      kind: 'reversed_more_than_sold',
      ref: r.sale_id,
      detail: `Sale ${r.number ?? r.sale_id}: a void or refund put back ${String(r.put_back)} of batch ${r.batch_no ?? '?'}, but the sale took ${String(r.took)}.`,
    });
  }
  return out;
}

/** The hash-chain half of the integrity check (ops only; no projections are read). */
export async function verifyOpChain(
  db: Kysely<LedgerDatabase>,
  options: VerifyChainOptions & { localDeviceId?: string } = {},
): Promise<
  Awaited<ReturnType<typeof verifyHashChain>> & {
    pendingScrubs: Array<{ opId: string; deviceId: string }>;
  }
> {
  const opRows = await db
    .selectFrom('ops')
    .selectAll()
    .orderBy('device_id', 'asc')
    .orderBy('seq', 'asc')
    .execute();
  const chainedOps: ChainedOp[] = opRows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    branchId: row.branch_id,
    deviceId: row.device_id,
    seq: row.seq,
    hlc: row.hlc,
    actorUserId: row.actor_user_id,
    approverUserId: row.approver_user_id,
    type: row.type,
    payload: JSON.parse(row.payload) as unknown,
    schemaVersion: row.schema_version,
    prevHash: row.prev_hash,
    hash: row.hash,
  }));
  // Which credential ops may be checked by link and digest comes ONLY from the `ledger.restored`
  // ops: they are themselves fully content-verified (not a redactable type), so their digests are
  // as trustworthy as the chain. The `redacted_ops` table is a projection anyone with write access
  // could edit together with a forged op, so it is never consulted here.
  const linkOnlyOps = new Map<string, string>();
  for (const op of chainedOps) {
    if (op.type !== 'ledger.restored') continue;
    const redacted = (op.payload as { redactedOps?: Record<string, string> }).redactedOps ?? {};
    for (const [id, digest] of Object.entries(redacted)) linkOnlyOps.set(id, digest);
  }
  // Scrubbed patient ops (erasure on request): vouched for by the chained `patient.erased` op that
  // names them, for the same reason (ADR-024 section 6).
  // An erase vouches only for `patient.upserted` ops of ITS OWN patient. Anything else it names (a
  // sale, a stock op, another patient's op: a forged or damaged erase) is ignored here, so that op
  // keeps its full content-hash check and the ledger reports it if it was changed.
  const scrubbedOps = new Map<string, string>();
  const byId = new Map(chainedOps.map((o) => [o.id, o]));
  for (const op of chainedOps) {
    if (op.type !== 'patient.erased') continue;
    const erased = op.payload as { patientId?: string; scrubbedOps?: Record<string, string> };
    for (const [id, digest] of Object.entries(erased.scrubbedOps ?? {})) {
      const named = byId.get(id);
      const ownUpsert =
        named?.type === 'patient.upserted' &&
        (named.payload as { patientId?: string }).patientId === erased.patientId;
      if (ownUpsert) scrubbedOps.set(id, digest);
    }
  }
  // A scrubbed op of ANOTHER device that sync stored before its erase arrived (ADR-025): its link
  // to the chain is still checked, but it is never counted as valid. It is reported apart as
  // waiting for that erase. The row must name the op's own device and stored hash, and an op of
  // this device is never accepted this way (a row anyone could write must not vouch for anything).
  const pendingScrubs: Array<{ opId: string; deviceId: string }> = [];
  const pending = await db
    .selectFrom('sync_local')
    .select(['key', 'value'])
    .where('key', 'like', `${SCRUB_PENDING_PREFIX}%`)
    .execute();
  for (const { key, value } of pending) {
    const id = key.slice(SCRUB_PENDING_PREFIX.length);
    const named = byId.get(id);
    const row = parsePendingScrub(value);
    if (
      named?.type === 'patient.upserted' &&
      row &&
      row.deviceId === named.deviceId &&
      row.hash === named.hash &&
      named.deviceId !== options.localDeviceId &&
      !scrubbedOps.has(id) &&
      isScrubPlaceholder(named.payload)
    ) {
      scrubbedOps.set(id, await sha256Hex(canonicalJson(named.payload)));
      pendingScrubs.push({ opId: id, deviceId: named.deviceId });
    }
  }
  for (const [id, digest] of options.linkOnlyOps ?? []) linkOnlyOps.set(id, digest);
  const result = await verifyHashChain(chainedOps, undefined, { linkOnlyOps, scrubbedOps });
  return { ...result, pendingScrubs };
}

/**
 * Verifies per-device SHA-256 hash chains across `ops` (in seq order) AND verifies that every
 * `stock_levels` row equals SUM(stock_movements.qty_base) (PLAN §13, HANDOFF §3 M03).
 */
export async function verifyLedgerIntegrity(
  db: Kysely<LedgerDatabase>,
  options: VerifyChainOptions & {
    /** The restore itself calls this before it can append its record. */
    allowUnfinishedRestore?: boolean;
    /** This device: its own ops are never accepted as waiting for an erase. */
    localDeviceId?: string;
    /**
     * A restore: records waiting for another device's erase do not make the backup unusable (sync
     * starts over after a restore and still stops with `chain` if the erase never comes).
     */
    allowPendingScrubs?: boolean;
  } = {},
): Promise<LedgerIntegrityReport> {
  const chainResult = await verifyOpChain(db, options);

  const projectedLevels = await db.selectFrom('stock_levels').selectAll().execute();
  const computedRows = await db
    .selectFrom('stock_movements')
    .select(['batch_id', sql<number>`COALESCE(SUM(qty_base), 0)`.as('total')])
    .groupBy('batch_id')
    .execute();

  const projectedMap = new Map(projectedLevels.map((r) => [r.batch_id, r.qty_base]));
  const computedMap = new Map(computedRows.map((r) => [r.batch_id, Number(r.total)]));
  const allBatchIds = new Set([...projectedMap.keys(), ...computedMap.keys()]);

  const stockMismatches: LedgerIntegrityReport['stockMismatches'] = [];
  for (const batchId of allBatchIds) {
    const projectedQtyBase = projectedMap.get(batchId) ?? 0;
    const computedQtyBase = computedMap.get(batchId) ?? 0;
    if (projectedQtyBase !== computedQtyBase) {
      stockMismatches.push({ batchId, projectedQtyBase, computedQtyBase });
    }
  }

  // A restore replaced the database but its chained record is not appended yet: until it is, the
  // redactions it vouches for cannot be authenticated, so the ledger is not reported as valid.
  const unfinishedRestores = (await unfinishedRestoreIds(db)).length;

  return {
    valid:
      chainResult.valid &&
      (chainResult.pendingScrubs.length === 0 || options.allowPendingScrubs === true) &&
      stockMismatches.length === 0 &&
      (unfinishedRestores === 0 || options.allowUnfinishedRestore === true),
    checkedOps: chainResult.checkedCount,
    linkOnlyOps: chainResult.linkOnlyCount,
    unfinishedRestores,
    hashChainErrors: chainResult.errors,
    pendingScrubs: chainResult.pendingScrubs,
    stockMismatches,
    businessWarnings: await businessWarnings(db),
  };
}

/** A `scrub_pending:` row's value: the op's device and its stored hash (ADR-025). */
export function parsePendingScrub(value: string): { deviceId: string; hash: string } | null {
  try {
    const v = JSON.parse(value) as { deviceId?: unknown; hash?: unknown };
    return typeof v.deviceId === 'string' && typeof v.hash === 'string'
      ? { deviceId: v.deviceId, hash: v.hash }
      : null;
  } catch {
    return null;
  }
}

/**
 * Clashes sync resolved by rule that still matter (ADR-025): a barcode whose losing product has
 * not been given another code of its own, a shelf still carrying its id instead of a code, a sale
 * voided or refunded on two tills, the same goods of an invoice taken back on two desks (these
 * two always listed: the owner settles the cash that was paid out). Newest
 * first. The owner fixes barcodes and shelves on the Products / shelves screens; a fix makes the
 * row drop out.
 */
export async function listSyncConflicts(db: DbOrTrx): Promise<LedgerDatabase['sync_conflicts'][]> {
  const rows = await db
    .selectFrom('sync_conflicts')
    .selectAll()
    .orderBy('at_hlc', 'desc')
    .execute();
  const open: LedgerDatabase['sync_conflicts'][] = [];
  for (const r of rows) {
    if (
      r.kind === 'sale_reversal' ||
      r.kind === 'wholesale_return' ||
      r.kind === NOT_PERMITTED_CONFLICT ||
      r.kind === SALE_NUMBER_CONFLICT ||
      r.kind === NOT_SIGNED_CONFLICT ||
      r.kind === KEY_AFTER_RESTORE_CONFLICT
    ) {
      // Nothing in the ledger settles these: the owner checks the cash that desk paid out (or,
      // for a number given to two sales, the paper receipts with that number).
      open.push(r);
    } else if (r.kind === 'barcode_code') {
      // Keyed by the losing PRODUCT, not the losing barcode id (which never got a row): it is
      // fixed once that product holds a barcode written after the clash (a new one, the losing
      // barcode re-pointed to another code, or the winner's moved to it), or is removed.
      if (!r.loser_product_id) continue;
      const product = await db
        .selectFrom('products')
        .select('lifecycle')
        .where('id', '=', r.loser_product_id)
        .executeTakeFirst();
      if (!product || product.lifecycle === 'removed') continue;
      const fixed = await db
        .selectFrom('product_barcodes')
        .innerJoin('entity_field_hlc', (j) =>
          j
            .onRef('entity_field_hlc.entity_id', '=', 'product_barcodes.id')
            .on('entity_field_hlc.entity_type', '=', 'product_barcode')
            .on('entity_field_hlc.field', '=', 'barcode'),
        )
        .select('product_barcodes.id')
        .where('product_barcodes.product_id', '=', r.loser_product_id)
        .where('entity_field_hlc.hlc', '>', r.at_hlc)
        .executeTakeFirst();
      if (!fixed) open.push(r);
    } else {
      const shelf = await db
        .selectFrom('locations')
        .select('code')
        .where('id', '=', r.loser_id)
        .executeTakeFirst();
      if (shelf?.code === r.loser_id) open.push(r);
    }
  }
  return open;
}

export interface SaleReversalConflictDetails {
  /** The receipt number, as the till printed it. */
  saleNumber: string;
  /** The reversal that counts everywhere. */
  first: 'void' | 'refund';
  /** The later one, which changed nothing in the books. */
  second: 'void' | 'refund';
  /**
   * Cash the second till handed back that no shift counts (the sale's cash less change): what its
   * drawer is short by, if the cashier really paid it out.
   */
  uncountedCashUgx: number;
}

/** What the owner needs to settle a `sale_reversal` clash (R1-M1). */
export async function saleReversalConflictDetails(
  db: DbOrTrx,
  conflict: LedgerDatabase['sync_conflicts'],
): Promise<SaleReversalConflictDetails> {
  const sale = await db
    .selectFrom('sales')
    .select('number')
    .where('id', '=', conflict.code)
    .executeTakeFirst();
  const reversals = await saleReversalOps(db, conflict.code);
  const kindOf = (pick: (r: StoredOp) => boolean): 'void' | 'refund' =>
    reversals.find(pick)?.type === 'sale.voided' ? 'void' : 'refund';
  return {
    saleNumber: sale?.number ?? conflict.code,
    first: kindOf((r) => reversalId(r) === conflict.winner_id),
    second: kindOf((r) => r.id === conflict.op_id),
    uncountedCashUgx: await saleNetCashUgx(db, conflict.code),
  };
}

export interface WholesaleReturnConflictDetails {
  invoiceNumber: string;
  /** The credit note that counts. */
  firstCreditNoteNumber: string;
  /** The later one: its goods are in quarantine, its money is not in the books. */
  laterCreditNoteNumber: string;
  /** What the later desk paid back to the customer, which no shift or account counts. */
  paidBackUgx: number;
  /** How it was paid back (null when nothing was). */
  paidBackBy: NonNullable<ReturnPayload['refundMethod']> | null;
  /** The later return's whole credit, which was not given (ADR-031). */
  notCreditedUgx: number;
  /**
   * Whether the first credit note counts in the books. False when it is itself the later one of an
   * earlier clash on the same invoice (three returns split across lines): then neither counts
   * (review #162).
   */
  firstCounts: boolean;
}

/** What the owner needs to settle a `wholesale_return` clash (ADR-031). */
export async function wholesaleReturnConflictDetails(
  db: DbOrTrx,
  conflict: LedgerDatabase['sync_conflicts'],
): Promise<WholesaleReturnConflictDetails> {
  const number = async (id: string) =>
    (
      await db
        .selectFrom('sales_documents')
        .select('number')
        .where('id', '=', id)
        .executeTakeFirst()
    )?.number ?? id;
  const row = await db
    .selectFrom('ops')
    .select('payload')
    .where('id', '=', conflict.op_id)
    .executeTakeFirst();
  const p = (row ? JSON.parse(row.payload) : {}) as Partial<ReturnPayload>;
  const paidBackUgx = p.cashRefundUgx ?? 0;
  const firstLost = await db
    .selectFrom('sync_conflicts')
    .select('loser_id')
    .where('kind', '=', 'wholesale_return')
    .where('code', '=', conflict.code)
    .where('loser_id', '=', conflict.winner_id)
    .executeTakeFirst();
  return {
    invoiceNumber: await number(conflict.code),
    firstCreditNoteNumber: await number(conflict.winner_id),
    laterCreditNoteNumber: await number(conflict.loser_id),
    paidBackUgx,
    paidBackBy: paidBackUgx > 0 ? (p.refundMethod ?? 'cash') : null,
    notCreditedUgx: (p.lines ?? []).reduce((a, l) => a + l.creditUgx, 0),
    firstCounts: firstLost === undefined,
  };
}

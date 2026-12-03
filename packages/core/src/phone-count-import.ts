import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import type { CommandBus, CommandContext } from './command-bus.js';
import {
  phoneLineIds,
  phoneSectionId,
  type CountFile,
  type ExistingCountLine,
} from './count-transfer.js';
import {
  finishOpeningSection,
  OpeningCountError,
  recordOpeningCount,
  type OpeningCountInput,
} from './opening-count.js';

/**
 * Importing a phone count (P1d). The owner has reviewed the lines (`reviewCountFile`) and accepted
 * some; each becomes an ordinary `opening_stock.counted` op with the phone's `countedAt` (so sales
 * made since are reconciled by exactly the same rules as a count made on this PC) and the counter's
 * name in the payload (so the audit says who counted it).
 *
 * Safe to repeat: ids come from the phone's line id, the section from the file's hash, and the
 * section is finished only when every accepted line is in. A file whose section is finished is
 * refused; one that stopped half way (power cut) resumes where it stopped.
 */

export interface PhoneImportDecision {
  /** Index of the line in the file. */
  index: number;
  /** The product on this computer (an existing one, or one the owner just created for a new item). */
  productId: string;
  /** A unit level of that product. */
  unitLevel: string;
}

export interface PhoneImportResult {
  sectionId: string;
  imported: number;
  /** Lines that were already in from an interrupted earlier try. */
  alreadyThere: number;
  failed: Array<{ index: number; message: string }>;
  /** True when every accepted line is in and the section is closed (the file counts as imported). */
  finished: boolean;
  /** Every ticked line was already in from an earlier file: nothing was added and no section was made. */
  nothingNew?: boolean;
}

/** Was this exact file imported completely? (Its section exists and is finished.) */
export async function isPhoneCountImported(
  db: Kysely<LedgerDatabase>,
  fileHash: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('opening_count_sections')
    .select('finished_at')
    .where('id', '=', phoneSectionId(fileHash))
    .executeTakeFirst();
  return row?.finished_at != null;
}

function sectionLabel(file: Pick<CountFile, 'section' | 'counter'>): string {
  const base = `${file.section.trim() || 'Phone count'} · ${file.counter.trim()}`;
  return base.length > 60 ? `${base.slice(0, 59)}…` : base;
}

export async function importPhoneCount(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  file: CountFile,
  decisions: ReadonlyArray<PhoneImportDecision>,
  ctx: CommandContext,
): Promise<PhoneImportResult> {
  if (await isPhoneCountImported(db, file.contentHash)) {
    throw new OpeningCountError(
      'This phone count was already imported. A file can be imported only once.',
    );
  }
  const seen = new Set<number>();
  for (const d of decisions) {
    if (!Number.isInteger(d.index) || d.index < 0 || d.index >= file.lines.length) {
      throw new OpeningCountError('A chosen line is not in the file');
    }
    if (seen.has(d.index)) throw new OpeningCountError('A line was chosen twice');
    seen.add(d.index);
  }
  if (decisions.length === 0) throw new OpeningCountError('Tick at least one line to import.');

  const nowMs = ctx.nowMs ?? Date.now();
  const sectionId = phoneSectionId(file.contentHash);
  const label = sectionLabel(file);
  const result: PhoneImportResult = {
    sectionId,
    imported: 0,
    alreadyThere: 0,
    failed: [],
    finished: false,
  };
  for (const d of [...decisions].sort((a, b) => a.index - b.index)) {
    const line = file.lines[d.index];
    if (!line) continue;
    const ids = phoneLineIds(line.lineId);
    const there = await db
      .selectFrom('opening_count_entries')
      .select('id')
      .where('id', '=', ids.entryId)
      .executeTakeFirst();
    if (there) {
      result.alreadyThere += 1;
      continue;
    }
    // A phone clock that runs ahead must not swallow sales that are still owed: never later than now.
    const countedAtMs = Math.min(Date.parse(line.countedAt), nowMs);
    const input: OpeningCountInput = {
      sectionId,
      sectionLabel: label,
      productId: d.productId,
      unitLevel: d.unitLevel,
      unitQty: line.unitQty,
      expiryDate: line.expiry,
      batchNo: line.batchNo.trim() || null,
      costPerUnitUgx: line.costPerUnitUgx,
      gtin: line.barcode || null,
      countedAtIso: new Date(countedAtMs).toISOString(),
      counterName: file.counter,
      importFileHash: file.contentHash,
      ids,
    };
    try {
      await recordOpeningCount(bus, db, input, ctx);
      result.imported += 1;
    } catch (err) {
      result.failed.push({
        index: d.index,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const sectionExists = await db
    .selectFrom('opening_count_sections')
    .select('id')
    .where('id', '=', sectionId)
    .executeTakeFirst();
  if (result.failed.length === 0 && sectionExists) {
    await finishOpeningSection(bus, sectionId, ctx);
    result.finished = true;
  } else if (result.failed.length === 0 && result.imported === 0) {
    result.nothingNew = true;
  }
  return result;
}

/** Every counted line still standing (this PC and other phones), for the duplicate check in the review. */
export async function listExistingCountLines(
  db: Kysely<LedgerDatabase>,
): Promise<ExistingCountLine[]> {
  const rows = await db
    .selectFrom('opening_count_entries as e')
    .innerJoin('opening_count_sections as s', 's.id', 'e.section_id')
    .select([
      'e.id',
      'e.product_id',
      'e.expiry_date',
      'e.batch_no',
      'e.unit_level',
      'e.unit_qty',
      's.label',
    ])
    .where('e.status', '=', 'active')
    .execute();
  return rows.map((r) => ({
    entryId: r.id,
    productId: r.product_id,
    expiryDate: r.expiry_date,
    batchNo: r.batch_no,
    unitLevel: r.unit_level,
    unitQty: r.unit_qty,
    sectionLabel: r.label,
  }));
}

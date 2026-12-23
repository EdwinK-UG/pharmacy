import { z } from 'zod';
import { sha256Hex } from './hash-chain.js';
import { hasExpiry, NO_EXPIRY_DATE } from './product-kind.js';

/**
 * Counting with phones (P1d, docs/adr/019-phone-count.md).
 *
 * Two files travel between the computer and the phones, by WhatsApp, Bluetooth, a cable or a nearby
 * share. Both are plain JSON with a version and a content hash:
 *
 *  - the COUNT PACK goes computer -> phone: the product list a phone needs to recognise a barcode
 *    (names, barcodes, pack units). No prices, no sales, no customers, no stock quantities.
 *  - the COUNT FILE goes phone -> computer: what one counter counted in one section.
 *
 * The hash covers the whole file apart from the hash itself. It catches a file that was cut short,
 * edited or corrupted on the way, and it names the file so the same one is never imported twice.
 * It is NOT a signature: anyone can make a file with a correct hash, which is why the computer shows
 * every line for the owner to accept before anything is written.
 *
 * Everything here is pure (no database, no screen): the phone app and the desktop import share it.
 */

export const COUNT_PACK_FORMAT = 'dawatill.count-pack';
export const COUNT_FILE_FORMAT = 'dawatill.count-file';
/** The newest layout this build writes and reads. A file with a higher number is refused with a plain message. */
export const COUNT_TRANSFER_VERSION = 1;

const MAX_PACK_PRODUCTS = 60_000;
const MAX_FILE_LINES = 20_000;
const MAX_QTY = 999_999_999;

/** The two units a phone can count a NEW item in (it has no product record to take units from). */
export const NEW_ITEM_UNITS = ['pack', 'piece'] as const;
export type NewItemUnit = (typeof NEW_ITEM_UNITS)[number];

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, 'The content hash is missing or malformed');
const isoUtc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/, 'Not a UTC date and time');
const idString = z
  .string()
  .min(6)
  .max(80)
  .regex(/^[A-Za-z0-9_-]+$/);

function isRealIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const expiryDate = z.string().refine(isRealIsoDate, 'Not a real expiry date');

const PackUnitSchema = z.object({
  level: z.string().min(1).max(40),
  name: z.string().max(60),
  baseQty: z.number().int().positive().max(MAX_QTY),
});

const PackProductSchema = z.object({
  // Earlier packs remain readable. The generic lets a counter speak an ingredient
  // even when a pharmacy stocks several differently branded products.
  genericName: z.string().max(250).optional(),
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(160),
  strength: z.string().max(60),
  form: z.string().max(60),
  /** `medicine`, or a non-medicine kind (which may have no expiry date). */
  kind: z.string().max(30),
  barcodes: z.array(z.string().min(1).max(40)).max(20),
  units: z.array(PackUnitSchema).min(1).max(8),
});

const PackBodySchema = z.object({
  format: z.literal(COUNT_PACK_FORMAT),
  version: z.number().int().positive(),
  packId: idString,
  createdAt: isoUtc,
  products: z.array(PackProductSchema).max(MAX_PACK_PRODUCTS),
});

const LineSchema = z
  .object({
    /** Unique across every phone and every export of the same line, so a line is never imported twice. */
    lineId: idString,
    countedAt: isoUtc,
    /** The scanned or typed barcode ("" when the item has none). */
    barcode: z.string().max(40),
    /** A product from the count pack. */
    productId: z.string().min(1).max(100).optional(),
    /** An item the phone did not know: what the counter typed. */
    newItem: z
      .object({
        name: z.string().trim().min(2).max(160),
        strength: z.string().trim().max(60).optional(),
        form: z.string().trim().max(60).optional(),
        /** From the NDA dictionary suggestion, when the counter picked one. */
        ndaNo: z.string().trim().max(60).optional(),
      })
      .optional(),
    unitLevel: z.string().min(1).max(40),
    unitQty: z.number().int().positive().max(MAX_QTY),
    expiry: expiryDate,
    /** "" when the pack has no batch number (the computer makes an automatic one). */
    batchNo: z.string().max(60),
    costPerUnitUgx: z.number().int().nonnegative().max(1_000_000_000_000).nullable(),
  })
  .superRefine((l, ctx) => {
    if ((l.productId === undefined) === (l.newItem === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'A line is either a known product or a new item' });
    }
    if (l.newItem && !(NEW_ITEM_UNITS as readonly string[]).includes(l.unitLevel)) {
      ctx.addIssue({ code: 'custom', message: 'A new item is counted in packs or pieces' });
    }
  });

const FileBodySchema = z.object({
  format: z.literal(COUNT_FILE_FORMAT),
  version: z.number().int().positive(),
  fileId: idString,
  /** The pack this phone counted against, if it had one. */
  packId: idString.nullable(),
  /** When that pack was made on the computer (the computer's clock); lets the review spot a phone clock set in the past. */
  packCreatedAt: isoUtc.nullable(),
  counter: z.string().trim().min(1).max(60),
  section: z.string().trim().max(60),
  startedAt: isoUtc,
  exportedAt: isoUtc,
  lines: z.array(LineSchema).max(MAX_FILE_LINES),
});

export type CountPackProduct = z.infer<typeof PackProductSchema>;
export type CountPackBody = z.infer<typeof PackBodySchema>;
export type CountPack = CountPackBody & { contentHash: string };
export type CountLine = z.infer<typeof LineSchema>;
export type CountFileBody = z.infer<typeof FileBodySchema>;
export type CountFile = CountFileBody & { contentHash: string };

// ---------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------

/** JSON with every object's keys sorted, so the same content always gives the same text. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

async function hashBody(body: unknown): Promise<string> {
  return sha256Hex(stableStringify(body));
}

// ---------------------------------------------------------------------------------------------
// Building and reading the count pack
// ---------------------------------------------------------------------------------------------

export interface BuildPackInput {
  packId: string;
  createdAt: string;
  products: ReadonlyArray<CountPackProduct>;
}

export async function buildCountPack(input: BuildPackInput): Promise<CountPack> {
  // A fixed order, so the same catalogue always gives the same file.
  const products = [...input.products]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.genericName ? { genericName: p.genericName } : {}),
      strength: p.strength,
      form: p.form,
      kind: p.kind,
      barcodes: [...p.barcodes],
      units: p.units.map((u) => ({ level: u.level, name: u.name, baseQty: u.baseQty })),
    }));
  const body: CountPackBody = {
    format: COUNT_PACK_FORMAT,
    version: COUNT_TRANSFER_VERSION,
    packId: input.packId,
    createdAt: input.createdAt,
    products,
  };
  PackBodySchema.parse(body);
  return { ...body, contentHash: await hashBody(body) };
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function describeZod(err: z.ZodError): string {
  const first = err.issues[0];
  if (!first) return 'The file is not a valid count file.';
  const where = first.path.length > 0 ? ` (${first.path.join(' › ')})` : '';
  return `${first.message}${where}`;
}

async function parseTransfer<B extends { version: number }>(
  text: string,
  format: string,
  what: string,
  schema: z.ZodType<B>,
): Promise<ParseResult<B & { contentHash: string }>> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: `That is not a ${what} (the file could not be read).` };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `That is not a ${what}.` };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['format'] !== format) {
    return {
      ok: false,
      error:
        format === COUNT_PACK_FORMAT && obj['format'] === COUNT_FILE_FORMAT
          ? 'That is a phone count file, not a count pack. Open the count pack the computer made.'
          : format === COUNT_FILE_FORMAT && obj['format'] === COUNT_PACK_FORMAT
            ? 'That is a count pack, not a phone count. Open the file a phone sent with “Send count”.'
            : `That is not a ${what}.`,
    };
  }
  const version = obj['version'];
  if (typeof version === 'number' && version > COUNT_TRANSFER_VERSION) {
    return {
      ok: false,
      error: `This ${what} was made by a newer DawaTill (file version ${String(version)}). Update this DawaTill, then open it again.`,
    };
  }
  const { contentHash, ...body } = obj;
  const hashOk = hex64.safeParse(contentHash);
  if (!hashOk.success) {
    return { ok: false, error: `This ${what} has no content hash: it is damaged or incomplete.` };
  }
  if ((await hashBody(body)) !== hashOk.data) {
    return {
      ok: false,
      error: `This ${what} does not match its content hash. It was cut short, changed or damaged on the way: send it again.`,
    };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, error: `This ${what} is not valid: ${describeZod(parsed.error)}.` };
  }
  return { ok: true, value: { ...parsed.data, contentHash: hashOk.data } };
}

export function parseCountPack(text: string): Promise<ParseResult<CountPack>> {
  return parseTransfer(text, COUNT_PACK_FORMAT, 'count pack', PackBodySchema);
}

export function parseCountFile(text: string): Promise<ParseResult<CountFile>> {
  return parseTransfer(text, COUNT_FILE_FORMAT, 'phone count', FileBodySchema);
}

// ---------------------------------------------------------------------------------------------
// Building the count file (phone side)
// ---------------------------------------------------------------------------------------------

export interface BuildFileInput {
  fileId: string;
  packId: string | null;
  packCreatedAt: string | null;
  counter: string;
  section: string;
  startedAt: string;
  exportedAt: string;
  lines: ReadonlyArray<CountLine>;
}

export async function buildCountFile(input: BuildFileInput): Promise<CountFile> {
  const body: CountFileBody = {
    format: COUNT_FILE_FORMAT,
    version: COUNT_TRANSFER_VERSION,
    fileId: input.fileId,
    packId: input.packId,
    packCreatedAt: input.packCreatedAt,
    counter: input.counter.trim(),
    section: input.section.trim(),
    startedAt: input.startedAt,
    exportedAt: input.exportedAt,
    lines: [...input.lines].sort(
      (a, b) => a.countedAt.localeCompare(b.countedAt) || a.lineId.localeCompare(b.lineId),
    ),
  };
  // The phone builds lines from its own screen; make sure what leaves the phone is valid.
  FileBodySchema.parse(body);
  return { ...body, contentHash: await hashBody(body) };
}

/** A safe file name for a download or a share: `count-<section>-<counter>-<date>.dawacount.json`. */
export function countFileName(
  file: Pick<CountFileBody, 'section' | 'counter' | 'exportedAt'>,
): string {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
  const parts = ['count', slug(file.section), slug(file.counter), file.exportedAt.slice(0, 10)];
  return `${parts.filter(Boolean).join('-')}.dawacount.json`;
}

// ---------------------------------------------------------------------------------------------
// Ids that make an import safe to repeat
// ---------------------------------------------------------------------------------------------

/** The ledger ids a phone line gets. They depend only on the line, so a line imported twice is the same line. */
export function phoneLineIds(lineId: string): {
  entryId: string;
  batchId: string;
  movementId: string;
} {
  return {
    entryId: `oc-ph-${lineId}`,
    batchId: `batch-ph-${lineId}`,
    movementId: `mov-ocph-${lineId}`,
  };
}

/** The section a whole file is imported into. It depends on the file's hash, so the file is recognised again. */
export function phoneSectionId(fileHash: string): string {
  return `sec-ph-${fileHash.slice(0, 32)}`;
}

// ---------------------------------------------------------------------------------------------
// Reviewing a phone count on the computer
// ---------------------------------------------------------------------------------------------

export interface ReviewProduct {
  id: string;
  name: string;
  active: boolean;
  units: ReadonlyArray<{ level: string; name: string; baseQty: number }>;
}

/** An active line already counted on this computer (or imported from another phone). */
export interface ExistingCountLine {
  entryId: string;
  productId: string;
  expiryDate: string;
  batchNo: string;
  unitLevel: string;
  unitQty: number;
  sectionLabel: string | null;
}

export interface ReviewContext {
  products: ReadonlyMap<string, ReviewProduct>;
  barcodeToProductId: ReadonlyMap<string, string>;
  existing: ReadonlyArray<ExistingCountLine>;
  nowMs: number;
  /** Today in Kampala, `YYYY-MM-DD`: an expiry before it is "expired". */
  todayIso: string;
  /** Lines the owner pointed at a product by hand (a new item whose product was just created), by line id. */
  forcedProductByLine?: ReadonlyMap<string, string>;
  /** `receiving.autoBatchId`: when off, a line with no batch number cannot be imported (default true). */
  autoBatchAllowed?: boolean;
}

export type ReviewFlag =
  | 'new_item'
  | 'expired'
  | 'exact_duplicate'
  | 'also_counted'
  | 'repeat_in_file'
  | 'already_imported'
  | 'future_time'
  | 'unit_unknown'
  | 'product_off'
  | 'past_time'
  | 'changed_after_import'
  | 'batch_needed';

export interface ReviewRow {
  index: number;
  line: CountLine;
  /** The product on this computer; null for a new item that has not been created yet. */
  productId: string | null;
  matchedBy: 'product' | 'barcode' | null;
  /** The unit on this computer's product the quantity is in; null if it cannot be resolved. */
  unitLevel: string | null;
  flags: ReviewFlag[];
  /** Plain words for the "also counted" flags, e.g. `3 box in Shelf A`. */
  alsoCounted: string[];
  /** Ticked when the review opens. */
  defaultAccept: boolean;
}

const norm = (s: string) => s.trim().toLowerCase();

/** The unit a phone line's quantity is in, on this computer's product (null when the product has no such unit). */
export function resolveUnit(
  product: ReviewProduct,
  line: Pick<CountLine, 'unitLevel' | 'productId'>,
  isNewItem: boolean,
): string | null {
  const exact = product.units.find((u) => u.level === line.unitLevel);
  if (exact && !isNewItem) return exact.level;
  if (!isNewItem) return null;
  // A new item counted in "pack" means the biggest unit the owner gave it; "piece", the smallest.
  const sorted = [...product.units].sort((a, b) => b.baseQty - a.baseQty);
  const pick = line.unitLevel === 'piece' ? sorted[sorted.length - 1] : sorted[0];
  return pick?.level ?? null;
}

export function reviewCountFile(file: CountFile, ctx: ReviewContext): ReviewRow[] {
  const importedIds = new Set(ctx.existing.map((e) => e.entryId));
  const seen = new Map<string, number>();
  const rows: ReviewRow[] = [];
  for (const [index, line] of file.lines.entries()) {
    const flags: ReviewFlag[] = [];
    let productId: string | null = null;
    let matchedBy: ReviewRow['matchedBy'] = null;
    const forced = ctx.forcedProductByLine?.get(line.lineId);
    if (forced && ctx.products.has(forced)) {
      productId = forced;
      matchedBy = 'product';
    } else if (line.productId && ctx.products.has(line.productId)) {
      productId = line.productId;
      matchedBy = 'product';
    } else {
      const byCode = line.barcode ? ctx.barcodeToProductId.get(line.barcode) : undefined;
      if (byCode && ctx.products.has(byCode)) {
        productId = byCode;
        matchedBy = 'barcode';
      }
    }
    const product = productId ? ctx.products.get(productId) : undefined;
    let unitLevel: string | null = null;
    if (!product) {
      flags.push('new_item');
    } else {
      if (!product.active) flags.push('product_off');
      // A line that came from the pack counted in that pack's own unit level; a barcode match of a
      // "new item" line is counted in pack/piece. If the product was matched by barcode from a
      // known-product line (the product id is gone), the level may still fit by name.
      unitLevel = resolveUnit(product, line, line.newItem !== undefined || forced !== undefined);
      if (!unitLevel) flags.push('unit_unknown');
    }
    if (line.expiry !== NO_EXPIRY_DATE && hasExpiry(line.expiry) && line.expiry < ctx.todayIso) {
      flags.push('expired');
    }
    if (Date.parse(line.countedAt) > ctx.nowMs + 5 * 60_000) flags.push('future_time');
    const myEntryId = phoneLineIds(line.lineId).entryId;
    const alsoCounted: string[] = [];
    if (importedIds.has(myEntryId)) {
      flags.push('already_imported');
      const was = ctx.existing.find((e) => e.entryId === myEntryId);
      if (was) {
        const changed =
          was.unitQty !== line.unitQty ||
          was.expiryDate !== line.expiry ||
          (line.batchNo.trim() !== '' && norm(was.batchNo) !== norm(line.batchNo)) ||
          (unitLevel !== null && was.unitLevel !== unitLevel);
        if (changed) {
          flags.push('changed_after_import');
          alsoCounted.push(
            `imported as ${String(was.unitQty)} ${was.unitLevel}, exp ${was.expiryDate}, batch ${was.batchNo}; the phone now says ${String(line.unitQty)} ${line.unitLevel}, exp ${line.expiry}${line.batchNo ? `, batch ${line.batchNo}` : ''}`,
          );
        }
      }
    }
    // A count dated before the pack was made on the computer: the phone's clock is set in the past.
    if (
      file.packCreatedAt &&
      Date.parse(line.countedAt) < Date.parse(file.packCreatedAt) - 5 * 60_000
    ) {
      flags.push('past_time');
    }
    if (ctx.autoBatchAllowed === false && line.batchNo.trim() === '') flags.push('batch_needed');

    let exact = false;
    if (productId) {
      for (const e of ctx.existing) {
        if (e.productId !== productId) continue;
        if (e.entryId === phoneLineIds(line.lineId).entryId) continue;
        const sameDetails =
          e.expiryDate === line.expiry &&
          norm(e.batchNo) === norm(line.batchNo) &&
          line.batchNo.trim() !== '' &&
          unitLevel === e.unitLevel &&
          e.unitQty === line.unitQty;
        const sameNoBatch =
          line.batchNo.trim() === '' &&
          e.expiryDate === line.expiry &&
          unitLevel === e.unitLevel &&
          e.unitQty === line.unitQty;
        if (sameDetails || sameNoBatch) exact = true;
        alsoCounted.push(
          `${String(e.unitQty)} ${e.unitLevel}${e.sectionLabel ? ` in ${e.sectionLabel}` : ''}`,
        );
      }
      if (exact) flags.push('exact_duplicate');
      else if (alsoCounted.length > 0) flags.push('also_counted');
      // The same product, expiry and batch twice in this file: a double scan on the phone.
      const key = `${productId}|${line.expiry}|${norm(line.batchNo)}`;
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      if (n > 0) flags.push('repeat_in_file');
    }
    const blocking: ReviewFlag[] = [
      'new_item',
      'exact_duplicate',
      'already_imported',
      'unit_unknown',
      'product_off',
      'repeat_in_file',
      'past_time',
      'batch_needed',
    ];
    rows.push({
      index,
      line,
      productId,
      matchedBy,
      unitLevel,
      flags,
      alsoCounted,
      defaultAccept: !flags.some((f) => blocking.includes(f)),
    });
  }
  return rows;
}

export const REVIEW_FLAG_TEXT: Record<ReviewFlag, string> = {
  new_item: 'New item: create the product first',
  expired: 'Expired: counted, but blocked from sale',
  exact_duplicate: 'Same product, expiry, batch and quantity already counted',
  also_counted: 'This product is already counted elsewhere',
  repeat_in_file: 'Appears twice in this phone count',
  already_imported: 'Already imported from an earlier file',
  future_time: "The phone's clock was ahead: counted as of now",
  unit_unknown: 'This product has no such unit: pick one',
  product_off: 'This product is switched off',
  past_time:
    "Counted before the count pack was made: the phone's clock may be set in the past. Sales since then could be taken off twice",
  changed_after_import:
    'Changed on the phone after it was imported. Correct it with a stock adjustment',
  batch_needed: 'Type the batch number: automatic batch ids are switched off (Settings, Receiving)',
};

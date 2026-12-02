import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import type { CommandBus, CommandContext } from './command-bus.js';
import { generateUlid } from './ulid.js';

/**
 * In-store barcodes (P1). A product with no barcode on its pack gets an internal EAN-13 in the GS1
 * "restricted circulation" range (prefixes 20 to 29), which GS1 reserves for a shop's own use and
 * never assigns to a manufacturer, so it cannot collide with a real product's code. The code is a
 * normal EAN-13 (printable and scannable like any other); only the prefix tells it is ours.
 */

/** EAN-13 check digit for the first 12 digits. */
export function ean13CheckDigit(first12: string): number {
  if (!/^\d{12}$/.test(first12)) throw new Error('An EAN-13 body is exactly 12 digits');
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const d = first12.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? d : d * 3;
  }
  return (10 - (sum % 10)) % 10;
}

/** True for a well-formed EAN-13 (13 digits, correct check digit). */
export function isValidEan13(code: string): boolean {
  return /^\d{13}$/.test(code) && ean13CheckDigit(code.slice(0, 12)) === code.charCodeAt(12) - 48;
}

/** True for a valid EAN-13 in the restricted-circulation range (20 to 29): one of ours. */
export function isInternalBarcode(code: string): boolean {
  return isValidEan13(code) && /^2\d/.test(code);
}

/** Source of 10 payload digits; injectable so tests are deterministic. */
export type DigitSource = (count: number) => string;

export const cryptoDigits: DigitSource = (count) => {
  const bytes = new Uint32Array(count);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => String(b % 10)).join('');
};

/** One internal code: `2` + a second prefix digit (0 to 9) + 10 payload digits + check digit. */
export function makeInternalEan13(digits: DigitSource = cryptoDigits): string {
  const body = `2${digits(11)}`;
  if (!/^\d{12}$/.test(body)) throw new Error('Digit source must give decimal digits');
  return `${body}${String(ean13CheckDigit(body))}`;
}

/**
 * A code nobody uses yet. Random 11-digit payloads leave about 10^11 codes per second digit, so a
 * clash is a one-in-billions event, but two tills can create codes offline at the same time: the
 * check against this till's data plus the ledger's unique `code` column are the safeguard, and a
 * clash on sync is far less likely than a mistyped barcode.
 */
export async function uniqueInternalBarcode(
  isTaken: (code: string) => Promise<boolean>,
  digits: DigitSource = cryptoDigits,
  maxTries = 20,
): Promise<string> {
  for (let i = 0; i < maxTries; i += 1) {
    const code = makeInternalEan13(digits);
    if (!(await isTaken(code))) return code;
  }
  throw new Error('Could not find a free internal barcode; try again');
}

export interface BarcodelessProduct {
  id: string;
  brandName: string;
  /** The unit the code goes on: the largest pack. */
  unitLevel: string;
}

/**
 * Active products that have no barcode at all (neither a `product_barcodes` row nor a unit
 * barcode), with the unit level to attach one to (their largest unit).
 */
export async function productsWithoutBarcode(
  db: Kysely<LedgerDatabase>,
  limit = 100_000,
): Promise<BarcodelessProduct[]> {
  const products = await db
    .selectFrom('products')
    .select(['id', 'brand_name'])
    .where('active', '=', 1)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom('product_barcodes').select('id').whereRef('product_id', '=', 'products.id'),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('product_units')
            .select('level')
            .whereRef('product_id', '=', 'products.id')
            .where('barcode', 'is not', null)
            .where('barcode', '!=', ''),
        ),
      ),
    )
    .orderBy('brand_name', 'asc')
    .orderBy('id', 'asc')
    .limit(limit)
    .execute();
  if (products.length === 0) return [];
  const units = await db
    .selectFrom('product_units')
    .select(['product_id', 'level', 'base_qty'])
    .execute();
  const best = new Map<string, { level: string; baseQty: number }>();
  for (const u of units) {
    const cur = best.get(u.product_id);
    if (!cur || u.base_qty > cur.baseQty)
      best.set(u.product_id, { level: u.level, baseQty: u.base_qty });
  }
  const out: BarcodelessProduct[] = [];
  for (const p of products) {
    const unit = best.get(p.id);
    if (unit) out.push({ id: p.id, brandName: p.brand_name, unitLevel: unit.level });
  }
  return out;
}

async function barcodeTaken(db: Kysely<LedgerDatabase>, code: string): Promise<boolean> {
  const a = await db
    .selectFrom('product_barcodes')
    .select('id')
    .where('code', '=', code)
    .executeTakeFirst();
  if (a) return true;
  const b = await db
    .selectFrom('product_units')
    .select('level')
    .where('barcode', '=', code)
    .executeTakeFirst();
  return Boolean(b);
}

export interface AssignOptions {
  digits?: DigitSource;
  /** Called after each product (for a progress bar). */
  onProgress?: (done: number, total: number) => void;
}

/** Gives ONE product an internal barcode on `unitLevel`. Returns the code. */
export async function assignInternalBarcode(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  product: { id: string; unitLevel: string },
  ctx: CommandContext,
  options: AssignOptions = {},
): Promise<string> {
  const code = await uniqueInternalBarcode((c) => barcodeTaken(db, c), options.digits);
  await bus.dispatch(
    {
      type: 'product_barcode.upserted',
      payload: {
        barcodeId: `bc-${generateUlid(ctx.nowMs)}`,
        productId: product.id,
        code,
        symbology: 'EAN13',
        unitLevel: product.unitLevel,
      },
    },
    ctx,
  );
  return code;
}

/**
 * Gives every product without a barcode an internal one. Safe to repeat or resume: a product that
 * already has a code is not in the list the next time. Returns the codes assigned.
 */
export async function assignInternalBarcodesToAll(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  ctx: CommandContext,
  options: AssignOptions = {},
): Promise<Array<{ productId: string; code: string }>> {
  const todo = await productsWithoutBarcode(db);
  const out: Array<{ productId: string; code: string }> = [];
  for (const [i, p] of todo.entries()) {
    const code = await assignInternalBarcode(
      bus,
      db,
      p,
      { ...ctx, nowMs: (ctx.nowMs ?? Date.now()) + i },
      options,
    );
    out.push({ productId: p.id, code });
    options.onProgress?.(i + 1, todo.length);
  }
  return out;
}

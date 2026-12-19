import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_DRAFT_CART_ID,
  decodeActiveDraft,
  encodeActiveDraft,
  loadDraftToRestore,
  trackSaleInFlight,
  writeActiveDraft,
} from './active-draft.js';

/** Review R3-M1: a paid cart must never come back on the Sell screen. */

interface Line {
  lineKey: string;
  qty: number;
}
const LINES: Line[] = [
  { lineKey: 'l1', qty: 2 },
  { lineKey: 'l2', qty: 1 },
];

const dbs: Array<ReturnType<typeof createDawaDb<LedgerDatabase>>> = [];
afterEach(async () => {
  while (dbs.length) await dbs.pop()?.destroy();
});

async function ledger() {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  return db;
}

/** The sales row the command bus projects (only its id and number matter here). */
async function recordSale(db: Awaited<ReturnType<typeof ledger>>, id: string, number: string) {
  await db
    .insertInto('sales')
    .values({
      id,
      number,
      branch_id: 'br-main',
      device_id: 'dev-test',
      cashier_id: 'usr-test',
      customer_id: null,
      channel: 'retail',
      status: 'completed',
      subtotal: 2500,
      discount: 0,
      tax: 0,
      total: 2500,
      rounding: 0,
      created_at: '2026-12-10T08:00:00.000Z',
      shift_id: null,
      efris_fdn: null,
    })
    .execute();
}

const savedRow = (db: Awaited<ReturnType<typeof ledger>>) =>
  db
    .selectFrom('parked_carts')
    .select('payload_json')
    .where('id', '=', ACTIVE_DRAFT_CART_ID)
    .executeTakeFirst();

describe('the saved cart format', () => {
  it('round-trips the lines and the sale being made from them', () => {
    expect(decodeActiveDraft(encodeActiveDraft(LINES, 'sale-1'))).toEqual({
      lines: LINES,
      saleId: 'sale-1',
    });
    expect(decodeActiveDraft(encodeActiveDraft(LINES, null))).toEqual({
      lines: LINES,
      saleId: null,
    });
  });

  it('still reads the bare array older versions saved, and refuses garbage', () => {
    expect(decodeActiveDraft(JSON.stringify(LINES))).toEqual({ lines: LINES, saleId: null });
    expect(decodeActiveDraft('{oops')).toBeNull();
    expect(decodeActiveDraft('{"saleId":"sale-1"}')).toBeNull();
    expect(decodeActiveDraft('42')).toBeNull();
  });
});

describe('loadDraftToRestore', () => {
  it('restores a cart that was being built (no sale started)', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, null);
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'restore', lines: LINES });
  });

  it('restores a cart whose sale never got written (refused, cancelled, or a crash before it)', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, 'sale-never-written');
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'restore', lines: LINES });
  });

  it('drops a cart that was already sold, and deletes its row', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, 'sale-paid');
    // The sale is committed, then the app dies (or the delete fails) before the row is cleared.
    await recordSale(db, 'sale-paid', 'RCP-0001');
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'sold', receiptNumber: 'RCP-0001' });
    expect(await savedRow(db)).toBeUndefined();
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'none' });
  });

  it('reads the row at restore time: a cart cleared after the screen opened is not restored', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, null);
    await writeActiveDraft(db, 'dev-test', [], null);
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'none' });
  });

  it('waits for a sale still being written in this tab, then drops its cart', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, 'sale-in-flight');
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => {
      commit = resolve;
    });
    void trackSaleInFlight(
      'sale-in-flight',
      committed.then(() => recordSale(db, 'sale-in-flight', 'RCP-0002')),
    );
    const decision = loadDraftToRestore(db);
    commit();
    expect(await decision).toEqual({ kind: 'sold', receiptNumber: 'RCP-0002' });
  });

  it('restores the cart when the sale being written is refused', async () => {
    const db = await ledger();
    await writeActiveDraft(db, 'dev-test', LINES, 'sale-refused');
    const refused = Promise.reject(new Error('Blocked sale'));
    void trackSaleInFlight('sale-refused', refused).catch(() => undefined);
    expect(await loadDraftToRestore(db)).toEqual({ kind: 'restore', lines: LINES });
  });
});

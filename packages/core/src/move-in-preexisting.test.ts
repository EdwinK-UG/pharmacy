import {
  sql,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { moveInSectionIdFromHash, planMoveIn, type MoveInPlanInput } from './move-in.js';
import { addProduct, setupHarness } from './test-harness.js';

/**
 * T27 R1-P10: the move-in plan reads stock already in DawaTill as one SUM per product, not every
 * stock movement. Which movements count must not change: everything except this import's own
 * opening counts, with NULL ref_type / ref_id counted (as the old row-by-row code did).
 * Synthetic data only.
 */
const FILE_HASH = 'c'.repeat(64);
const AS_OF = '2026-12-01T15:30:00.000Z';
const NOW = Date.parse('2026-12-01T18:00:00.000Z');

describe('stock already in DawaTill, as the move-in plan sees it (R1-P10)', () => {
  it('counts every movement except this import section’s own opening counts', async () => {
    const h = await setupHarness();
    const section = moveInSectionIdFromHash(FILE_HASH);
    const cases: Array<[string, Array<[number, string | null, string | null]>, boolean]> = [
      // product, its movements [qty, ref_type, ref_id], already has stock?
      ['p-grn', [[10, 'grn', 'g-1']], true],
      ['p-mine', [[10, 'opening_count', section]], false],
      ['p-other-opening', [[5, 'opening_count', 'other-section']], true],
      [
        'p-net-zero',
        [
          [5, 'grn', 'g-2'],
          [-5, 'sale', 's-1'],
        ],
        false,
      ],
      ['p-null-type', [[3, null, null]], true],
      ['p-null-ref', [[4, 'opening_count', null]], true],
      [
        'p-mine-plus-grn',
        [
          [10, 'opening_count', section],
          [2, 'grn', 'g-3'],
        ],
        true,
      ],
      ['p-none', [], false],
    ];
    let n = 0;
    for (const [pid, moves] of cases) {
      await addProduct(h, pid);
      for (const [qty, refType, refId] of moves) {
        n += 1;
        await sql`
          INSERT INTO stock_movements (id, op_id, batch_id, product_id, qty_base, type, ref_type, ref_id)
          VALUES (${`mv-${String(n)}`}, ${`op-${String(n)}`}, ${`b-${pid}`}, ${pid}, ${qty}, 'adjust', ${refType}, ${refId})
        `.execute(h.db);
      }
    }
    const lots: MoveInPlanInput['lots'] = cases.map(([pid]) => ({
      lotKey: `lot-${pid}`,
      productId: pid,
      batchNo: `B-${pid}`,
      expiryDate: '2028-06-30',
      quantity: 7,
      costPerBaseUnitUgx: 100,
    }));
    const plan = await planMoveIn(
      { fileSha256: FILE_HASH, asOf: AS_OF, products: [], lots, suppliers: [] },
      { branchId: h.ctx().branchId, nowMs: NOW },
      h.db,
    );
    const skipped = new Set(
      plan.skipped
        .filter((s) => s.step === 'opening_stock' && s.reason.startsWith('Already has stock'))
        .map((s) => s.refKey),
    );
    for (const [pid, , already] of cases) {
      expect(skipped.has(`lot-${pid}`), pid).toBe(already);
    }
  });

  it('reads one row per product, not every movement (PR #193 review)', async () => {
    const h = await setupHarness();
    // 20,000 synthetic movements over 500 products, written straight to the table.
    await sql`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 19999)
      INSERT INTO stock_movements (id, op_id, batch_id, product_id, qty_base, type, ref_type, ref_id)
      SELECT 'mv-' || i, 'op-' || i, 'b-' || (i % 500), 'p-' || (i % 500), 1, 'adjust', 'grn',
        'g-' || i
      FROM n
    `.execute(h.db);
    /** Counts every row any query gives back to the planner. */
    let rowsRead = 0;
    const counting: KyselyPlugin = {
      transformQuery: (args: PluginTransformQueryArgs): RootOperationNode => args.node,
      transformResult: (args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> => {
        rowsRead += args.result.rows.length;
        return Promise.resolve(args.result);
      },
    };
    const lots: MoveInPlanInput['lots'] = [
      {
        lotKey: 'lot-p-1',
        productId: 'p-1',
        batchNo: 'B-1',
        expiryDate: '2028-06-30',
        quantity: 7,
        costPerBaseUnitUgx: 100,
      },
    ];
    await planMoveIn(
      { fileSha256: FILE_HASH, asOf: AS_OF, products: [], lots, suppliers: [] },
      { branchId: h.ctx().branchId, nowMs: NOW },
      h.db.withPlugin(counting),
    );
    // 500 sums plus the small tables; reading every movement would be 20,000 rows.
    expect(rowsRead).toBeGreaterThanOrEqual(500);
    expect(rowsRead).toBeLessThan(2_000);
  });
});

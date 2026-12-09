import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CommandBus,
  planMoveIn,
  rebuildProjections,
  runMoveIn,
  type CommandContext,
  type ExportMetadata,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { cleanMoveInBundle, readLayoutASqlDump } from '@dawa/ingest';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyGuardRefusals,
  buildMoveInPlanInput,
  canProceedPastBackupGate,
  createInitialReviewState,
  evaluateReview,
  hasRecentFileBackup,
  loadSavedColumnMapping,
  saveColumnMapping,
  setIncludeInactiveProducts,
  untickNeedsAttentionGroup,
} from './model.js';
import { buildMoveInReportDocument, buildMoveInReportXlsx } from './report.js';

const REPO_ROOT = resolve(__dirname, '../../../..');
const SMALL_SQL_PATH = resolve(
  REPO_ROOT,
  'packages/ingest/test-fixtures/legacy/synthetic-layout-a-small.sql',
);

async function openTestLedger() {
  const exec = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(exec);
  await runLedgerMigrations(db, {
    rebuild: async (d) => void (await rebuildProjections(d)),
  });
  const bus = await CommandBus.open(db, 'dev-test-web', 'unenforced');
  const ctx: CommandContext = {
    tenantId: 'ten-local',
    branchId: 'br-main',
    actorUserId: 'usr-owner',
    deviceId: 'dev-test-web',
    nowMs: Date.parse('2026-12-02T10:00:00.000Z'),
  };
  return { db, bus, ctx };
}

describe('Move-In access & backup gates', () => {
  it('detects whether a file backup was made within the last hour', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    expect(hasRecentFileBackup('2026-06-01T11:30:00.000Z', now)).toBe(true);
    expect(hasRecentFileBackup('2026-06-01T11:00:00.000Z', now)).toBe(true);
    expect(hasRecentFileBackup('2026-06-01T10:59:59.000Z', now)).toBe(false);
    expect(hasRecentFileBackup(null, now)).toBe(false);
  });

  it('requires owner + settings.manage, and recent backup on real licence only', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    // Non-owner blocked even on test build
    expect(
      canProceedPastBackupGate({
        isOwner: false,
        canManageSettings: true,
        isTestBuild: true,
        lastFileBackupAt: '2026-06-01T11:55:00.000Z',
        backedUpNow: true,
        nowMs: now,
      }),
    ).toBe(false);

    // Owner without settings.manage blocked
    expect(
      canProceedPastBackupGate({
        isOwner: true,
        canManageSettings: false,
        isTestBuild: true,
        lastFileBackupAt: '2026-06-01T11:55:00.000Z',
        backedUpNow: true,
        nowMs: now,
      }),
    ).toBe(false);

    // Real licence without recent backup blocked
    expect(
      canProceedPastBackupGate({
        isOwner: true,
        canManageSettings: true,
        isTestBuild: false,
        lastFileBackupAt: '2026-06-01T09:00:00.000Z',
        backedUpNow: false,
        nowMs: now,
      }),
    ).toBe(false);

    // Real licence with backup within 1 hour allowed
    expect(
      canProceedPastBackupGate({
        isOwner: true,
        canManageSettings: true,
        isTestBuild: false,
        lastFileBackupAt: '2026-06-01T11:20:00.000Z',
        backedUpNow: false,
        nowMs: now,
      }),
    ).toBe(true);

    // TEST licence without backup still allowed (advisory only)
    expect(
      canProceedPastBackupGate({
        isOwner: true,
        canManageSettings: true,
        isTestBuild: true,
        lastFileBackupAt: null,
        backedUpNow: false,
        nowMs: now,
      }),
    ).toBe(true);
  });
});

describe('Move-In local column-mapping memory', () => {
  it('remembers column indices per header signature and stores zero row data', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const headers = ['Item Name', 'Retail UGX', 'Qty'];
    const map = {
      productName: 0,
      genericName: null,
      strength: null,
      formOrType: null,
      kind: null,
      sellingUnit: null,
      sellPrice: 1,
      wholesalePrice: null,
      barcode: null,
      shelf: null,
      batchNo: null,
      expiryDate: null,
      quantity: 2,
      costPrice: null,
      supplier: null,
    };

    saveColumnMapping(headers, map, storage);
    expect(loadSavedColumnMapping(['item name', 'RETAIL UGX', 'qty'], storage)).toEqual(map);
    expect(loadSavedColumnMapping(['Other', 'Headers'], storage)).toBeNull();
  });
});

describe('Move-In review model, blocking rules & count parity', () => {
  it('review counts equal planned and written counts on the synthetic layout A dump', async () => {
    const bytes = new Uint8Array(readFileSync(SMALL_SQL_PATH));
    const bundle = await readLayoutASqlDump(bytes, { fileName: 'synthetic-layout-a-small.sql' });
    const cleaned = await cleanMoveInBundle(bundle);
    let state = createInitialReviewState(cleaned);

    // Initially blocked because synthetic fixture includes missing prices, unchosen categories, missing expiries, etc.
    const initialEval = evaluateReview(cleaned, state);
    expect(initialEval.isBlocked).toBe(true);
    expect(initialEval.groups.length).toBeGreaterThan(0);

    // Fix one no_selling_price row inline, then untick all remaining blocking groups
    const priceGroup = initialEval.groups.find((g) => g.key === 'no_selling_price');
    expect(priceGroup).toBeDefined();
    const firstPricePid = priceGroup?.productIds[0];
    if (firstPricePid) {
      state = {
        ...state,
        productEdits: {
          ...state.productEdits,
          [firstPricePid]: { sellPriceUgx: 3500 },
        },
      };
    }

    // Untick all remaining Needs-attention groups
    for (const g of evaluateReview(cleaned, state).groups) {
      state = untickNeedsAttentionGroup(cleaned, state, g.key);
    }

    const readyEval = evaluateReview(cleaned, state);
    expect(readyEval.isBlocked).toBe(false);
    expect(readyEval.productsToBring).toBeGreaterThan(0);
    expect(readyEval.lotsToBring).toBeGreaterThan(0);

    // Now plan & run against an actual in-memory SQLite ledger
    const { db, bus, ctx } = await openTestLedger();
    try {
      const asOfIso = bundle.source.asOf ?? '2026-05-01T18:00:00.000Z';
      const planInput = buildMoveInPlanInput(cleaned, state, asOfIso);
      const plan = await planMoveIn(planInput, { branchId: 'br-main' }, db);

      // Exact parity: review screen counts === planned counts === written counts
      expect(plan.counts.products).toBe(readyEval.productsToBring);
      expect(plan.counts.openingCounts).toBe(readyEval.lotsToBring);
      expect(plan.counts.suppliers).toBe(readyEval.suppliersToBring);

      const result = await runMoveIn(plan, bus, ctx);
      expect(result.failed).toEqual([]);
      expect(result.finished).toBe(true);
      expect(result.writtenOps).toBe(plan.counts.totalCommands);

      // Verify Done .xlsx report builds cleanly and contains expected sheets
      const doc = buildMoveInReportDocument({
        bundle,
        cleaned,
        state,
        asOfIso,
        plan,
        result,
      });
      const headings = doc.tables.map((t) => t.heading);
      expect(headings).toContain('Summary');
      expect(headings).toContain('Imported products');
      expect(headings).toContain('Skipped and left out');
      expect(headings).toContain('Negative stock left out');
      if (bundle.wholesaleCredit12m.length > 0) {
        expect(headings).toContain('Credit in the old system');
      }

      const meta: ExportMetadata = {
        format: 'dawa-export',
        formatVersion: 1,
        deviceId: 'dev-test-web',
        exportedAt: '2026-06-01T10:05:00.000Z',
        licence: { licenceId: 'LIC-TEST', verified: true },
        watermark: {
          licenceId: 'LIC-TEST',
          tag: 'TEST-TAG',
          kind: 'move-in',
          exportedAt: '2026-06-01T10:05:00.000Z',
        },
      };
      const xlsxBytes = await buildMoveInReportXlsx(
        { bundle, cleaned, state, asOfIso, plan, result },
        {
          tradingName: 'Synthetic Pharmacy',
          legalName: 'Synthetic Ltd',
          address: 'Kampala',
          tin: null,
        },
        meta,
        '01/06/2026 10:05',
      );
      const files = unzipSync(xlsxBytes);
      expect(files['xl/workbook.xml']).toBeDefined();
      expect(files['docProps/custom.xml']).toBeDefined();
    } finally {
      await db.destroy();
    }
  });

  it('toggles inactive products and surfaces dry-run guard refusals in Needs attention', async () => {
    const bytes = new Uint8Array(readFileSync(SMALL_SQL_PATH));
    const bundle = await readLayoutASqlDump(bytes, { fileName: 'synthetic-layout-a-small.sql' });
    const cleaned = await cleanMoveInBundle(bundle);
    let state = createInitialReviewState(cleaned);

    const before = evaluateReview(cleaned, state);
    expect(before.inactiveProductsLeftOut).toBeGreaterThan(0);

    state = setIncludeInactiveProducts(cleaned, state, true);
    const after = evaluateReview(cleaned, state);
    expect(after.inactiveProductsLeftOut).toBe(0);

    const someProduct = cleaned.products.find((p) => state.selectedProducts[p.productId]);
    expect(someProduct).toBeDefined();
    if (someProduct) {
      state = applyGuardRefusals(state, [
        {
          step: 'product',
          refKey: someProduct.productId,
          label: someProduct.brandName,
          opType: 'product.upserted',
          message: 'Guard refused this row',
        },
      ]);
      const refusedEval = evaluateReview(cleaned, state);
      expect(refusedEval.productIssues.get(someProduct.productId)).toContain('guard_refused');
      expect(refusedEval.groups.some((g) => g.key === 'guard_refused')).toBe(true);
    }
  });
});

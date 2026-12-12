import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CommandBus,
  planMoveIn,
  rebuildProjections,
  runMoveIn,
  type CommandContext,
  type ExportMetadata,
  type MoveInPlan,
  type MoveInRunResult,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { cleanMoveInBundle, readLayoutASqlDump } from '@dawa/ingest/legacy';
import { unzipSync } from 'fflate';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyGuardRefusals,
  backupGateView,
  buildMoveInPlanInput,
  canProceedPastBackupGate,
  computeMoveInWrittenSummary,
  createInitialReviewState,
  evaluateReview,
  hasRecentFileBackup,
  isLiveRunComplete,
  isoToKampalaDateTimeInput,
  kampalaDateTimeInputToIso,
  loadSavedColumnMapping,
  readLastBackupsOrNone,
  saveColumnMapping,
  setIncludeInactiveProducts,
  unclassifiedMovedInMedicines,
  untickNeedsAttentionGroup,
} from './model.js';
import { MoveInDonePanel } from './MoveInView.js';
import {
  buildMoveInReportDocument,
  buildMoveInReportXlsx,
  formatMoveInAsOf,
  moveInReportFileName,
} from './report.js';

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
  it('says it is checking until it has read when the last backup was made', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    // Not read yet: never offer "Back up now" (or key setup) for a backup that may already exist.
    expect(
      backupGateView({
        lastBackupsRead: false,
        lastFileBackupAt: null,
        backedUpNow: false,
        keysReady: true,
        nowMs: now,
      }),
    ).toBe('checking');
    expect(
      backupGateView({
        lastBackupsRead: false,
        lastFileBackupAt: null,
        backedUpNow: false,
        keysReady: false,
        nowMs: now,
      }),
    ).toBe('checking');
    // Read: a backup within the hour is ready; otherwise back up now, or set up keys first.
    expect(
      backupGateView({
        lastBackupsRead: true,
        lastFileBackupAt: '2026-06-01T11:55:00.000Z',
        backedUpNow: false,
        keysReady: true,
        nowMs: now,
      }),
    ).toBe('recent_backup');
    expect(
      backupGateView({
        lastBackupsRead: true,
        lastFileBackupAt: '2026-06-01T09:00:00.000Z',
        backedUpNow: false,
        keysReady: true,
        nowMs: now,
      }),
    ).toBe('back_up_now');
    expect(
      backupGateView({
        lastBackupsRead: true,
        lastFileBackupAt: null,
        backedUpNow: false,
        keysReady: false,
        nowMs: now,
      }),
    ).toBe('set_up_keys');
    // A backup made on this screen counts at once.
    expect(
      backupGateView({
        lastBackupsRead: true,
        lastFileBackupAt: null,
        backedUpNow: true,
        keysReady: true,
        nowMs: now,
      }),
    ).toBe('recent_backup');
  });

  it('stops checking when the last backup cannot be read, and offers a backup now', async () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const gate = (b: Awaited<ReturnType<typeof readLastBackupsOrNone>>, keysReady: boolean) =>
      backupGateView({
        lastBackupsRead: true,
        lastFileBackupAt: b.file?.at,
        backedUpNow: false,
        keysReady,
        nowMs: now,
      });
    const failed = await readLastBackupsOrNone(() => Promise.reject(new Error('database busy')));
    expect(failed).toEqual({ file: null, gdrive: null });
    expect(gate(failed, true)).toBe('back_up_now');
    expect(gate(failed, false)).toBe('set_up_keys');
    // A read that works is passed on as it is.
    const recent = { file: { at: '2026-06-01T11:55:00.000Z', bytes: 2048 }, gdrive: null };
    const read = await readLastBackupsOrNone(() => Promise.resolve(recent));
    expect(read).toEqual(recent);
    expect(gate(read, true)).toBe('recent_backup');
  });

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

      // The "as of" time reads in Kampala, not UTC: 22:30 UTC on 1 May is 01:30 on 2 May.
      const lateDoc = buildMoveInReportDocument({
        bundle,
        cleaned,
        state,
        asOfIso: '2026-05-01T22:30:00.000Z',
        plan,
        result,
      });
      const summary = lateDoc.tables.find((t) => t.heading === 'Summary');
      expect(summary?.rows).toContainEqual(['Stock "as of" time (Kampala)', '02/05/2026, 01:30']);
      expect(lateDoc.subtitle).toContain('stock as of 02/05/2026, 01:30');
      expect(JSON.stringify(lateDoc)).not.toContain('2026-05-01T22:30');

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

describe('Move-In Done panel with live-run refusal', () => {
  const samplePlan: MoveInPlan = {
    fileSha256: 'b'.repeat(64),
    sectionId: 'sec_mv_bbbbbbbbbbbbbbbbbbbb',
    alreadyImported: false,
    finishedAt: null,
    commands: [],
    finishCommand: null,
    skipped: [],
    counts: {
      generics: 1,
      products: 5,
      units: 5,
      barcodes: 0,
      priceLists: 0,
      priceListItems: 0,
      suppliers: 2,
      locations: 0,
      openingCounts: 4,
      totalCommands: 17,
    },
  };

  it('does not say "All done", keeps progress note, lists refused items, shows written counts and Try again', () => {
    const partialResult: MoveInRunResult = {
      sectionId: samplePlan.sectionId,
      alreadyImported: false,
      finishedAt: null,
      finished: false,
      aborted: false,
      writtenOps: 15,
      failed: [
        {
          step: 'opening_stock',
          refKey: 'prd_mv_1|b1|2027-06-30',
          label: 'Zentamol 500mg Tabs (B1)',
          opType: 'opening_stock.counted',
          message: 'Product already has stock from a synced sale',
        },
      ],
      counts: samplePlan.counts,
    };

    expect(isLiveRunComplete(partialResult)).toBe(false);
    const summary = computeMoveInWrittenSummary(samplePlan, partialResult);
    expect(summary.complete).toBe(false);
    expect(summary.products).toBe(5);
    expect(summary.openingCounts).toBe(3); // 4 planned - 1 refused
    expect(summary.suppliers).toBe(2);
    expect(summary.writtenOps).toBe(15);

    const html = renderToStaticMarkup(
      createElement(MoveInDonePanel, {
        plan: samplePlan,
        result: partialResult,
        reportNote: null,
        onSaveReport: () => undefined,
        onTryAgain: () => undefined,
        onOpenProducts: () => undefined,
      }),
    );

    expect(html).not.toContain('All done');
    expect(html).toContain('1 item was not brought in');
    expect(html).toContain('Zentamol 500mg Tabs (B1)');
    expect(html).toContain('Product already has stock from a synced sale');
    expect(html).toContain('Try again');
    // Shows written opening count (3), not planned (4)
    expect(html).toContain('<strong>3</strong> stock batches');
  });

  it('says "All done" only when zero items failed and finished is true', () => {
    const completeResult: MoveInRunResult = {
      sectionId: samplePlan.sectionId,
      alreadyImported: false,
      finishedAt: '2026-12-02T10:05:00.000Z',
      finished: true,
      aborted: false,
      writtenOps: 17,
      failed: [],
      counts: samplePlan.counts,
    };

    expect(isLiveRunComplete(completeResult)).toBe(true);
    const html = renderToStaticMarkup(
      createElement(MoveInDonePanel, {
        plan: samplePlan,
        result: completeResult,
        reportNote: null,
        onSaveReport: () => undefined,
        onTryAgain: () => undefined,
        onOpenProducts: () => undefined,
      }),
    );

    expect(html).toContain('All done');
    expect(html).not.toContain('Try again');
    expect(html).toContain('<strong>4</strong> stock batches');
  });
});

describe('Move-In Done panel: medicines with no class (R1-S3)', () => {
  const product = (
    refKey: string,
    brandName: string,
    kind: 'medicine' | 'cosmetic_personal_care',
    regClass: 'Unclassified' | 'OTC',
  ): MoveInPlan['commands'][number] => ({
    step: 'product',
    refKey,
    label: brandName,
    command: {
      type: 'product.upserted',
      payload: { productId: refKey, fields: { brandName, kind, regClass, active: true } },
    },
  });
  const plan: MoveInPlan = {
    fileSha256: 'c'.repeat(64),
    sectionId: 'sec_mv_cccccccccccccccccccc',
    alreadyImported: false,
    finishedAt: null,
    commands: [
      product('prd_1', 'Zentamol 500mg Tabs', 'medicine', 'Unclassified'),
      product('prd_2', 'Amoxil 250mg Caps', 'medicine', 'Unclassified'),
      product('prd_3', 'Cedar Cough Syrup', 'medicine', 'OTC'),
      product('prd_4', 'Glow Body Lotion', 'cosmetic_personal_care', 'Unclassified'),
      product('prd_5', 'Refused 10mg Tabs', 'medicine', 'Unclassified'),
    ],
    finishCommand: null,
    skipped: [],
    counts: {
      generics: 0,
      products: 5,
      units: 0,
      barcodes: 0,
      priceLists: 0,
      priceListItems: 0,
      suppliers: 0,
      locations: 0,
      openingCounts: 0,
      totalCommands: 5,
    },
  };
  const result: MoveInRunResult = {
    sectionId: plan.sectionId,
    alreadyImported: false,
    finishedAt: null,
    finished: false,
    aborted: false,
    writtenOps: 4,
    failed: [
      {
        step: 'product',
        refKey: 'prd_5',
        label: 'Refused 10mg Tabs',
        opType: 'product.upserted',
        message: 'Refused',
      },
    ],
    counts: plan.counts,
  };
  const panel = (r: MoveInRunResult, p: MoveInPlan = plan) =>
    renderToStaticMarkup(
      createElement(MoveInDonePanel, {
        plan: p,
        result: r,
        reportNote: null,
        onSaveReport: () => undefined,
        onTryAgain: () => undefined,
        onOpenProducts: () => undefined,
      }),
    );

  it('names the saved medicines with no class, not other kinds or refused rows', () => {
    expect(unclassifiedMovedInMedicines(plan, result)).toEqual([
      'Amoxil 250mg Caps',
      'Zentamol 500mg Tabs',
    ]);
    const html = panel(result);
    expect(html).toContain('2 medicines have no medicine class yet');
    expect(html).toContain('pharmacist-on-duty and buyer licence checks skip a medicine');
    expect(html).toContain('<li>Amoxil 250mg Caps</li>');
    expect(html).not.toContain('Glow Body Lotion</li>');
    expect(html).not.toContain('<li>Refused 10mg Tabs</li>');
  });

  it('says nothing when every medicine has a class', () => {
    const classified = { ...plan, commands: plan.commands.slice(2, 4) };
    expect(unclassifiedMovedInMedicines(classified, { ...result, failed: [] })).toEqual([]);
    expect(panel({ ...result, failed: [] }, classified)).not.toContain('no medicine class');
  });
});

describe('move-in report times', () => {
  it('shows the "as of" time and dates the file in Kampala, not UTC', () => {
    expect(formatMoveInAsOf('2026-05-01T20:59:00.000Z')).toBe('01/05/2026, 23:59');
    expect(formatMoveInAsOf('2026-05-01T21:00:00.000Z')).toBe('02/05/2026, 00:00');
    expect(moveInReportFileName('2026-05-01T20:59:00.000Z')).toBe('Move-in-report-2026-05-01.xlsx');
    expect(moveInReportFileName('2026-05-01T21:00:00.000Z')).toBe('Move-in-report-2026-05-02.xlsx');
  });

  it('keeps an unreadable time as it is instead of failing the report', () => {
    expect(formatMoveInAsOf('not a time')).toBe('not a time');
    expect(moveInReportFileName('not a time')).toBe('Move-in-report-undated.xlsx');
  });
});

describe('move-in "as of" input on a computer set to New York time', () => {
  const savedTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/New_York';
  });
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("reads and shows the typed time as Kampala time, not the computer's zone", () => {
    // The zone switch took effect: 12:00 UTC on 1 May is 08:00 in New York.
    expect(new Date('2026-05-01T12:00:00.000Z').getHours()).toBe(8);

    // 21:00 typed means 21:00 in Kampala (18:00 UTC), not 21:00 in New York (01:00 UTC next day).
    expect(kampalaDateTimeInputToIso('2026-05-01T21:00')).toBe('2026-05-01T18:00:00.000Z');
    expect(kampalaDateTimeInputToIso('2026-05-02T01:30:15')).toBe('2026-05-01T22:30:15.000Z');
    // A stored time fills the box with its Kampala wall clock, across Kampala midnight too.
    expect(isoToKampalaDateTimeInput('2026-05-01T18:00:00.000Z')).toBe('2026-05-01T21:00');
    expect(isoToKampalaDateTimeInput('2026-05-01T22:30:00.000Z')).toBe('2026-05-02T01:30');

    // What is typed, what the box shows and what the report shows all agree.
    const iso = kampalaDateTimeInputToIso('2026-05-01T21:00');
    expect(iso).not.toBeNull();
    expect(isoToKampalaDateTimeInput(iso)).toBe('2026-05-01T21:00');
    expect(formatMoveInAsOf(iso ?? '')).toBe('01/05/2026, 21:00');
  });

  it('refuses empty, malformed and impossible times', () => {
    expect(kampalaDateTimeInputToIso('')).toBeNull();
    expect(kampalaDateTimeInputToIso('   ')).toBeNull();
    expect(kampalaDateTimeInputToIso('2026-05-01')).toBeNull();
    expect(kampalaDateTimeInputToIso('2026-04-31T10:00')).toBeNull();
    expect(kampalaDateTimeInputToIso('2026-05-01T24:00')).toBeNull();
    expect(isoToKampalaDateTimeInput(null)).toBe('');
    expect(isoToKampalaDateTimeInput('not a time')).toBe('');
  });
});

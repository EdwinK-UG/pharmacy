import {
  generateDemoCatalogueAndSales,
  selectAllDemoProducts,
  verifyLedgerIntegrity,
  type DemoGenerationSummary,
} from '@dawa/core';
import { decodeNdaDictionary, type NdaDictionaryFile } from '@dawa/core/nda-dictionary';
import { actorIdOr } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';

/**
 * "Load sample data" for staging and preview builds ONLY (ADR-016). It runs the same deterministic
 * demo generator the M04/M14 benchmarks use, on this browser's own ledger, under its own device
 * chain so it never touches the till's chain.
 *
 * The products are REAL ones from the bundled NDA dictionary (brand, generic, strength, form, pack
 * units, manufacturer, NDA number), with a few built-in non-drug items. Only what no register holds
 * is made up: costs, prices, quantities, batches (numbered `DEMO-…`) and sales. Barcodes are
 * in-store ones (prefix 29), never a GTIN that could belong to a real product. The 20,000-product
 * performance seeding is a different, synthetic path (`__DAWA_TEST_SEED_20K__`) and is not this.
 *
 * Production never ships this: the button is behind `__DAWA_TEST_MODE__`, the bundler drops the
 * module from a production build (`pnpm check:dist` fails the build if it does not), and
 * `loadSampleData` itself refuses to run when the flag is off.
 */
/**
 * The sample set (P1c): the WHOLE NDA dictionary as products (human, herbal, local traditional, and
 * 2024-only registrations too) plus the built-in non-drug items, each with made-up stock, batch and
 * price. Sales history is made on a realistic subset only (the curated best-sellers first, then the
 * start of the list), so the load stays quick however many products there are.
 */
export const SAMPLE_DAYS_OF_SALES = 60;
export const SAMPLE_SALES_PER_DAY = 5;
export const SAMPLE_SALES_POOL = 600;

/** The device chain the sample records live on (separate from this till's own chain). */
export const SAMPLE_DEVICE_ID = 'dev-sample-data';

export class SampleDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SampleDataError';
  }
}

export async function hasSampleData(): Promise<boolean> {
  const { db } = await getAppLedger();
  const row = await db
    .selectFrom('ops')
    .select('id')
    .where('device_id', '=', SAMPLE_DEVICE_ID)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export async function loadSampleData(
  options: {
    nowMs?: number;
    onProgress?: (done: number, total: number) => void;
    /** Only the first N products of the set (the public demo uses a quick 500; test builds use all). */
    limit?: number;
  } = {},
): Promise<DemoGenerationSummary & { loadMs: number }> {
  if (!__DAWA_TEST_MODE__) {
    throw new SampleDataError('Sample data is available in test builds only');
  }
  if (await hasSampleData()) {
    throw new SampleDataError(
      'Sample data is already loaded here. To start again, use “Erase practice data and start again”.',
    );
  }
  const t0 = performance.now();
  const { db } = await getAppLedger();
  const dictionary = (await import('../reference/nda-dictionary.json')) as unknown as {
    default: NdaDictionaryFile;
  };
  const catalogue = selectAllDemoProducts(decodeNdaDictionary(dictionary.default)).specs.slice(
    0,
    options.limit,
  );
  const summary = await generateDemoCatalogueAndSales(db, {
    catalogue,
    daysOfSales: SAMPLE_DAYS_OF_SALES,
    salesPerDay: SAMPLE_SALES_PER_DAY,
    salesPoolSize: SAMPLE_SALES_POOL,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    // Selling history ends today and stock expires in the months after it, so alerts, FEFO and
    // reports all have something real-looking to show.
    endTimestampMs: options.nowMs ?? Date.now(),
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: SAMPLE_DEVICE_ID,
    actorUserId: actorIdOr('usr-sample-data'),
  });
  const integrity = await verifyLedgerIntegrity(db);
  if (!integrity.valid) {
    throw new SampleDataError('The sample data failed its integrity check');
  }
  return { ...summary, loadMs: Math.round(performance.now() - t0) };
}

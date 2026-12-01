import {
  generateDemoCatalogueAndSales,
  verifyLedgerIntegrity,
  type DemoGenerationSummary,
} from '@dawa/core';
import { actorIdOr } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';

/**
 * "Load sample data" for staging and preview builds ONLY (ADR-016). It runs the same deterministic
 * demo generator the M04/M14 benchmarks use, on this browser's own ledger, under its own device
 * chain so it never touches the till's chain.
 *
 * Production never ships this: the button is behind `__DAWA_TEST_MODE__`, the bundler drops the
 * module from a production build (`check:dist --production` fails the build if it does not), and
 * `loadSampleData` itself refuses to run when the flag is off.
 */
export type SampleSize = 'standard' | 'large';

export interface SampleSizeSpec {
  label: string;
  productCount: number;
  daysOfSales: number;
  salesPerDay: number;
}

export const SAMPLE_SIZES: Record<SampleSize, SampleSizeSpec> = {
  /** Quick to load: a modest pharmacy with two months of selling. */
  standard: {
    label: '500 products, 60 days of sales',
    productCount: 500,
    daysOfSales: 60,
    salesPerDay: 5,
  },
  /** The full demo set: 2,000 products and two years of selling. Takes a while on a phone. */
  large: {
    label: '2,000 products, 2 years of sales',
    productCount: 2000,
    daysOfSales: 730,
    salesPerDay: 5,
  },
};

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
  size: SampleSize,
  nowMs: number = Date.now(),
): Promise<DemoGenerationSummary> {
  if (!__DAWA_TEST_MODE__) {
    throw new SampleDataError('Sample data is available in test builds only');
  }
  if (await hasSampleData()) {
    throw new SampleDataError(
      'Sample data is already loaded here. To start again, clear this site’s data in the browser settings.',
    );
  }
  const spec = SAMPLE_SIZES[size];
  const { db } = await getAppLedger();
  const summary = await generateDemoCatalogueAndSales(db, {
    productCount: spec.productCount,
    daysOfSales: spec.daysOfSales,
    salesPerDay: spec.salesPerDay,
    // Selling history ends today and stock expires in the months after it, so alerts, FEFO and
    // reports all have something real-looking to show.
    endTimestampMs: nowMs,
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: SAMPLE_DEVICE_ID,
    actorUserId: actorIdOr('usr-sample-data'),
  });
  const integrity = await verifyLedgerIntegrity(db);
  if (!integrity.valid) {
    throw new SampleDataError('The sample data failed its integrity check');
  }
  return summary;
}

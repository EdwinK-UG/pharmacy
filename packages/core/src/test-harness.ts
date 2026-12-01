import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { quickAddProduct } from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import type { LicenceEnforcement } from './licence-gate.js';

/** Shared in-memory ledger harness for the M07+ test files. */
export const TEST_NOW = 1_764_288_000_000; // 2025-11-28T00:00:00Z
export const TEST_ASOF = '2026-11-28';

export interface TestHarness {
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  ctx: (extra?: Partial<CommandContext>) => CommandContext;
  /** A second till (device) on the same ledger, for fixtures that need two shifts open at once. */
  secondDevice: (deviceId?: string) => Promise<{
    bus: CommandBus;
    ctx: (extra?: Partial<CommandContext>) => CommandContext;
  }>;
  close: () => void;
}

export async function setupHarness(
  deviceId = 'dev-t-1',
  licence: LicenceEnforcement = 'unenforced',
): Promise<TestHarness> {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, deviceId, licence);
  let n = 0;
  const ctx = (extra: Partial<CommandContext> = {}): CommandContext => ({
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId,
    actorUserId: 'usr-clerk',
    asOfDateIso: TEST_ASOF,
    nowMs: TEST_NOW + (n += 1) * 10,
    ...extra,
  });
  const secondDevice: TestHarness['secondDevice'] = async (otherId = 'dev-t-2') => {
    const other = await CommandBus.open(db, otherId, licence);
    return {
      bus: other,
      ctx: (extra = {}) => ({ ...ctx(extra), deviceId: otherId }),
    };
  };
  return { db, bus, ctx, secondDevice, close: () => void db.destroy() };
}

export const TEST_UNITS = [
  { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true },
  { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 30000, splittable: true },
];

export async function addProduct(
  h: TestHarness,
  productId: string,
  fields: {
    brandName?: string;
    regClass?: 'OTC' | 'ClassB' | 'ClassC';
    therapeuticClass?: string;
  } = {},
  units = TEST_UNITS,
): Promise<void> {
  await quickAddProduct(
    h.bus,
    {
      productId,
      brandName: fields.brandName ?? productId,
      regClass: fields.regClass ?? 'OTC',
      units,
    },
    h.ctx(),
  );
  if (fields.therapeuticClass) {
    await h.bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId, fields: { therapeuticClass: fields.therapeuticClass } },
      },
      h.ctx(),
    );
  }
}

export async function receiveBatch(
  h: TestHarness,
  batch: {
    batchId: string;
    productId: string;
    batchNo?: string;
    expiryDate: string;
    qtyBase: number;
    costPerBaseUnit?: number;
    supplierId?: string | null;
  },
): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'batch.received',
      payload: {
        batchId: batch.batchId,
        productId: batch.productId,
        batchNo: batch.batchNo ?? batch.batchId.toUpperCase(),
        expiryDate: batch.expiryDate,
        costPerBaseUnit: batch.costPerBaseUnit ?? 200,
        receivedAt: new Date(TEST_NOW).toISOString(),
        qtyBase: batch.qtyBase,
        movementId: `mov-rcv-${batch.batchId}`,
        ...(batch.supplierId !== undefined ? { supplierId: batch.supplierId } : {}),
      },
    },
    h.ctx(),
  );
}

/**
 * Opens a shift on this harness's device (a sale needs an open shift on the till, final review A
 * item 6). Idempotent: a second call with the same id does nothing. `userId` is both the shift's
 * user and the actor that opens it.
 */
export async function openTestShift(
  h: Pick<TestHarness, 'db' | 'bus' | 'ctx'>,
  shiftId = 'shift-t',
  openingFloatUgx = 0,
  userId = 'usr-clerk',
): Promise<string> {
  const existing = await h.db
    .selectFrom('shifts')
    .select('id')
    .where('id', '=', shiftId)
    .executeTakeFirst();
  if (!existing) {
    await h.bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId,
          userId,
          openingFloatUgx,
          openedAt: new Date(TEST_NOW).toISOString(),
        },
      },
      // The shift's user opens it, so this works once the ledger has users and roles.
      h.ctx({ actorUserId: userId }),
    );
  }
  return shiftId;
}

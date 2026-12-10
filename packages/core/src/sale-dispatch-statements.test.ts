/**
 * T16 / R1-P5, R3-P5, R6 PERF-5: how many SQL statements one retail sale costs. On the PWA and the
 * desktop every statement is a round trip to the SQLite worker or over Tauri IPC, under the write
 * lock, so this count is the till's latency. Before T16 a sale cost 22 (1 line), 36 (3 lines) and
 * 85 (10 lines) statements, about 6 more per line; now it is 15 whatever the number of lines.
 *
 * If a change makes these numbers go up, look at the statement log this test prints on failure:
 * a per-line query has probably come back. Lower is fine: update the expected count.
 *
 * Counts include BEGIN and COMMIT. Real users (an owner and a cashier), licence unenforced.
 * Made-up products only (the repository is public).
 */
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import {
  activateDevice,
  computeFingerprintHash,
  createActivationRequestCode,
  EULA_VERSION,
  eulaTextHash,
  generateDeviceKeyPair,
  generateKeyPair,
  issueLicence,
  parseActivationRequestCode,
  publicKeyFromSecret,
} from '@dawa/licensing';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import type { LicencePolicy } from './licence-gate.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { verifyLedgerIntegrity } from './projections.js';

/** Counts every statement the bus sends, as the PWA worker and Tauri IPC would receive them. */
class CountingExecutor extends NodeSqliteExecutor {
  statements: string[] = [];
  override execute<R = Record<string, unknown>>(sql: string, parameters?: readonly unknown[]) {
    this.statements.push(sql.replace(/\s+/g, ' ').trim());
    return super.execute<R>(sql, parameters);
  }
  override beginTransaction() {
    this.statements.push('BEGIN');
    return super.beginTransaction();
  }
  override commitTransaction() {
    this.statements.push('COMMIT');
    return super.commitTransaction();
  }
}

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
let db: Kysely<LedgerDatabase> | null = null;
afterEach(async () => {
  await db?.destroy();
  db = null;
});

/** An installed, activated perpetual licence (ephemeral keys: nothing is committed, Q11). */
function licensed(): { policy: LicencePolicy; licenceJson: string } {
  const issuer = generateKeyPair();
  const device = generateDeviceKeyPair();
  const licence = issueLicence(
    {
      type: 'perpetual',
      tenant: {
        legalName: 'Count Test Pharmacy Ltd',
        tradingName: 'Count Test Pharmacy',
        premisesLicenceNo: 'TEST/0001',
        address: 'Test Street',
        tin: null,
      },
      licenceProfile: 'retail_pharmacy',
      seats: 1,
      maintenanceUntil: '2030-01-01',
      nowMs: T0,
    },
    issuer.secretKeyHex,
  );
  const request = parseActivationRequestCode(
    createActivationRequestCode(
      {
        deviceId: 'dev-count',
        secretKeyHex: device.secretKeyHex,
        fingerprintHash: computeFingerprintHash(['count-pc']),
      },
      { nowMs: T0, nonceHex: '0123456789abcdef' },
    ),
  );
  const activated = activateDevice(licence, request, issuer.secretKeyHex, {
    nowMs: T0,
    signerPublicKeyHex: issuer.publicKeyHex,
  });
  return {
    policy: {
      trustedPublicKeys: [issuer.publicKeyHex],
      devicePublicKey: publicKeyFromSecret(device.secretKeyHex),
      requiredEulaVersion: EULA_VERSION,
    },
    licenceJson: JSON.stringify(activated),
  };
}

async function till(enforced = false) {
  const exec = new CountingExecutor(':memory:');
  db = createDawaDb<LedgerDatabase>(exec);
  await runLedgerMigrations(db);
  const lic = enforced ? licensed() : null;
  const bus = await CommandBus.open(db, 'dev-count', lic ? lic.policy : 'unenforced');
  let now = T0;
  const ctx = (actorUserId: string): CommandContext => ({
    tenantId: 'ten-count',
    branchId: 'br-main',
    deviceId: 'dev-count',
    actorUserId,
    nowMs: (now += 1_000),
  });
  if (lic) {
    // Installed and accepted on a new ledger, before any user exists.
    await bus.dispatch(
      {
        type: 'licence.installed',
        payload: { licenceJson: lic.licenceJson, installedAt: new Date(now).toISOString() },
      },
      ctx('owner-c'),
    );
    await bus.dispatch(
      {
        type: 'eula.accepted',
        payload: {
          eulaVersion: EULA_VERSION,
          textHash: eulaTextHash(),
          licenceId: null,
          acceptedByName: 'Count Owner',
          acceptedAt: new Date(now).toISOString(),
        },
      },
      ctx('owner-c'),
    );
  }
  for (const [userId, role] of [
    ['owner-c', 'owner'],
    ['cashier-c', 'cashier'],
  ] as const) {
    const payload = await buildUserCreatedPayload(
      {
        userId,
        displayName: userId,
        role,
        pin: '1248',
        password: role === 'owner' ? 'fixture-only-password' : null,
        createdAt: new Date(now).toISOString(),
      },
      { pin: FAST, password: FAST },
    );
    await bus.dispatch({ type: 'user.created', payload }, ctx('owner-c'));
  }
  for (let i = 0; i < 10; i += 1) {
    const productId = `pc-${String(i)}`;
    await bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId, fields: { brandName: `Count Tabs ${String(i)}`, regClass: 'OTC' } },
      },
      ctx('owner-c'),
    );
    await bus.dispatch(
      {
        type: 'product_unit.upserted',
        payload: {
          productId,
          level: 'tab',
          name: 'Tablet',
          baseQty: 1,
          sellPriceUgx: 100,
          splittable: false,
        },
      },
      ctx('owner-c'),
    );
    await bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: `bc-${String(i)}`,
          productId,
          batchNo: `BC${String(i)}`,
          expiryDate: '2030-12-31',
          costPerBaseUnit: 10,
          receivedAt: new Date(now).toISOString(),
          qtyBase: 1_000,
          movementId: `mbc-${String(i)}`,
        },
      },
      ctx('owner-c'),
    );
  }
  await bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-c',
        userId: 'cashier-c',
        openingFloatUgx: 0,
        openedAt: new Date(now).toISOString(),
      },
    },
    ctx('cashier-c'),
  );
  return { exec, bus, ctx: () => ctx('cashier-c') };
}

let n = 0;
function sale(lines: number, createdAt: string): LedgerOpPayloadMap['sale.completed'] {
  const saleId = `sale-c-${String((n += 1))}`;
  return {
    saleId,
    number: `RCP-C-${saleId}`,
    channel: 'retail',
    cashierId: 'cashier-c',
    shiftId: 'shift-c',
    subtotalUgx: lines * 100,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: lines * 100,
    roundingUgx: 0,
    createdAt,
    lines: Array.from({ length: lines }, (_, i) => ({
      lineId: `${saleId}-l${String(i)}`,
      productId: `pc-${String(i)}`,
      batchId: `bc-${String(i)}`,
      movementId: `${saleId}-m${String(i)}`,
      unitLevel: 'tab',
      qty: 1,
      qtyBase: 1,
      unitPriceUgx: 100,
      discountUgx: 0,
      costBaseUgx: 10,
    })),
    payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: lines * 100 }],
  };
}

describe('statements per retail sale (R1-P5)', () => {
  // An enforced till (production) also reads the licence and the EULA acceptance: one statement
  // more (it was two before T16).
  for (const [lines, expected, enforced] of [
    [1, 15, false],
    [3, 15, false],
    [10, 15, false],
    [3, 16, true],
  ] as const) {
    it(`a ${String(lines)}-line cash sale costs ${String(expected)} statements${enforced ? ' on a licensed till' : ''}`, async () => {
      const t = await till(enforced);
      // The second sale of a session: nothing left over from setup.
      for (const counted of [false, true]) {
        const c = t.ctx();
        t.exec.statements = [];
        await t.bus.dispatch(
          {
            type: 'sale.completed',
            payload: sale(lines, new Date(c.nowMs as number).toISOString()),
          },
          c,
        );
        if (counted) {
          expect(t.exec.statements, t.exec.statements.join('\n')).toHaveLength(expected);
        }
      }
      // Stock still equals the sum of its movements (the levels are now raised, not recomputed).
      if (!db) throw new Error('no db');
      const report = await verifyLedgerIntegrity(db);
      expect(report.stockMismatches).toEqual([]);
      expect(report.valid).toBe(true);
      const level = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'bc-0')
        .executeTakeFirstOrThrow();
      expect(level.qty_base).toBe(998);
    });
  }
});

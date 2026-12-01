import {
  EULA_VERSION,
  eulaTextHash,
  generateDeviceKeyPair,
  publicKeyFromSecret,
  TEST_PUBLIC_KEY_HEX,
  type Licence,
} from '@dawa/licensing';
import { issueTestLicenceForDevice } from '@dawa/licensing/test-issuer';
import { describe, expect, it } from 'vitest';
import { LicenceBlockedError, LicenceInstallError, type LicencePolicy } from './licence-gate.js';
import { addProduct, openTestShift, receiveBatch, setupHarness, TEST_NOW } from './test-harness.js';

/**
 * ADR-016: the TEST licence is accepted only by a build whose policy says `allowTestLicence`.
 * Every other policy (production) refuses it, even when the test key is in its key list.
 */
const DEVICE = 'dev-t-1';
const DEVICE_KEY = generateDeviceKeyPair();
const DEVICE_PUB = publicKeyFromSecret(DEVICE_KEY.secretKeyHex);

const testLicence = (): Licence =>
  issueTestLicenceForDevice(
    { deviceId: DEVICE, pubKey: DEVICE_PUB, fingerprintHash: 'f'.repeat(64) },
    TEST_NOW,
  );

const policy = (allowTestLicence: boolean | undefined): LicencePolicy => ({
  trustedPublicKeys: [TEST_PUBLIC_KEY_HEX],
  devicePublicKey: DEVICE_PUB,
  requiredEulaVersion: EULA_VERSION,
  ...(allowTestLicence === undefined ? {} : { allowTestLicence }),
});

async function installAndAccept(h: Awaited<ReturnType<typeof setupHarness>>) {
  await h.bus.dispatch(
    {
      type: 'licence.installed',
      payload: {
        licenceJson: JSON.stringify(testLicence()),
        installedAt: new Date(TEST_NOW).toISOString(),
      },
    },
    h.ctx(),
  );
  await h.bus.dispatch(
    {
      type: 'eula.accepted',
      payload: {
        eulaVersion: EULA_VERSION,
        textHash: eulaTextHash(),
        licenceId: null,
        acceptedByName: 'Test Owner',
        acceptedAt: new Date(TEST_NOW).toISOString(),
      },
    },
    h.ctx(),
  );
}

function sale() {
  return {
    saleId: 'sale-tm-1',
    number: 'RCP-T1-000001',
    channel: 'retail' as const,
    shiftId: 'shift-t',
    cashierId: 'usr-clerk',
    subtotalUgx: 4000,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: 4000,
    roundingUgx: 0,
    createdAt: '2026-01-10T08:00:00.000Z',
    lines: [
      {
        lineId: 'ln-tm-1',
        productId: 'p-otc',
        batchId: 'b-otc',
        movementId: 'mov-tm-1',
        unitLevel: 'tablet',
        qty: 10,
        qtyBase: 10,
        unitPriceUgx: 400,
        discountUgx: 0,
        costBaseUgx: 200,
      },
    ],
    payments: [{ paymentId: 'pay-tm-1', method: 'cash' as const, amountUgx: 4000 }],
  };
}

describe('test licence and the build flag (ADR-016)', () => {
  it('a PRODUCTION policy refuses to install the test licence, with or without the test key trusted', async () => {
    for (const allow of [undefined, false] as const) {
      const h = await setupHarness(DEVICE, policy(allow));
      await expect(
        h.bus.dispatch(
          {
            type: 'licence.installed',
            payload: {
              licenceJson: JSON.stringify(testLicence()),
              installedAt: new Date(TEST_NOW).toISOString(),
            },
          },
          h.ctx(),
        ),
      ).rejects.toBeInstanceOf(LicenceInstallError);
      const readout = await h.bus.readLicence(TEST_NOW);
      expect(readout?.status.canSell).toBe(false);
      expect(readout?.status.state).toBe('unlicensed');
      h.close();
    }
  });

  it('a PRODUCTION policy blocks sales even if a test licence is already in the ledger', async () => {
    // A ledger made by a test build (or a restored backup of one) opened by a production build.
    const testBuild = await setupHarness(DEVICE, policy(true));
    await addProduct(testBuild, 'p-otc');
    await receiveBatch(testBuild, {
      batchId: 'b-otc',
      productId: 'p-otc',
      expiryDate: '2030-12-31',
      qtyBase: 5000,
    });
    await installAndAccept(testBuild);
    const stored = await testBuild.db.selectFrom('licence_state').selectAll().execute();
    expect(stored).toHaveLength(1);

    // Same database, production policy.
    const { CommandBus } = await import('./command-bus.js');
    const prodBus = await CommandBus.open(testBuild.db, DEVICE, policy(false));
    const readout = await prodBus.readLicence(TEST_NOW);
    expect(readout?.status.state).toBe('invalid');
    expect(readout?.status.canSell).toBe(false);
    expect(readout?.status.identity).toBeNull();
    await expect(
      prodBus.dispatch({ type: 'sale.completed', payload: sale() }, testBuild.ctx()),
    ).rejects.toBeInstanceOf(LicenceBlockedError);
    testBuild.close();
  });

  it('a TEST policy installs the test licence and sells at once, as the test pharmacy', async () => {
    const h = await setupHarness(DEVICE, policy(true));
    await addProduct(h, 'p-otc');
    await receiveBatch(h, {
      batchId: 'b-otc',
      productId: 'p-otc',
      expiryDate: '2030-12-31',
      qtyBase: 5000,
    });
    await openTestShift(h);
    await installAndAccept(h);
    const readout = await h.bus.readLicence(TEST_NOW);
    expect(readout?.status.state).toBe('active');
    expect(readout?.status.identity?.legalName).toBe('DawaTill Test Pharmacy');
    await h.bus.dispatch({ type: 'sale.completed', payload: sale() }, h.ctx());
    h.close();
  });
});

describe('exports carry the test stamp only when the build passes one (ADR-016)', () => {
  it('a stamped data export says so in its metadata and file name; an unstamped one does not', async () => {
    const { buildDataExport } = await import('./data-export.js');
    const h = await setupHarness(DEVICE, 'unenforced');
    const plain = await buildDataExport(h.db, { deviceId: DEVICE, nowMs: TEST_NOW });
    expect(plain.fileName.startsWith('dawa-data-export-')).toBe(true);
    expect(JSON.parse(plain.json).meta.testStamp).toBeUndefined();
    const stamped = await buildDataExport(h.db, {
      deviceId: DEVICE,
      nowMs: TEST_NOW,
      testStamp: 'TEST — NOT FOR SALE',
    });
    expect(stamped.fileName.startsWith('TEST-dawa-data-export-')).toBe(true);
    expect(JSON.parse(stamped.json).meta.testStamp).toBe('TEST — NOT FOR SALE');
    h.close();
  });
});

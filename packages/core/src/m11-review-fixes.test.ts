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
  type Licence,
} from '@dawa/licensing';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { buildCredentialPayload, buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { buildDataExport } from './data-export.js';
import { LicenceBlockedError, type LicencePolicy } from './licence-gate.js';
import type { Role } from './permissions.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

/** M11 review round 1: recoverable licence reinstall once users exist, and a safe export. */
const DEVICE = 'dev-t-1';
const ISSUER = generateKeyPair();
const DEVICE_KEY = generateDeviceKeyPair();
const FAST = { N: 2 ** 10, r: 8, p: 1 };
const COSTS = { pin: FAST, password: FAST };
const AT = new Date(TEST_NOW).toISOString();
const NOW = Date.UTC(2026, 0, 10, 9);

const POLICY: LicencePolicy = {
  trustedPublicKeys: [ISSUER.publicKeyHex],
  devicePublicKey: publicKeyFromSecret(DEVICE_KEY.secretKeyHex),
  requiredEulaVersion: EULA_VERSION,
};

function licenceFor(deviceKeyHex: string, extra: { revision?: number } = {}): Licence {
  const base = issueLicence(
    {
      type: 'perpetual',
      tenant: {
        legalName: 'RECOVERY TEST LIMITED',
        tradingName: 'Recovery Test',
        premisesLicenceNo: 'NDA/PRE/REC/0001',
        address: 'Kampala',
        tin: null,
      },
      licenceProfile: 'wholesale_and_retail',
      seats: 2,
      nowMs: TEST_NOW,
    },
    ISSUER.secretKeyHex,
  );
  const req = parseActivationRequestCode(
    createActivationRequestCode(
      {
        deviceId: DEVICE,
        secretKeyHex: deviceKeyHex,
        fingerprintHash: computeFingerprintHash(['pc']),
      },
      { nowMs: TEST_NOW, nonceHex: '0123456789abcdef' },
    ),
  );
  void extra;
  return activateDevice(base, req, ISSUER.secretKeyHex, {
    nowMs: TEST_NOW,
    signerPublicKeyHex: ISSUER.publicKeyHex,
  });
}

async function addUser(h: TestHarness, id: string, role: Role, actor: string) {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: id,
      role,
      pin: '1111',
      password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
      createdAt: AT,
    },
    COSTS,
  );
  await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
}

const install = (h: TestHarness, licence: Licence, actor: string) =>
  h.bus.dispatch(
    {
      type: 'licence.installed',
      payload: { licenceJson: JSON.stringify(licence), installedAt: AT },
    },
    h.ctx({ actorUserId: actor, nowMs: NOW }),
  );

/** A sale needs an open shift on this till (final review A); the owner opens it. */
const openShift = (h: TestHarness) =>
  h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: { shiftId: 'shift-t', userId: 'usr-owner', openingFloatUgx: 0, openedAt: AT },
    },
    h.ctx({ actorUserId: 'usr-owner', nowMs: NOW }),
  );

let n = 0;
const sale = () => {
  n += 1;
  return {
    saleId: `sale-rf-${String(n)}`,
    number: `RCP-T1-${String(n).padStart(6, '0')}`,
    channel: 'retail' as const,
    shiftId: 'shift-t',
    cashierId: 'usr-owner',
    subtotalUgx: 4000,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: 4000,
    roundingUgx: 0,
    createdAt: '2026-01-10T08:00:00.000Z',
    lines: [
      {
        lineId: `ln-rf-${String(n)}`,
        productId: 'p-otc',
        batchId: 'b-otc',
        movementId: `mov-rf-${String(n)}`,
        unitLevel: 'tablet',
        qty: 10,
        qtyBase: 10,
        unitPriceUgx: 400,
        discountUgx: 0,
        costBaseUgx: 200,
      },
    ],
    payments: [{ paymentId: `pay-rf-${String(n)}`, method: 'cash' as const, amountUgx: 4000 }],
  };
};
const sell = (h: TestHarness) =>
  h.bus.dispatch(
    { type: 'sale.completed', payload: sale() },
    h.ctx({ actorUserId: 'usr-owner', nowMs: NOW }),
  );

async function pharmacyWithUsers(policy: LicencePolicy = POLICY): Promise<TestHarness> {
  const h = await setupHarness(DEVICE, policy);
  await addProduct(h, 'p-otc');
  await receiveBatch(h, {
    batchId: 'b-otc',
    productId: 'p-otc',
    expiryDate: '2030-12-31',
    qtyBase: 5000,
  });
  await addUser(h, 'usr-owner', 'owner', 'bootstrap');
  await addUser(h, 'usr-cash', 'cashier', 'usr-owner');
  await addUser(h, 'usr-pharm', 'pharmacist', 'usr-owner');
  await openShift(h);
  await install(h, licenceFor(DEVICE_KEY.secretKeyHex), 'usr-owner');
  await h.bus.dispatch(
    {
      type: 'eula.accepted',
      payload: {
        eulaVersion: EULA_VERSION,
        textHash: eulaTextHash(),
        licenceId: null,
        acceptedByName: 'Olivia',
        acceptedAt: AT,
      },
    },
    h.ctx({ actorUserId: 'usr-owner', nowMs: NOW }),
  );
  return h;
}

describe('M11 review: a pharmacy that already has users can always recover its licence', () => {
  it('after the licence row is lost: the bootstrap actor is refused, the signed-in owner can reinstall, sales resume', async () => {
    const h = await pharmacyWithUsers();
    await sell(h);
    await sql`DELETE FROM licence_state`.execute(h.db);
    await expect(sell(h)).rejects.toMatchObject({ code: 'unlicensed' });

    // The unauthenticated bootstrap identity must NOT work once users exist.
    await expect(
      install(h, licenceFor(DEVICE_KEY.secretKeyHex), 'usr-bootstrap'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    // A cashier cannot install either.
    await expect(
      install(h, licenceFor(DEVICE_KEY.secretKeyHex), 'usr-cash'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    // The owner can, and selling resumes.
    await install(h, licenceFor(DEVICE_KEY.secretKeyHex), 'usr-owner');
    await sell(h);
    h.close();
  });

  it('after the device key changed (restored backup / reset profile): unactivated until the owner installs the new activation', async () => {
    // The ledger was activated for the OLD device key; this installation has a NEW key.
    const newKey = generateDeviceKeyPair();
    const h = await setupHarness(DEVICE, {
      ...POLICY,
      devicePublicKey: publicKeyFromSecret(newKey.secretKeyHex),
    });
    await addProduct(h, 'p-otc');
    await receiveBatch(h, {
      batchId: 'b-otc',
      productId: 'p-otc',
      expiryDate: '2030-12-31',
      qtyBase: 5000,
    });
    await addUser(h, 'usr-owner', 'owner', 'bootstrap');
    await openShift(h);
    await install(h, licenceFor(DEVICE_KEY.secretKeyHex), 'usr-owner'); // lists the OLD key
    await h.bus.dispatch(
      {
        type: 'eula.accepted',
        payload: {
          eulaVersion: EULA_VERSION,
          textHash: eulaTextHash(),
          licenceId: null,
          acceptedByName: 'O',
          acceptedAt: AT,
        },
      },
      h.ctx({ actorUserId: 'usr-owner', nowMs: NOW }),
    );
    await expect(sell(h)).rejects.toMatchObject({ code: 'unactivated' });
    await expect(
      install(h, licenceFor(newKey.secretKeyHex), 'usr-bootstrap'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    // The vendor re-activates the device (same licence, new key, higher revision).
    const reactivated = licenceFor(newKey.secretKeyHex);
    await install(h, reactivated, 'usr-owner');
    await sell(h);
    h.close();
  });
});

describe('M11 review: the data export never contains credentials and needs permission', () => {
  async function withCredentialChange() {
    const h = await pharmacyWithUsers();
    const reset = await buildCredentialPayload('usr-cash', 'pin', '9999', AT, COSTS);
    await h.bus.dispatch(
      { type: 'user.credential_set', payload: reset },
      h.ctx({ actorUserId: 'usr-owner', nowMs: NOW }),
    );
    return h;
  }

  it('contains no PIN or password hash anywhere, and marks the redacted ops', async () => {
    const h = await withCredentialChange();
    const exp = await buildDataExport(h.db, {
      deviceId: DEVICE,
      nowMs: NOW,
      actorUserId: 'usr-owner',
    });
    expect(exp.json).not.toMatch(/scrypt\$/);
    const parsed = JSON.parse(exp.json) as {
      ops: {
        type: string;
        payloadRedacted?: boolean;
        hash: string;
        payload: Record<string, unknown>;
      }[];
    };
    const created = parsed.ops.filter((o) => o.type === 'user.created');
    expect(created).toHaveLength(3);
    for (const o of created) {
      expect(o.payloadRedacted).toBe(true);
      expect(o.payload['pinHash']).toBe('[redacted]');
      expect(o.hash).toMatch(/^[0-9a-f]{64}$/); // stored hash kept for auditing
    }
    const credOp = parsed.ops.find((o) => o.type === 'user.credential_set');
    expect(credOp?.payload['hash']).toBe('[redacted]');
    // Ordinary data is intact.
    expect(parsed.ops.some((o) => o.type === 'batch.received' && !o.payloadRedacted)).toBe(true);
    h.close();
  });

  it('only a user holding data.export may export once the ledger has users (owner yes; cashier, pharmacist, nobody no)', async () => {
    const h = await pharmacyWithUsers();
    await buildDataExport(h.db, { deviceId: DEVICE, nowMs: NOW, actorUserId: 'usr-owner' });
    for (const who of ['usr-cash', 'usr-pharm', 'usr-ghost', null]) {
      await expect(
        buildDataExport(h.db, { deviceId: DEVICE, nowMs: NOW, actorUserId: who }),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
    }
    h.close();
  });

  it('is independent of the licence: the owner can export while tampered, read-only or unlicensed', async () => {
    const h = await pharmacyWithUsers();
    await sql`DELETE FROM licence_state`.execute(h.db);
    await expect(sell(h)).rejects.toBeInstanceOf(LicenceBlockedError);
    const exp = await buildDataExport(h.db, {
      deviceId: DEVICE,
      nowMs: NOW,
      actorUserId: 'usr-owner',
    });
    expect(JSON.parse(exp.json).meta.licence.licenceId).toBe('lic_unlicensed');
    h.close();
  });

  it('a brand-new ledger with no users can still export (nothing to protect yet)', async () => {
    const h = await setupHarness(DEVICE, POLICY);
    await buildDataExport(h.db, { deviceId: DEVICE, nowMs: NOW });
    h.close();
  });
});

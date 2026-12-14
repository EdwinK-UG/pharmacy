import {
  activateDevice,
  createActivationRequestCode,
  computeFingerprintHash,
  EULA_VERSION,
  eulaTextHash,
  generateDeviceKeyPair,
  generateKeyPair,
  issueLicence,
  parseActivationRequestCode,
  publicKeyFromSecret,
  reissue,
  type Licence,
  type LicenceType,
} from '@dawa/licensing';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { buildDataExport } from './data-export.js';
import { LicenceBlockedError, LicenceInstallError, type LicencePolicy } from './licence-gate.js';
import { rebuildProjections } from './projections.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

const DEVICE = 'dev-t-1';
const ISSUER = generateKeyPair(); // ephemeral: nothing is committed (Q11)
const DEVICE_KEY = generateDeviceKeyPair();
const day = (iso: string, hourUtc = 9) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d, hourUtc);
};

const TENANT = {
  legalName: 'SAMPLE RIDGE TEST LIMITED',
  tradingName: 'Sample Ridge Test',
  premisesLicenceNo: 'NDA/PRE/TEST/0020',
  address: 'Kampala',
  tin: null,
};

function issue(
  type: LicenceType,
  dates: { maintenanceUntil?: string; validUntil?: string },
  opts: { activate?: boolean; seats?: number; tenant?: typeof TENANT } = {},
): Licence {
  let l = issueLicence(
    {
      type,
      tenant: opts.tenant ?? TENANT,
      licenceProfile: 'wholesale_and_retail',
      seats: opts.seats ?? 2,
      ...dates,
      nowMs: TEST_NOW,
    },
    ISSUER.secretKeyHex,
  );
  if (opts.activate !== false) {
    const req = parseActivationRequestCode(
      createActivationRequestCode(
        {
          deviceId: DEVICE,
          secretKeyHex: DEVICE_KEY.secretKeyHex,
          fingerprintHash: computeFingerprintHash(['test-pc']),
        },
        { nowMs: TEST_NOW, nonceHex: '0123456789abcdef' },
      ),
    );
    l = activateDevice(l, req, ISSUER.secretKeyHex, {
      nowMs: TEST_NOW,
      signerPublicKeyHex: ISSUER.publicKeyHex,
    });
  }
  return l;
}

const POLICY: LicencePolicy = {
  trustedPublicKeys: [ISSUER.publicKeyHex],
  devicePublicKey: publicKeyFromSecret(DEVICE_KEY.secretKeyHex),
  requiredEulaVersion: EULA_VERSION,
};

async function enforced(): Promise<TestHarness> {
  return setupHarness(DEVICE, POLICY);
}

async function install(h: TestHarness, licence: Licence | string, nowMs = TEST_NOW) {
  return h.bus.dispatch(
    {
      type: 'licence.installed',
      payload: {
        licenceJson: typeof licence === 'string' ? licence : JSON.stringify(licence),
        installedAt: new Date(nowMs).toISOString(),
      },
    },
    h.ctx({ nowMs }),
  );
}

async function acceptEula(h: TestHarness, nowMs = TEST_NOW) {
  return h.bus.dispatch(
    {
      type: 'eula.accepted',
      payload: {
        eulaVersion: EULA_VERSION,
        textHash: eulaTextHash(),
        licenceId: null,
        acceptedByName: 'Olivia Owner',
        acceptedAt: new Date(nowMs).toISOString(),
      },
    },
    h.ctx({ nowMs }),
  );
}

let n = 0;
function sale(extra: { channel?: 'retail' } = {}) {
  n += 1;
  return {
    saleId: `sale-lic-${String(n)}`,
    number: `RCP-T1-${String(n).padStart(6, '0')}`,
    channel: extra.channel ?? ('retail' as const),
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
        lineId: `ln-lic-${String(n)}`,
        productId: 'p-otc',
        batchId: 'b-otc',
        movementId: `mov-lic-${String(n)}`,
        unitLevel: 'tablet',
        qty: 10,
        qtyBase: 10,
        unitPriceUgx: 400,
        discountUgx: 0,
        costBaseUgx: 200,
      },
    ],
    payments: [{ paymentId: `pay-lic-${String(n)}`, method: 'cash' as const, amountUgx: 4000 }],
  };
}

async function trySell(h: TestHarness, nowMs: number) {
  return h.bus.dispatch({ type: 'sale.completed', payload: sale() }, h.ctx({ nowMs }));
}

async function blockedBy(p: Promise<unknown>): Promise<LicenceBlockedError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(LicenceBlockedError);
    return err as LicenceBlockedError;
  }
  throw new Error('expected the licence to block this');
}

async function stocked(): Promise<TestHarness> {
  const h = await enforced();
  await addProduct(h, 'p-otc');
  await receiveBatch(h, {
    batchId: 'b-otc',
    productId: 'p-otc',
    expiryDate: '2030-12-31',
    qtyBase: 5000,
  });
  await openTestShift(h); // a sale needs an open shift on this till
  return h;
}

describe('M11 licence enforcement in the command bus', () => {
  it('blocks sales with no licence installed, but setup, stock and users still work', async () => {
    const h = await stocked(); // catalogue and receiving worked with no licence
    const err = await blockedBy(trySell(h, day('2026-01-10')));
    expect(err.code).toBe('unlicensed');
    expect(err.status.canExport).toBe(true);
    h.close();
  });

  it('refuses sales until the licence agreement is accepted, then records the acceptance as an op', async () => {
    const h = await stocked();
    await install(h, issue('perpetual', { maintenanceUntil: '2030-01-01' }));
    expect((await blockedBy(trySell(h, day('2026-01-10')))).code).toBe('eula_required');

    const op = await acceptEula(h);
    expect(op.type).toBe('eula.accepted');
    const row = await h.db.selectFrom('eula_acceptances').selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      eula_version: EULA_VERSION,
      text_hash: eulaTextHash(),
      accepted_by: 'Olivia Owner',
    });
    await trySell(h, day('2026-01-10')); // now allowed
    h.close();
  });

  describe('perpetual licence', () => {
    it('NEVER blocks sales when maintenance expires, years later', async () => {
      const h = await stocked();
      await install(h, issue('perpetual', { maintenanceUntil: '2025-12-31' }));
      await acceptEula(h);
      for (const when of ['2025-12-31', '2026-01-01', '2031-06-01', '2045-01-01']) {
        await trySell(h, day(when));
      }
      const readout = await h.bus.readLicence(day('2045-01-01'));
      expect(readout?.status).toMatchObject({
        state: 'maintenance_lapsed',
        canSell: true,
        canUpdate: false,
      });
      h.close();
    });
  });

  describe('subscription licence', () => {
    async function subscribed() {
      const h = await stocked();
      await install(h, issue('subscription', { validUntil: '2025-12-31' }));
      await acceptEula(h);
      return h;
    }

    it('sells during the 30-day grace period and stops after it', async () => {
      const h = await subscribed();
      await trySell(h, day('2025-12-31')); // last paid day
      await trySell(h, day('2026-01-15')); // grace
      await trySell(h, day('2026-01-30')); // last grace day
      const err = await blockedBy(trySell(h, day('2026-01-31')));
      expect(err.code).toBe('read_only');
      h.close();
    });

    it('is read-only after grace: wholesale and stock writes are refused, but renewing and export are not', async () => {
      const h = await subscribed();
      const late = day('2026-03-01');
      expect((await blockedBy(trySell(h, late))).code).toBe('read_only');
      await blockedBy(
        h.bus.dispatch(
          { type: 'product.upserted', payload: { productId: 'p-new', fields: { brandName: 'X' } } },
          h.ctx({ nowMs: late }),
        ),
      );
      await blockedBy(
        h.bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: 'b-late',
              productId: 'p-otc',
              batchNo: 'L1',
              expiryDate: '2031-01-01',
              costPerBaseUnit: 100,
              receivedAt: new Date(late).toISOString(),
              qtyBase: 10,
              movementId: 'mov-late',
            },
          },
          h.ctx({ nowMs: late }),
        ),
      );
      // Data stays readable.
      const stockRows = await h.db.selectFrom('stock_levels').selectAll().execute();
      expect(stockRows.length).toBeGreaterThan(0);

      // Alerts and outbox upkeep keep running; renewing restores everything.
      await h.bus.dispatch(
        {
          type: 'notification_pref.set',
          payload: { userId: 'usr-clerk', alertType: '*', prefs: null },
        },
        h.ctx({ nowMs: late }),
      );
      const renewed = reissue(
        issue('subscription', { validUntil: '2025-12-31' }),
        { validUntil: '2026-12-31' },
        ISSUER.secretKeyHex,
        late,
      );
      await install(h, renewed, late);
      await trySell(h, late);
      h.close();
    });
  });

  describe('tampered, untrusted or unactivated licences block sales', () => {
    it('detects an edited licence row in the database and blocks sales; export data stays readable', async () => {
      const h = await stocked();
      await install(h, issue('perpetual', { maintenanceUntil: '2030-01-01' }));
      await acceptEula(h);
      await trySell(h, day('2026-01-10'));

      // An attacker edits the stored licence file (changes the pharmacy's identity).
      const stored = await h.db
        .selectFrom('licence_state')
        .select('raw_json')
        .executeTakeFirstOrThrow();
      const edited = stored.raw_json.replace(
        'SAMPLE RIDGE TEST LIMITED',
        'RESOLD PHARMACY LIMITED',
      );
      expect(edited).not.toBe(stored.raw_json);
      await sql`UPDATE licence_state SET raw_json = ${edited}`.execute(h.db);

      const err = await blockedBy(trySell(h, day('2026-01-11')));
      expect(err.code).toBe('invalid');
      expect(err.status.tampered).toBe(true);
      expect(err.status.identity).toBeNull();
      expect((await h.bus.readLicence(day('2026-01-11')))?.status.canExport).toBe(true);
      // The sale already made is still readable.
      expect((await h.db.selectFrom('sales').selectAll().execute()).length).toBe(1);
      h.close();
    });

    it('detects deleting the licence row, and a licence signed by a different key', async () => {
      const h = await stocked();
      await install(h, issue('perpetual', {}));
      await acceptEula(h);
      await sql`DELETE FROM licence_state`.execute(h.db);
      expect((await blockedBy(trySell(h, day('2026-01-10')))).code).toBe('unlicensed');

      // A well-formed licence from some other vendor key written straight into the table.
      const foreign = issueLicence(
        {
          type: 'perpetual',
          tenant: TENANT,
          licenceProfile: 'drug_shop',
          seats: 1,
          nowMs: TEST_NOW,
        },
        generateKeyPair().secretKeyHex,
      );
      await sql`INSERT INTO licence_state (id, licence_id, revision, raw_json, installed_at)
        VALUES ('current', ${foreign.licenceId}, 1, ${JSON.stringify(foreign)}, 'x')`.execute(h.db);
      expect((await blockedBy(trySell(h, day('2026-01-10')))).code).toBe('invalid');
      h.close();
    });

    it('blocks sales on a device the licence does not list, and on a cloned device id with another key', async () => {
      const h = await stocked();
      await install(h, issue('perpetual', {}, { activate: false }));
      await acceptEula(h);
      expect((await blockedBy(trySell(h, day('2026-01-10')))).code).toBe('unactivated');

      // Same device id but a different key pair (a copied database on another PC).
      const clone = await setupHarness(DEVICE, {
        ...POLICY,
        devicePublicKey: publicKeyFromSecret(generateDeviceKeyPair().secretKeyHex),
      });
      await addProduct(clone, 'p-otc');
      await receiveBatch(clone, {
        batchId: 'b-otc',
        productId: 'p-otc',
        expiryDate: '2030-12-31',
        qtyBase: 100,
      });
      await install(clone, issue('perpetual', {}));
      await acceptEula(clone);
      expect((await blockedBy(trySell(clone, day('2026-01-10')))).code).toBe('unactivated');
      h.close();
      clone.close();
    });

    it('wholesale invoices are blocked the same way as retail sales', async () => {
      const h = await stocked();
      const err = await blockedBy(
        h.bus.dispatch(
          {
            type: 'wholesale.invoice_issued',
            payload: {
              documentId: 'doc-ws-1',
              saleId: 'ws-1',
              number: 'INV-T1-000001',
              deliveryNoteNo: 'DN-T1-000001',
              customerId: null,
              customerName: 'Walk-in',
              cashierId: 'usr-clerk',
              subtotalUgx: 4000,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 4000,
              createdAt: '2026-01-10T08:00:00.000Z',
              lines: [
                {
                  lineId: 'ln-ws-1',
                  productId: 'p-otc',
                  batchId: 'b-otc',
                  batchNo: 'B-OTC',
                  expiryDate: '2030-12-31',
                  movementId: 'mov-ws-1',
                  unitLevel: 'tablet',
                  qty: 10,
                  qtyBase: 10,
                  unitPriceUgx: 400,
                  discountUgx: 0,
                  costBaseUgx: 200,
                },
              ],
              payments: [{ paymentId: 'pay-ws-1', method: 'cash', amountUgx: 4000 }],
              creditUgx: 0,
            },
          },
          h.ctx({ nowMs: day('2026-01-10') }),
        ),
      );
      expect(err.code).toBe('unlicensed');
      h.close();
    });
  });

  describe('installing a licence', () => {
    it('rejects a tampered file, an untrusted signer, an older revision and another pharmacy', async () => {
      const h = await enforced();
      const good = issue('perpetual', { maintenanceUntil: '2030-01-01' });

      const edited = JSON.parse(JSON.stringify(good)) as Licence;
      edited.seats = 99;
      await expect(install(h, edited)).rejects.toBeInstanceOf(LicenceInstallError);
      await expect(install(h, 'not json')).rejects.toBeInstanceOf(LicenceInstallError);
      const foreign = issueLicence(
        {
          type: 'perpetual',
          tenant: TENANT,
          licenceProfile: 'drug_shop',
          seats: 1,
          nowMs: TEST_NOW,
        },
        generateKeyPair().secretKeyHex,
      );
      await expect(install(h, foreign)).rejects.toBeInstanceOf(LicenceInstallError);

      await install(h, good);
      const renewed = reissue(
        good,
        { maintenanceUntil: '2031-01-01' },
        ISSUER.secretKeyHex,
        TEST_NOW + 5,
      );
      await install(h, renewed);
      await expect(install(h, good)).rejects.toThrow(/older/); // cannot roll back

      const otherPharmacy = issue(
        'perpetual',
        {},
        { tenant: { ...TENANT, premisesLicenceNo: 'NDA/PRE/OTHER/1', legalName: 'OTHER LIMITED' } },
      );
      await expect(install(h, otherPharmacy)).rejects.toThrow(/not for this pharmacy/);

      // A re-issue for the same premises under a new licence id is fine.
      await install(h, issue('perpetual', { maintenanceUntil: '2032-01-01' }));
      h.close();
    });

    it('is recorded in the ledger and rebuilds identically', async () => {
      const h = await enforced();
      const licence = issue('perpetual', { maintenanceUntil: '2030-01-01' });
      await install(h, licence);
      await acceptEula(h);
      const before = await h.db.selectFrom('licence_state').selectAll().execute();
      await rebuildProjections(h.db);
      expect(await h.db.selectFrom('licence_state').selectAll().execute()).toEqual(before);
      expect(await h.db.selectFrom('eula_acceptances').selectAll().execute()).toHaveLength(1);
      expect((await h.bus.readLicence(day('2026-01-10')))?.status.identity?.legalName).toBe(
        'SAMPLE RIDGE TEST LIMITED',
      );
      h.close();
    });
  });

  it('an unenforced bus (unit tests, offline tools) never reads or blocks on a licence', async () => {
    const h = await setupHarness();
    expect(await h.bus.readLicence()).toBeNull();
    h.close();
  });

  it('reports how far the PC clock is behind the ledger, instead of locking anyone out', async () => {
    const h = await enforced();
    await addProduct(h, 'p-otc', {}); // ops are stamped at TEST_NOW+
    expect(h.bus.clockBehindMs(TEST_NOW - 3 * 86_400_000)).toBeGreaterThanOrEqual(3 * 86_400_000);
    expect(h.bus.clockBehindMs(TEST_NOW + 86_400_000 * 40)).toBe(0);
    h.close();
  });
});

describe('M11 data export always works, and is watermarked with the licence id', () => {
  it('exports in every blocked state, never includes credentials, and carries the licence id', async () => {
    const h = await stocked();
    const licence = issue('subscription', { validUntil: '2025-12-31' });
    await install(h, licence);
    await acceptEula(h);
    await trySell(h, day('2025-12-20'));

    // 1) read-only (past grace)
    const late = day('2026-06-01');
    expect((await blockedBy(trySell(h, late))).code).toBe('read_only');
    const exp1 = await buildDataExport(h.db, { deviceId: DEVICE, nowMs: late });
    const parsed1 = JSON.parse(exp1.json) as {
      meta: { licence: { licenceId: string }; watermark: { tag: string; licenceId: string } };
      ops: unknown[];
      tables: { sales: unknown[]; users: Record<string, unknown>[] };
    };
    expect(parsed1.meta.licence.licenceId).toBe(licence.licenceId);
    expect(parsed1.meta.watermark.licenceId).toBe(licence.licenceId);
    expect(parsed1.meta.watermark.tag).toMatch(/^wm_[0-9a-f]{16}$/);
    expect(parsed1.tables.sales).toHaveLength(1);
    expect(parsed1.ops.length).toBe(exp1.opCount);

    // 2) tampered (identity edited): still exports, still traceable to the claimed licence id
    const stored = await h.db
      .selectFrom('licence_state')
      .select('raw_json')
      .executeTakeFirstOrThrow();
    await sql`UPDATE licence_state SET raw_json = ${stored.raw_json.replace('SAMPLE RIDGE TEST LIMITED', 'X')}`.execute(
      h.db,
    );
    const exp2 = await buildDataExport(h.db, { deviceId: DEVICE, nowMs: day('2026-06-02') });
    const m2 = (
      JSON.parse(exp2.json) as { meta: { licence: { licenceId: string; verified: boolean } } }
    ).meta;
    expect(m2.licence).toEqual({ licenceId: licence.licenceId, verified: false });

    // 3) nothing installed at all
    await sql`DELETE FROM licence_state`.execute(h.db);
    const exp3 = await buildDataExport(h.db, { deviceId: DEVICE, nowMs: day('2026-06-03') });
    expect(JSON.parse(exp3.json).meta.licence.licenceId).toBe('lic_unlicensed');
    expect(exp3.json).not.toMatch(/pin_hash|password_hash|scrypt\$/);
    h.close();
  });
});

describe('the licence signature and the op hash chain use the same canonical JSON', () => {
  it('core canonicalJson and @dawa/licensing canonicalJson agree on integers-only documents', async () => {
    const { canonicalJson: licensing } = await import('@dawa/licensing');
    const { canonicalJson: core } = await import('./canonical.js');
    for (const v of [
      null,
      true,
      0,
      -7,
      'a"b\\c\u0001é€😀',
      [1, [2, { b: 1, a: [] }]],
      { z: 1, a: { y: null, b: 'x' }, '': 2 },
    ]) {
      expect(licensing(v)).toBe(core(v));
    }
  });
});

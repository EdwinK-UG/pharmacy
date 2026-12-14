import { DEFAULT_PREFS, type EmailMessage, type EmailTransport } from '@dawa/notify';
import { describe, expect, it } from 'vitest';
import { noForecast, runAlertEvaluation } from './alerts.js';
import { buildUserCreatedPayload } from './auth.js';
import {
  deliverDueOutbox,
  loadNotificationCentre,
  queueDueDigests,
  queueImmediateNotifications,
  renderOutboxMessage,
} from './notifications.js';
import { SYSTEM_PRINCIPAL_ID, type Role } from './permissions.js';
import { addProduct, receiveBatch, TEST_NOW, type TestHarness } from './test-harness.js';
import { formatHlc } from './hlc.js';
import { GENESIS_HASH, computeOpHash } from './hash-chain.js';
import { verifyLedgerIntegrity } from './projections.js';
import { setupHarness } from './test-harness.js';
import type { Op } from './ops.js';

/**
 * Final Phase 1 review, Fix PR B (core-side items). Each section names the review item it covers.
 */

describe('SHOULD 10: ingested ops keep the verified bytes', () => {
  it('a payload field this version does not know does not turn into a false hash_mismatch', async () => {
    const h = await setupHarness('dev-local');
    try {
      const payload = {
        productId: 'prod-future',
        fields: { vatCode: 'EXEMPT' },
        // A newer device's extra field: Zod strips it, but the hash was computed over it.
        futureField: { note: 'added by a newer app', n: 3 },
      };
      const base = {
        id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-newer',
        seq: 1,
        hlc: formatHlc(1_764_288_000_000, 0, 'dev-newer'),
        actorUserId: 'usr-clerk',
        approverUserId: null,
        type: 'product.upserted' as const,
        payload,
        schemaVersion: 1,
        prevHash: GENESIS_HASH,
      };
      const hash = await computeOpHash(base);
      const remote = { ...base, hash } as unknown as Op;
      await h.bus.ingestRemoteOps([remote]);

      const stored = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('id', '=', base.id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(stored.payload)).toEqual(payload);
      const report = await verifyLedgerIntegrity(h.db);
      expect(report.hashChainErrors).toEqual([]);
      expect(report.valid).toBe(true);
    } finally {
      h.close();
    }
  });
});

// ---- SHOULD 7: alerts and e-mail respect who the user is ---------------------------------------

const T0 = Date.UTC(2026, 10, 28, 9, 0);
const DAY = 86_400_000;
const FAST = { N: 2 ** 10, r: 8, p: 1 };

async function addUser(h: TestHarness, id: string, role: Role, actor: string): Promise<void> {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: id,
      role,
      pin: '1234',
      password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
      createdAt: new Date(TEST_NOW).toISOString(),
    },
    { pin: FAST, password: FAST },
  );
  await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
}

class FakeTransport implements EmailTransport {
  readonly id = 'fake';
  sent: EmailMessage[] = [];
  status() {
    return Promise.resolve({ available: true as const });
  }
  send(m: EmailMessage) {
    this.sent.push(m);
    return Promise.resolve({ ok: true as const });
  }
}

const at = (h: TestHarness, nowMs: number) =>
  h.ctx({ nowMs, asOfDateIso: undefined, actorUserId: SYSTEM_PRINCIPAL_ID });

async function staffedWithExpiry(): Promise<TestHarness> {
  const h = await setupHarness();
  // stock first (a ledger with no users is open), then the staff
  await addProduct(h, 'p-pcm', { brandName: 'Panadol' });
  await receiveBatch(h, {
    batchId: 'b-1',
    productId: 'p-pcm',
    expiryDate: '2026-12-20',
    qtyBase: 300,
  });
  await addUser(h, 'usr-owner', 'owner', 'usr-clerk');
  await addUser(h, 'usr-cash', 'cashier', 'usr-owner');
  await addUser(h, 'usr-pharm', 'pharmacist', 'usr-owner');
  for (const userId of ['usr-owner', 'usr-cash', 'usr-pharm']) {
    await h.bus.dispatch(
      {
        type: 'notification_pref.set',
        payload: {
          userId,
          alertType: '*',
          prefs: {
            ...DEFAULT_PREFS,
            channels: ['in_app', 'email'],
            emailAddress: `${userId}@example.ug`,
          },
        },
      },
      h.ctx({ nowMs: T0 - DAY, actorUserId: userId === 'usr-owner' ? 'usr-owner' : userId }),
    );
  }
  await runAlertEvaluation(h.db, h.bus, at(h, T0), {
    forecast: noForecast,
    backup: false,
  });
  return h;
}

describe('SHOULD 7: inactive users and roles without alerts.use are not e-mailed', () => {
  it('queues nothing for a switched-off user or a role without alerts.use, and cancels what was queued', async () => {
    const h = await staffedWithExpiry();
    try {
      // Everyone is queued first (all three are active with alerts.use).
      expect((await queueImmediateNotifications(h.db, h.bus, at(h, T0))).queued).toBe(3);

      // The cashier leaves; the pharmacist's role loses "use the notification centre".
      await h.bus.dispatch(
        { type: 'user.updated', payload: { userId: 'usr-cash', fields: { active: false } } },
        h.ctx({ actorUserId: 'usr-owner' }),
      );
      const table = await import('./permissions.js');
      const pharm = table.DEFAULT_ROLE_PERMISSIONS.pharmacist;
      await h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: {
            role: 'pharmacist',
            allow: pharm.allow.filter((p) => p !== 'alerts.use'),
            request: [...pharm.request],
          },
        },
        h.ctx({ actorUserId: 'usr-owner' }),
      );

      const t = new FakeTransport();
      const rep = await deliverDueOutbox(h.db, h.bus, at(h, T0 + 1000), t, {
        pharmacyName: 'Sample Ridge',
      });
      expect(rep.cancelled).toBe(2);
      expect(rep.sent).toBe(1);
      expect(t.sent.map((m) => m.to)).toEqual(['usr-owner@example.ug']);
      const rows = await h.db.selectFrom('notification_outbox').selectAll().execute();
      const byUser = Object.fromEntries(rows.map((r) => [r.user_id, r.status]));
      expect(byUser).toEqual({
        'usr-owner': 'sent',
        'usr-cash': 'cancelled',
        'usr-pharm': 'cancelled',
      });

      // And nothing new is queued for them, immediate or digest, on later passes.
      await runAlertEvaluation(h.db, h.bus, at(h, T0 + DAY), {
        forecast: noForecast,
        backup: false,
      });
      const later = await queueImmediateNotifications(h.db, h.bus, at(h, T0 + DAY));
      const digests = await queueDueDigests(h.db, h.bus, at(h, T0 + 8 * DAY));
      expect(later.queued + digests.queued).toBeLessThanOrEqual(1); // only the owner may be mailed
      const after = await h.db
        .selectFrom('notification_outbox')
        .select(['user_id', 'created_at'])
        .where('user_id', 'in', ['usr-cash', 'usr-pharm'])
        .execute();
      expect(after).toHaveLength(2); // the two cancelled rows, nothing new
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 7: cost values need costs.view', () => {
  it('hides the value at cost from the centre and from e-mail for users without costs.view', async () => {
    const h = await staffedWithExpiry();
    try {
      const owner = (await loadNotificationCentre(h.db, 'usr-owner'))[0];
      const cashier = (await loadNotificationCentre(h.db, 'usr-cash'))[0];
      expect(owner?.body).toMatch(/worth UGX 60,000 at cost/);
      expect(owner?.data['valueUgx']).toBe(60000);
      expect(cashier?.body).not.toMatch(/UGX|cost|worth/);
      expect(cashier?.data).not.toHaveProperty('valueUgx');
      // the stored alert text carries no cost for anyone
      const stored = await h.db.selectFrom('alerts').select('body').executeTakeFirstOrThrow();
      expect(stored.body).not.toMatch(/worth|cost/);

      await queueImmediateNotifications(h.db, h.bus, at(h, T0));
      const t = new FakeTransport();
      await deliverDueOutbox(h.db, h.bus, at(h, T0 + 1000), t, { pharmacyName: 'Sample Ridge' });
      const toOwner = t.sent.find((m) => m.to === 'usr-owner@example.ug');
      const toCashier = t.sent.find((m) => m.to === 'usr-cash@example.ug');
      expect(toOwner?.text).toContain('UGX 60,000');
      expect(toCashier?.text).not.toContain('UGX');
      expect(toCashier?.text).not.toMatch(/Value/);
      expect(toCashier?.html).not.toContain('UGX');
    } finally {
      h.close();
    }
  });

  it('previews a message without costs unless the caller says the recipient may see them', async () => {
    const h = await staffedWithExpiry();
    try {
      await queueImmediateNotifications(h.db, h.bus, at(h, T0));
      const row = await h.db
        .selectFrom('notification_outbox')
        .selectAll()
        .where('user_id', '=', 'usr-owner')
        .executeTakeFirstOrThrow();
      const plain = await renderOutboxMessage(h.db, row, { pharmacyName: 'T', nowMs: T0 });
      const withCosts = await renderOutboxMessage(h.db, row, {
        pharmacyName: 'T',
        nowMs: T0,
        showCosts: true,
      });
      expect(plain?.text).not.toContain('UGX');
      expect(withCosts?.text).toContain('UGX 60,000');
    } finally {
      h.close();
    }
  });
});

// ---- SHOULD 8: "as at" reports -----------------------------------------------------------------

describe('SHOULD 8: as-at reports refuse a past date instead of showing today under an old date', () => {
  it('stock valuation, expiry exposure and receivables ageing accept today and later, never earlier', async () => {
    const { ReportRangeError, stockValuationReport, expiryRiskReport, expiryRiskBatches } =
      await import('./reports/index.js');
    const { receivablesAgeingReport } = await import('./reports/receivables.js');
    const h = await setupHarness();
    try {
      const nowMs = Date.UTC(2026, 10, 28, 9, 0); // 2026-11-28 12:00 in Kampala
      const reports = [
        (asOfDay?: string) => stockValuationReport(h.db, { asOfDay, nowMs }),
        (asOfDay?: string) => expiryRiskReport(h.db, { asOfDay, nowMs }),
        (asOfDay?: string) => expiryRiskBatches(h.db, { month: 'expired', asOfDay, nowMs }),
        (asOfDay?: string) => receivablesAgeingReport(h.db, { asOfDay, nowMs }),
      ];
      for (const run of reports) {
        await expect(run('2026-11-27')).rejects.toBeInstanceOf(ReportRangeError);
        await expect(run('2026-11-27')).rejects.toThrow(/before today \(2026-11-28\)/);
        await expect(run('2026-11-28')).resolves.toBeDefined();
        await expect(run('2026-12-31')).resolves.toBeDefined();
        await expect(run(undefined)).resolves.toBeDefined(); // today
      }
      // late evening in Kampala is still "today" there, even though the UTC date has not moved on
      const lateNight = Date.UTC(2026, 10, 28, 20, 59); // 23:59 Kampala
      await expect(
        stockValuationReport(h.db, { asOfDay: '2026-11-28', nowMs: lateNight }),
      ).resolves.toBeDefined();
      await expect(
        stockValuationReport(h.db, { asOfDay: '2026-11-28', nowMs: lateNight + 120_000 }),
      ).rejects.toThrow(/before today \(2026-11-29\)/);
    } finally {
      h.close();
    }
  });
});

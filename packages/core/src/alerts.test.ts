import type { LedgerDatabase } from '@dawa/db';
import {
  DEFAULT_PREFS,
  kampalaInstant,
  type EmailMessage,
  type EmailTransport,
  type NotificationPrefs,
  type SendResult,
  type TransportStatus,
} from '@dawa/notify';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  computeDesiredAlerts,
  expiryTier,
  noForecast,
  planAlertChanges,
  runAlertEvaluation,
} from './alerts.js';
import {
  deliverDueOutbox,
  dismissAlert,
  loadNotificationCentre,
  markAlertsRead,
  MAX_DELIVERY_ATTEMPTS,
  queueDueDigests,
  queueImmediateNotifications,
  requeueOutboxMessage,
} from './notifications.js';
import { NotificationStateError } from './alert-guards.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

// 2026-11-28 12:00 in Kampala (09:00Z)
const T0 = Date.UTC(2026, 10, 28, 9, 0);
const DAY = 86_400_000;
const NAME = 'Titanium';

const at = (h: TestHarness, nowMs: number) => h.ctx({ nowMs, asOfDateIso: undefined });

async function evaluate(h: TestHarness, nowMs = T0, forecast = noForecast) {
  return runAlertEvaluation(h.db, h.bus, at(h, nowMs), { forecast });
}

async function alertRows(db: Kysely<LedgerDatabase>) {
  return db.selectFrom('alerts').selectAll().orderBy('dedupe_key').execute();
}

async function opCount(db: Kysely<LedgerDatabase>, type?: string): Promise<number> {
  let q = db.selectFrom('ops').select('id');
  if (type) q = q.where('type', '=', type);
  return (await q.execute()).length;
}

async function setExpiryRule(
  h: TestHarness,
  scopeType: 'global' | 'category' | 'product',
  scopeId: string | null,
  leads: { days: number; severity: 'info' | 'warning' | 'critical' }[],
  active = true,
) {
  await h.bus.dispatch(
    {
      type: 'alert_rule.set',
      payload: { kind: 'expiry', scopeType, scopeId, active, params: { leads } },
    },
    h.ctx(),
  );
}

async function setStockRule(
  h: TestHarness,
  scopeType: 'global' | 'category' | 'product',
  scopeId: string | null,
  minQty: number,
  unitLevel: string,
  active = true,
) {
  await h.bus.dispatch(
    {
      type: 'alert_rule.set',
      payload: { kind: 'stock', scopeType, scopeId, active, params: { minQty, unitLevel } },
    },
    h.ctx(),
  );
}

describe('expiry tiers', () => {
  const leads = [
    { days: 180, severity: 'info' as const },
    { days: 90, severity: 'warning' as const },
    { days: 30, severity: 'critical' as const },
  ];
  it('rises as the expiry nears and is critical once expired', () => {
    expect(expiryTier(leads, 200)).toBeNull();
    expect(expiryTier(leads, 180)).toEqual({ tier: 1, severity: 'info' });
    expect(expiryTier(leads, 91)).toEqual({ tier: 1, severity: 'info' });
    expect(expiryTier(leads, 90)).toEqual({ tier: 2, severity: 'warning' });
    expect(expiryTier(leads, 0)).toEqual({ tier: 3, severity: 'critical' });
    expect(expiryTier(leads, -1)).toEqual({ tier: 4, severity: 'critical' });
  });
  it('does not care about lead order', () => {
    expect(expiryTier([...leads].reverse(), 60)).toEqual({ tier: 2, severity: 'warning' });
  });
});

describe('planAlertChanges (state change, dedupe, escalation)', () => {
  const d = (tier: number) => ({
    dedupeKey: 'expiry:b1',
    kind: 'expiry' as const,
    severity: 'info' as const,
    tier,
    productId: 'p',
    batchId: 'b1',
    title: 't',
    body: '',
    data: {},
  });
  it('raises only on a state change', () => {
    expect(planAlertChanges([d(1)], new Map()).raise[0]?.change).toBe('new');
    expect(
      planAlertChanges([d(1)], new Map([['expiry:b1', { status: 'resolved', tier: 1 }]])).raise[0]
        ?.change,
    ).toBe('new');
    expect(
      planAlertChanges([d(1)], new Map([['expiry:b1', { status: 'open', tier: 1 }]])).raise,
    ).toEqual([]);
    expect(
      planAlertChanges([d(1)], new Map([['expiry:b1', { status: 'dismissed', tier: 1 }]])).raise,
    ).toEqual([]);
    expect(
      planAlertChanges([d(2)], new Map([['expiry:b1', { status: 'dismissed', tier: 1 }]])).raise[0]
        ?.change,
    ).toBe('escalated');
    expect(
      planAlertChanges([d(1)], new Map([['expiry:b1', { status: 'open', tier: 2 }]])).raise[0]
        ?.change,
    ).toBe('downgraded');
  });
  it('resolves alerts that no longer apply', () => {
    expect(planAlertChanges([], new Map([['x', { status: 'open', tier: 1 }]])).resolve).toEqual([
      'x',
    ]);
    expect(
      planAlertChanges([], new Map([['x', { status: 'dismissed', tier: 1 }]])).resolve,
    ).toEqual(['x']);
    expect(planAlertChanges([], new Map([['x', { status: 'resolved', tier: 1 }]])).resolve).toEqual(
      [],
    );
  });
});

describe('expiry alerts', () => {
  async function seed(h: TestHarness) {
    await addProduct(h, 'p-pcm', { brandName: 'Panadol', therapeuticClass: 'Analgesic' });
    await addProduct(h, 'p-amx', { brandName: 'Amoxyl', therapeuticClass: 'Antibiotic' });
    await h.bus.dispatch(
      {
        type: 'supplier.upserted',
        payload: { supplierId: 's1', fields: { name: 'Quality Chemicals', returnPolicyMonths: 3 } },
      },
      h.ctx(),
    );
    // 22 days left (critical tier), 74 days (warning), 124 days (info), far away (none)
    await receiveBatch(h, {
      batchId: 'b-near',
      productId: 'p-pcm',
      expiryDate: '2026-12-20',
      qtyBase: 300,
      supplierId: 's1',
    });
    await receiveBatch(h, {
      batchId: 'b-mid',
      productId: 'p-pcm',
      expiryDate: '2027-02-10',
      qtyBase: 100,
    });
    await receiveBatch(h, {
      batchId: 'b-far6',
      productId: 'p-amx',
      expiryDate: '2027-04-01',
      qtyBase: 100,
    });
    await receiveBatch(h, {
      batchId: 'b-ok',
      productId: 'p-amx',
      expiryDate: '2029-01-01',
      qtyBase: 100,
    });
  }

  it('raises with the default 6/3/1-month rule, once, and never again unless it changes', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      const first = await evaluate(h);
      expect(first.raised).toHaveLength(3);
      const rows = await alertRows(h.db);
      expect(rows.map((r) => [r.dedupe_key, r.severity, r.tier])).toEqual([
        ['expiry:b-far6', 'info', 1],
        ['expiry:b-mid', 'warning', 2],
        ['expiry:b-near', 'critical', 3],
      ]);
      const near = rows.find((r) => r.dedupe_key === 'expiry:b-near');
      expect(near?.title).toContain('expires in 22 days');
      const data = JSON.parse(near?.data_json ?? '{}') as Record<string, unknown>;
      expect(data['valueUgx']).toBe(300 * 200); // integer UGX at cost
      expect(data['returnBy']).toBe('2026-09-20'); // supplier return window already closed
      expect(near?.body).toContain('return window closed');

      const ops = await opCount(h.db);
      // re-running (a timer, a second tab, a restart) changes nothing: no spam
      for (let i = 0; i < 3; i += 1) {
        const again = await evaluate(h, T0 + i * 3_600_000);
        expect(again.raised).toHaveLength(0);
      }
      expect(await opCount(h.db)).toBe(ops);
    } finally {
      h.close();
    }
  });

  it('re-alerts when the alert escalates, and resolves when the stock is gone', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await evaluate(h);
      // 50 days later b-far6 (124 days) has 74 left: tier 1 -> 2
      const later = await evaluate(h, T0 + 50 * DAY);
      const esc = later.raised.find((r) => r.desired.dedupeKey === 'expiry:b-far6');
      expect(esc?.change).toBe('escalated');
      expect(esc?.desired.severity).toBe('warning');

      // b-near expired 28 days before that run: the expired tier is critical
      const expired = (await alertRows(h.db)).find((r) => r.dedupe_key === 'expiry:b-near');
      expect(expired?.title).toContain('expired 28 days ago');
      expect(expired?.tier).toBe(4);

      // dispose of the expired stock -> the alert resolves
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'mov-dispose',
            batchId: 'b-near',
            productId: 'p-pcm',
            qtyBase: -300,
            movementType: 'dispose',
            reason: 'expired',
          },
        },
        h.ctx(),
      );
      const done = await evaluate(h, T0 + 51 * DAY);
      expect(done.resolved).toContain('expiry:b-near');
      expect((await alertRows(h.db)).find((r) => r.dedupe_key === 'expiry:b-near')?.status).toBe(
        'resolved',
      );
    } finally {
      h.close();
    }
  });

  it('applies product > category > global rules, and an inactive rule mutes', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      // global: only alert inside 10 days -> nothing fires; category Analgesic widens to a year
      await setExpiryRule(h, 'global', null, [{ days: 10, severity: 'warning' }]);
      expect((await evaluate(h)).raised).toHaveLength(0);
      await setExpiryRule(h, 'category', 'Analgesic', [{ days: 365, severity: 'info' }]);
      const cat = await evaluate(h);
      expect(cat.raised.map((r) => r.desired.dedupeKey).sort()).toEqual([
        'expiry:b-mid',
        'expiry:b-near',
      ]);
      // product rule overrides the category: mute Panadol entirely
      await setExpiryRule(h, 'product', 'p-pcm', [{ days: 365, severity: 'info' }], false);
      const muted = await evaluate(h, T0 + 1000);
      expect(muted.resolved.sort()).toEqual(['expiry:b-mid', 'expiry:b-near']);
      // unmuting brings them back as new alerts (they resolved, so this is a state change)
      await setExpiryRule(h, 'product', 'p-pcm', [{ days: 365, severity: 'info' }], true);
      expect((await evaluate(h, T0 + 2000)).raised).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it('keeps a dismissed alert dismissed until it escalates', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await evaluate(h);
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-far6');
      expect((await evaluate(h, T0 + DAY)).raised).toHaveLength(0);
      expect((await alertRows(h.db)).find((r) => r.dedupe_key === 'expiry:b-far6')?.status).toBe(
        'dismissed',
      );
      // escalation re-opens it
      const esc = await evaluate(h, T0 + 50 * DAY);
      expect(esc.raised.some((r) => r.desired.dedupeKey === 'expiry:b-far6')).toBe(true);
      expect((await alertRows(h.db)).find((r) => r.dedupe_key === 'expiry:b-far6')?.status).toBe(
        'open',
      );
    } finally {
      h.close();
    }
  });

  it('tracks per-user read state; a new raise is unread again', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await evaluate(h);
      const centre = await loadNotificationCentre(h.db, 'usr-owner');
      expect(centre.map((a) => a.severity)).toEqual(['critical', 'warning', 'info']);
      expect(centre.every((a) => !a.read)).toBe(true);
      await markAlertsRead(h.bus, h.ctx(), 'usr-owner', [centre[0]?.id ?? '']);
      expect((await loadNotificationCentre(h.db, 'usr-owner'))[0]?.read).toBe(true);
      expect((await loadNotificationCentre(h.db, 'usr-other'))[0]?.read).toBe(false);
      await evaluate(h, T0 + 50 * DAY); // escalation of b-far6 -> new id
      const far = (await loadNotificationCentre(h.db, 'usr-owner')).find(
        (a) => a.dedupeKey === 'expiry:b-far6',
      );
      expect(far?.read).toBe(false);
    } finally {
      h.close();
    }
  });

  it('rejects duplicate raises in the command layer', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await evaluate(h);
      const row = (await alertRows(h.db))[0];
      await expect(
        h.bus.dispatch(
          {
            type: 'alert.raised',
            payload: {
              alertId: 'al-dup',
              dedupeKey: row?.dedupe_key ?? '',
              kind: 'expiry',
              change: 'new',
              severity: 'info',
              tier: 1,
              productId: null,
              batchId: null,
              title: 'x',
              body: '',
              data: {},
              raisedAt: new Date(T0).toISOString(),
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(NotificationStateError);
    } finally {
      h.close();
    }
  });
});

describe('stock alerts', () => {
  it('uses a fixed quantity in any unit, category defaults and product overrides', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol', therapeuticClass: 'Analgesic' });
      await addProduct(h, 'p-b', { brandName: 'Brufen', therapeuticClass: 'Analgesic' });
      await addProduct(h, 'p-c', { brandName: 'Coartem', therapeuticClass: 'Antimalarial' });
      await addProduct(h, 'p-never', { brandName: 'NeverStocked', therapeuticClass: 'Analgesic' });
      // 3 boxes, 8 boxes, 8 boxes (100 tablets per box)
      await receiveBatch(h, {
        batchId: 'b-a',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 300,
      });
      await receiveBatch(h, {
        batchId: 'b-b',
        productId: 'p-b',
        expiryDate: '2029-01-01',
        qtyBase: 800,
      });
      await receiveBatch(h, {
        batchId: 'b-c',
        productId: 'p-c',
        expiryDate: '2029-01-01',
        qtyBase: 800,
      });

      await setStockRule(h, 'category', 'Analgesic', 5, 'box'); // below 5 boxes
      const first = await evaluate(h);
      expect(first.raised.map((r) => r.desired.dedupeKey)).toEqual(['low_stock:p-a']); // never-stocked skipped
      const a = first.raised[0]?.desired;
      expect(a?.severity).toBe('warning');
      expect(a?.title).toContain('3 Box (100) left');
      expect(a?.data['thresholdBase']).toBe(500);
      expect(a?.data['suggestedOrderBase']).toBe(700); // refill to 2x the minimum

      // product override: Brufen alerts below 10 boxes; Panadol mutes itself
      await setStockRule(h, 'product', 'p-b', 10, 'box');
      await setStockRule(h, 'product', 'p-a', 5, 'box', false);
      const second = await evaluate(h, T0 + 1000);
      expect(second.raised.map((r) => r.desired.dedupeKey)).toEqual(['low_stock:p-b']);
      expect(second.resolved).toEqual(['low_stock:p-a']);

      // restocking resolves; the alert fires again when it becomes low again (state change)
      await receiveBatch(h, {
        batchId: 'b-b2',
        productId: 'p-b',
        expiryDate: '2029-02-01',
        qtyBase: 300,
      });
      expect((await evaluate(h, T0 + 2000)).resolved).toEqual(['low_stock:p-b']);
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm-x',
            batchId: 'b-b2',
            productId: 'p-b',
            qtyBase: -300,
            movementType: 'adjust',
            reason: 'count',
          },
        },
        h.ctx(),
      );
      expect((await evaluate(h, T0 + 3000)).raised.map((r) => r.change)).toEqual(['new']);
    } finally {
      h.close();
    }
  });

  it('escalates to out-of-stock and downgrades silently when restocked part-way', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-a',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 300,
      });
      await setStockRule(h, 'product', 'p-a', 5, 'box');
      expect((await evaluate(h)).raised[0]?.desired.severity).toBe('warning');
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm1',
            batchId: 'b-a',
            productId: 'p-a',
            qtyBase: -300,
            movementType: 'adjust',
            reason: 'c',
          },
        },
        h.ctx(),
      );
      const out = await evaluate(h, T0 + 1000);
      expect(out.raised[0]).toMatchObject({ change: 'escalated' });
      expect(out.raised[0]?.desired.severity).toBe('critical');
      expect(out.raised[0]?.desired.title).toContain('out of stock');
      // a part restock: low again, but it is NOT a new notification
      await receiveBatch(h, {
        batchId: 'b-a2',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 100,
      });
      const part = await evaluate(h, T0 + 2000);
      expect(part.raised).toHaveLength(0);
      expect((await alertRows(h.db))[0]).toMatchObject({ tier: 1, severity: 'warning' });
      // ...so running out again escalates again
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm2',
            batchId: 'b-a2',
            productId: 'p-a',
            qtyBase: -100,
            movementType: 'adjust',
            reason: 'c',
          },
        },
        h.ctx(),
      );
      expect((await evaluate(h, T0 + 3000)).raised[0]?.change).toBe('escalated');
    } finally {
      h.close();
    }
  });

  it('does not count expired or quarantined stock as on hand', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-ok',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 600,
      });
      await receiveBatch(h, {
        batchId: 'b-q',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 600,
      });
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-q', status: 'quarantined' } },
        h.ctx(),
      );
      await setStockRule(h, 'global', null, 8, 'box');
      const r = await evaluate(h);
      expect(r.raised.find((x) => x.desired.dedupeKey === 'low_stock:p-a')).toBeDefined(); // 6 < 8
    } finally {
      h.close();
    }
  });

  it('the higher of the owner minimum and a forecast reorder point wins (seam only)', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-a',
        productId: 'p-a',
        expiryDate: '2029-01-01',
        qtyBase: 600,
      });
      await setStockRule(h, 'product', 'p-a', 5, 'box'); // 500: 600 on hand is fine
      expect((await evaluate(h)).raised).toHaveLength(0);
      const forecast = {
        reorderPointBase: (id: string) => Promise.resolve(id === 'p-a' ? 900 : null),
      };
      const r = await evaluate(h, T0 + 1000, forecast);
      expect(r.raised[0]?.desired.data['thresholdBase']).toBe(900);
      expect(r.raised[0]?.desired.data['forecastBase']).toBe(900);
      // a forecast LOWER than the user's minimum never weakens it
      const low = { reorderPointBase: () => Promise.resolve(100) };
      await setStockRule(h, 'product', 'p-a', 10, 'box'); // 1000
      const desired = await computeDesiredAlerts(h.db, {
        asOfDateIso: '2026-11-28',
        forecast: low,
      });
      expect(desired[0]?.data['thresholdBase']).toBe(1000);
    } finally {
      h.close();
    }
  });
});

describe('removing rules and preference overrides', () => {
  it('a removed rule falls back to the broader one; a null preference to the default', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-a',
        productId: 'p-a',
        expiryDate: '2026-12-20',
        qtyBase: 100,
      });
      await setExpiryRule(h, 'product', 'p-a', [{ days: 5, severity: 'info' }]); // narrower than the default
      expect((await evaluate(h)).raised).toHaveLength(0);
      await h.bus.dispatch(
        {
          type: 'alert_rule.removed',
          payload: { kind: 'expiry', scopeType: 'product', scopeId: 'p-a' },
        },
        h.ctx(),
      );
      expect(await h.db.selectFrom('alert_rules').selectAll().execute()).toHaveLength(0);
      expect((await evaluate(h, T0 + 1000)).raised).toHaveLength(1); // built-in 6/3/1 months again

      await setPrefs(h, 'usr-owner', 'expiry', { minSeverity: 'critical' });
      await h.bus.dispatch(
        {
          type: 'notification_pref.set',
          payload: { userId: 'usr-owner', alertType: 'expiry', prefs: null },
        },
        h.ctx(),
      );
      expect(await h.db.selectFrom('notification_prefs').selectAll().execute()).toHaveLength(0);
      await rebuildProjections(h.db);
      expect(await h.db.selectFrom('notification_prefs').selectAll().execute()).toHaveLength(0);
    } finally {
      h.close();
    }
  });
});

describe('alert rule validation', () => {
  it('rejects bad scopes, unknown products and units', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a');
      await expect(
        h.bus.dispatch(
          {
            type: 'alert_rule.set',
            payload: {
              kind: 'expiry',
              scopeType: 'global',
              scopeId: 'x',
              active: true,
              params: { leads: [{ days: 5, severity: 'info' }] },
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow();
      await expect(
        setExpiryRule(h, 'product', 'nope', [{ days: 5, severity: 'info' }]),
      ).rejects.toThrow(/Unknown product/);
      await expect(setStockRule(h, 'product', 'p-a', 3, 'carton')).rejects.toThrow(/no unit/);
      await expect(
        setExpiryRule(h, 'global', null, [
          { days: 5, severity: 'info' },
          { days: 5, severity: 'warning' },
        ]),
      ).rejects.toThrow();
    } finally {
      h.close();
    }
  });
});

// -------------------------------------------------------------------------------------------
// Notifications: preferences, quiet hours, digests, outbox
// -------------------------------------------------------------------------------------------

class FakeTransport implements EmailTransport {
  readonly id = 'fake';
  sent: EmailMessage[] = [];
  failWith: string | null = null;
  available = true;
  status(): Promise<TransportStatus> {
    return Promise.resolve(
      this.available
        ? { available: true }
        : { available: false, reason: 'Desktop app required for direct SMTP delivery' },
    );
  }
  send(m: EmailMessage): Promise<SendResult> {
    if (this.failWith) return Promise.resolve({ ok: false, error: this.failWith });
    this.sent.push(m);
    return Promise.resolve({ ok: true });
  }
}

async function setPrefs(
  h: TestHarness,
  userId: string,
  alertType: '*' | 'expiry' | 'low_stock',
  patch: Partial<NotificationPrefs>,
) {
  await h.bus.dispatch(
    {
      type: 'notification_pref.set',
      payload: { userId, alertType, prefs: { ...DEFAULT_PREFS, ...patch } },
    },
    h.ctx(),
  );
}

async function seedExpiring(h: TestHarness) {
  await addProduct(h, 'p-pcm', { brandName: 'Panadol' });
  await receiveBatch(h, {
    batchId: 'b-1',
    productId: 'p-pcm',
    expiryDate: '2026-12-20',
    qtyBase: 300,
  });
  await receiveBatch(h, {
    batchId: 'b-2',
    productId: 'p-pcm',
    expiryDate: '2026-12-25',
    qtyBase: 100,
  });
}

describe('notification preferences and outbox', () => {
  it('queues nothing until a user opts in to e-mail (in-app only by default)', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      const ev = await evaluate(h);
      const q = await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, {
        pharmacyName: NAME,
      });
      expect(q.queued).toBe(0);
      expect(await h.db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(0);
      expect(await loadNotificationCentre(h.db, 'usr-owner')).toHaveLength(2); // the centre always works
    } finally {
      h.close();
    }
  });

  it('groups alerts raised together into one e-mail and dedupes the queue', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['in_app', 'email'],
        emailAddress: 'owner@example.ug',
      });
      const ev = await evaluate(h);
      const q = await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, {
        pharmacyName: NAME,
      });
      expect(q.queued).toBe(1);
      const rows = await h.db.selectFrom('notification_outbox').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        to_address: 'owner@example.ug',
        status: 'queued',
        kind: 'alert',
        device_id: 'dev-t-1',
      });
      expect(JSON.parse(rows[0]?.alert_ids_json ?? '[]')).toHaveLength(2);
      expect(rows[0]?.subject).toBe('[Titanium] Alert: 2 batches expiring');
      expect(rows[0]?.body_text).toContain('UGX 60,000'); // 300 * 200
      // the same alerts again -> still one message
      const dup = await queueImmediateNotifications(h.db, h.bus, at(h, T0 + 5), ev.raised, {
        pharmacyName: NAME,
      });
      expect(dup.queued).toBe(0);
      expect(await h.db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it('honours minimum severity and per-type preferences', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h); // both are critical (<= 30 days)
      await addProduct(h, 'p-low', { brandName: 'Brufen' });
      await receiveBatch(h, {
        batchId: 'b-low',
        productId: 'p-low',
        expiryDate: '2029-01-01',
        qtyBase: 100,
      });
      await setStockRule(h, 'product', 'p-low', 5, 'box'); // warning
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['in_app', 'email'],
        emailAddress: 'owner@example.ug',
      });
      await setPrefs(h, 'usr-owner', 'low_stock', { channels: ['in_app'] }); // no e-mail for stock
      await setPrefs(h, 'usr-clerk', '*', {
        channels: ['email'],
        emailAddress: 'clerk@example.ug',
        minSeverity: 'critical',
      });
      const ev = await evaluate(h);
      await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, { pharmacyName: NAME });
      const rows = await h.db
        .selectFrom('notification_outbox')
        .select(['to_address', 'subject'])
        .orderBy('to_address')
        .execute();
      // owner: expiry only (stock is in-app only); clerk: critical only, so no low-stock warning
      expect(rows).toEqual([
        { to_address: 'clerk@example.ug', subject: '[Titanium] Alert: 2 batches expiring' },
        { to_address: 'owner@example.ug', subject: '[Titanium] Alert: 2 batches expiring' },
      ]);
    } finally {
      h.close();
    }
  });

  it('holds immediate e-mail during quiet hours until they end', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
        quietStart: '22:00',
        quietEnd: '06:00',
      });
      const night = kampalaInstant('2026-11-28', 23 * 60); // 23:00 Kampala
      const ev = await evaluate(h, night);
      await queueImmediateNotifications(h.db, h.bus, at(h, night), ev.raised, {
        pharmacyName: NAME,
      });
      const row = await h.db
        .selectFrom('notification_outbox')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.not_before).toBe(new Date(kampalaInstant('2026-11-29', 6 * 60)).toISOString());

      // delivery waits for that time, then sends
      const t = new FakeTransport();
      expect((await deliverDueOutbox(h.db, h.bus, at(h, night + 3_600_000), t)).sent).toBe(0);
      expect(t.sent).toHaveLength(0);
      const morning = kampalaInstant('2026-11-29', 6 * 60 + 1);
      const rep = await deliverDueOutbox(h.db, h.bus, at(h, morning), t);
      expect(rep.sent).toBe(1);
      expect(t.sent[0]?.to).toBe('owner@example.ug');
      expect(
        await h.db
          .selectFrom('notification_outbox')
          .select(['status', 'sent_at'])
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ status: 'sent' });
    } finally {
      h.close();
    }
  });

  it('queues a digest once per period, never empty, and skips immediate sends', async () => {
    const h = await setupHarness();
    try {
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
        delivery: 'daily',
        digestTime: '08:00',
      });
      const morning = kampalaInstant('2026-11-28', 9 * 60);
      // nothing open -> no empty digest
      expect(
        (await queueDueDigests(h.db, h.bus, at(h, morning), { pharmacyName: NAME })).queued,
      ).toBe(0);

      await seedExpiring(h);
      const ev = await evaluate(h, morning);
      // digest users get nothing immediately
      expect(
        (
          await queueImmediateNotifications(h.db, h.bus, at(h, morning), ev.raised, {
            pharmacyName: NAME,
          })
        ).queued,
      ).toBe(0);

      expect(
        (await queueDueDigests(h.db, h.bus, at(h, morning), { pharmacyName: NAME })).queued,
      ).toBe(1);
      expect(
        (await queueDueDigests(h.db, h.bus, at(h, morning + 60_000), { pharmacyName: NAME }))
          .queued,
      ).toBe(0);
      const row = await h.db
        .selectFrom('notification_outbox')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        kind: 'digest',
        dedupe_key: 'digest:usr-owner:daily:2026-11-28',
      });
      expect(row.subject).toBe('[Titanium] Daily digest: 2 batches expiring');
      // next day's slot queues again
      expect(
        (await queueDueDigests(h.db, h.bus, at(h, morning + DAY), { pharmacyName: NAME })).queued,
      ).toBe(1);
      // dismissed alerts are not in the digest
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-1');
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-2');
      expect(
        (await queueDueDigests(h.db, h.bus, at(h, morning + 2 * DAY), { pharmacyName: NAME }))
          .queued,
      ).toBe(0);
    } finally {
      h.close();
    }
  });

  it('keeps messages queued with a clear reason where SMTP is unavailable (PWA)', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      const ev = await evaluate(h);
      await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, { pharmacyName: NAME });
      const t = new FakeTransport();
      t.available = false;
      const ops = await opCount(h.db);
      const rep = await deliverDueOutbox(h.db, h.bus, at(h, T0 + 1000), t);
      expect(rep).toMatchObject({ sent: 0, waiting: 1 });
      expect(rep.unavailableReason).toMatch(/Desktop app required/);
      expect(await opCount(h.db)).toBe(ops); // no churn while waiting
    } finally {
      h.close();
    }
  });

  it('retries with back-off and gives up after the maximum attempts; requeue restarts', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      const ev = await evaluate(h);
      await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, { pharmacyName: NAME });
      const t = new FakeTransport();
      t.failWith = 'SMTP 535 authentication failed';
      let now = T0;
      for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i += 1) {
        now += 7 * 3_600_000; // beyond any back-off
        const rep = await deliverDueOutbox(h.db, h.bus, at(h, now), t);
        expect(rep.retrying).toBe(1);
      }
      const mid = await h.db
        .selectFrom('notification_outbox')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(mid).toMatchObject({
        status: 'queued',
        attempts: MAX_DELIVERY_ATTEMPTS - 1,
        last_error: 'SMTP 535 authentication failed',
      });
      // not retried before its back-off elapses
      expect((await deliverDueOutbox(h.db, h.bus, at(h, now + 1000), t)).retrying).toBe(0);
      now += 7 * 3_600_000;
      expect((await deliverDueOutbox(h.db, h.bus, at(h, now), t)).failed).toBe(1);
      expect(
        (await h.db.selectFrom('notification_outbox').select('status').executeTakeFirstOrThrow())
          .status,
      ).toBe('failed');
      // the owner fixes SMTP and retries
      t.failWith = null;
      await requeueOutboxMessage(h.bus, at(h, now + 10), mid.id);
      expect((await deliverDueOutbox(h.db, h.bus, at(h, now + 20), t)).sent).toBe(1);
      // a sent message can never change state again
      await expect(requeueOutboxMessage(h.bus, at(h, now + 30), mid.id)).rejects.toThrow(
        NotificationStateError,
      );
    } finally {
      h.close();
    }
  });

  it('only delivers messages queued by this device', async () => {
    const h = await setupHarness('dev-a');
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      const ev = await evaluate(h);
      await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, { pharmacyName: NAME });
      const t = new FakeTransport();
      const otherCtx = { ...at(h, T0 + 1000), deviceId: 'dev-b' };
      // another device sees the row (it synced) but never sends it
      expect(await deliverDueOutbox(h.db, h.bus, otherCtx, t)).toMatchObject({
        sent: 0,
        waiting: 0,
      });
      expect(t.sent).toHaveLength(0);
      expect(
        await h.db.selectFrom('notification_outbox').select('status').executeTakeFirstOrThrow(),
      ).toEqual({ status: 'queued' });
    } finally {
      h.close();
    }
  });
});

describe('alerts survive a projection rebuild', () => {
  it('rebuilds alerts, reads, rules, prefs and the outbox identically and keeps the chain valid', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setExpiryRule(h, 'category', 'Analgesic', [{ days: 365, severity: 'info' }]);
      await setStockRule(h, 'global', null, 2, 'box');
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
        quietStart: '22:00',
        quietEnd: '06:00',
      });
      const ev = await evaluate(h);
      await queueImmediateNotifications(h.db, h.bus, at(h, T0), ev.raised, { pharmacyName: NAME });
      await markAlertsRead(h.bus, h.ctx(), 'usr-owner', [ev.raised[0]?.alertId ?? '']);
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-2');
      const t = new FakeTransport();
      await deliverDueOutbox(h.db, h.bus, at(h, T0 + 1000), t);

      const snap = async () => ({
        alerts: await h.db.selectFrom('alerts').selectAll().orderBy('dedupe_key').execute(),
        reads: await h.db.selectFrom('alert_reads').selectAll().orderBy('alert_id').execute(),
        rules: await h.db.selectFrom('alert_rules').selectAll().orderBy('scope_type').execute(),
        prefs: await h.db.selectFrom('notification_prefs').selectAll().execute(),
        outbox: await h.db.selectFrom('notification_outbox').selectAll().orderBy('id').execute(),
      });
      const before = await snap();
      expect(before.alerts.length).toBeGreaterThan(0);
      expect(before.outbox.length).toBeGreaterThan(0);
      await rebuildProjections(h.db);
      expect(await snap()).toEqual(before);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });
});

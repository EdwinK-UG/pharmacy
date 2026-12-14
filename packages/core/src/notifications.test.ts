import {
  DEFAULT_PREFS,
  kampalaInstant,
  type EmailMessage,
  type EmailTransport,
  type NotificationPrefs,
  type SendResult,
  type TransportStatus,
} from '@dawa/notify';
import { describe, expect, it } from 'vitest';
import { NotificationStateError } from './alert-guards.js';
import { noForecast, runAlertEvaluation } from './alerts.js';
import { sql } from 'kysely';
import { runLedgerMigrations } from '@dawa/db';
import {
  coveredAlertIds,
  deliverDueOutbox,
  dismissAlert,
  markAlertsRead,
  MAX_ALERTS_PER_MESSAGE,
  MAX_DELIVERY_ATTEMPTS,
  mayQueueEmail,
  queueDueDigests,
  queueImmediateNotifications,
  renderOutboxMessage,
  requeueOutboxMessage,
} from './notifications.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import { buildUserCreatedPayload } from './auth.js';
import { SYSTEM_PRINCIPAL_ID } from './permissions.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

// 2026-11-28 12:00 in Kampala (09:00Z)
const T0 = Date.UTC(2026, 10, 28, 9, 0);
const DAY = 86_400_000;
const NAME = 'Sample Ridge';

const at = (h: TestHarness, nowMs: number) => h.ctx({ nowMs, asOfDateIso: undefined });
const evaluate = (h: TestHarness, nowMs = T0) =>
  runAlertEvaluation(h.db, h.bus, at(h, nowMs), { forecast: noForecast, backup: false });
const queueNow = (h: TestHarness, nowMs = T0) =>
  queueImmediateNotifications(h.db, h.bus, at(h, nowMs));
const deliver = (h: TestHarness, t: EmailTransport, nowMs: number) =>
  deliverDueOutbox(h.db, h.bus, at(h, nowMs), t, { pharmacyName: NAME });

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
    // preferences are set well before the alerts of these tests are raised (2026-11-28 12:00)
    h.ctx({ nowMs: T0 - DAY }),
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

const OWNER = {
  channels: ['in_app', 'email'] as NotificationPrefs['channels'],
  emailAddress: 'owner@example.ug',
};

const outboxRows = (h: TestHarness) =>
  h.db.selectFrom('notification_outbox').selectAll().orderBy('created_at').execute();

describe('notification preferences and outbox', () => {
  it('queues nothing until a user opts in to e-mail (in-app only by default)', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await evaluate(h);
      expect((await queueNow(h)).queued).toBe(0);
      await setPrefs(h, 'usr-owner', '*', {}); // in-app only is still no e-mail
      expect((await queueNow(h)).queued).toBe(0);
      expect(await outboxRows(h)).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('groups alerts into one e-mail, rendered at delivery, and never queues it twice', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', OWNER);
      await evaluate(h);
      expect((await queueNow(h)).queued).toBe(1);
      const rows = await outboxRows(h);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        to_address: 'owner@example.ug',
        status: 'queued',
        kind: 'alert',
        device_id: 'dev-t-1',
      });
      expect(JSON.parse(rows[0]?.alert_ids_json ?? '[]')).toHaveLength(2);
      // the ledger op holds references only: no subject, no body
      const op = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'outbox.queued')
        .executeTakeFirstOrThrow();
      expect(op.payload).not.toMatch(/subject|bodyText|bodyHtml|UGX/);

      // the same open alerts again -> still one message
      expect((await queueNow(h, T0 + 5)).queued).toBe(0);
      expect((await queueNow(h, T0 + 60_000)).queued).toBe(0);
      expect(await outboxRows(h)).toHaveLength(1);

      const t = new FakeTransport();
      expect((await deliver(h, t, T0 + 1000)).sent).toBe(1);
      expect(t.sent[0]?.subject).toBe('[Sample Ridge] Alert: 2 batches expiring');
      expect(t.sent[0]?.text).toContain('UGX 60,000'); // 300 * UGX 200
      expect(t.sent[0]?.to).toBe('owner@example.ug');
    } finally {
      h.close();
    }
  });

  it('honours minimum severity and per-type preferences', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h); // both critical (<= 30 days)
      await addProduct(h, 'p-low', { brandName: 'Brufen' });
      await receiveBatch(h, {
        batchId: 'b-low',
        productId: 'p-low',
        expiryDate: '2029-01-01',
        qtyBase: 100,
      });
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'stock',
            scopeType: 'product',
            scopeId: 'p-low',
            active: true,
            params: { minQty: 5, unitLevel: 'box' },
          },
        },
        h.ctx(),
      );
      await setPrefs(h, 'usr-owner', '*', OWNER);
      await setPrefs(h, 'usr-owner', 'low_stock', { channels: ['in_app'] }); // no e-mail for stock
      await setPrefs(h, 'usr-clerk', '*', {
        channels: ['email'],
        emailAddress: 'clerk@example.ug',
        minSeverity: 'critical',
      });
      await evaluate(h);
      await queueNow(h);
      const t = new FakeTransport();
      await deliver(h, t, T0 + 1000);
      // owner: expiry only (stock is in-app only); clerk: critical only, so no low-stock warning
      expect(
        t.sent.map((m) => [m.to, m.subject]).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')),
      ).toEqual([
        ['clerk@example.ug', '[Sample Ridge] Alert: 2 batches expiring'],
        ['owner@example.ug', '[Sample Ridge] Alert: 2 batches expiring'],
      ]);
    } finally {
      h.close();
    }
  });

  it('sends each alert type to its own address when they differ', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await addProduct(h, 'p-low', { brandName: 'Brufen' });
      await receiveBatch(h, {
        batchId: 'b-low',
        productId: 'p-low',
        expiryDate: '2029-01-01',
        qtyBase: 100,
      });
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'stock',
            scopeType: 'global',
            scopeId: null,
            active: true,
            params: { minQty: 5, unitLevel: 'box' },
          },
        },
        h.ctx(),
      );
      await setPrefs(h, 'usr-owner', 'expiry', {
        channels: ['email'],
        emailAddress: 'expiry@example.ug',
      });
      await setPrefs(h, 'usr-owner', 'low_stock', {
        channels: ['email'],
        emailAddress: 'stock@example.ug',
      });
      await evaluate(h);
      await queueNow(h);
      const rows = await outboxRows(h);
      expect(rows.map((r) => r.to_address).sort()).toEqual([
        'expiry@example.ug',
        'stock@example.ug',
      ]);
      const t = new FakeTransport();
      await deliver(h, t, T0 + 1000);
      const byTo = new Map(t.sent.map((m) => [m.to, m.subject]));
      expect(byTo.get('expiry@example.ug')).toBe('[Sample Ridge] Alert: 2 batches expiring');
      expect(byTo.get('stock@example.ug')).toContain('item');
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
      await evaluate(h, night);
      await queueNow(h, night);
      const row = (await outboxRows(h))[0];
      expect(row?.not_before).toBe(new Date(kampalaInstant('2026-11-29', 6 * 60)).toISOString());

      const t = new FakeTransport();
      expect((await deliver(h, t, night + 3_600_000)).sent).toBe(0);
      expect(t.sent).toHaveLength(0);
      const morning = kampalaInstant('2026-11-29', 6 * 60 + 1);
      expect((await deliver(h, t, morning)).sent).toBe(1);
      expect((await outboxRows(h))[0]).toMatchObject({ status: 'sent' });
    } finally {
      h.close();
    }
  });

  it('cancels a held message whose alerts were resolved before it was due', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
        quietStart: '22:00',
        quietEnd: '06:00',
      });
      const night = kampalaInstant('2026-11-28', 23 * 60);
      await evaluate(h, night);
      await queueNow(h, night);
      // overnight the stock is disposed of, so both alerts resolve
      for (const b of ['b-1', 'b-2']) {
        await h.bus.dispatch(
          {
            type: 'stock.moved',
            payload: {
              movementId: `m-${b}`,
              batchId: b,
              productId: 'p-pcm',
              qtyBase: b === 'b-1' ? -300 : -100,
              movementType: 'dispose',
              reason: 'expired',
            },
          },
          h.ctx(),
        );
      }
      await evaluate(h, night + 1000);
      const t = new FakeTransport();
      const rep = await deliver(h, t, kampalaInstant('2026-11-29', 6 * 60 + 1));
      expect(rep).toMatchObject({ sent: 0, cancelled: 1 });
      expect(t.sent).toHaveLength(0);
      expect((await outboxRows(h))[0]).toMatchObject({
        status: 'cancelled',
        last_error: 'No longer applies: nothing left to report',
      });
      await expect(
        requeueOutboxMessage(h.bus, at(h, T0 + 5), (await outboxRows(h))[0]?.id ?? ''),
      ).rejects.toThrow(NotificationStateError);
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
      const digests = (nowMs: number) => queueDueDigests(h.db, h.bus, at(h, nowMs));
      // nothing open -> no empty digest
      expect((await digests(morning)).queued).toBe(0);

      await seedExpiring(h);
      await evaluate(h, morning);
      // digest users get nothing immediately
      expect((await queueNow(h, morning)).queued).toBe(0);

      expect((await digests(morning)).queued).toBe(1);
      expect((await digests(morning + 60_000)).queued).toBe(0);
      const row = (await outboxRows(h))[0];
      expect(row).toMatchObject({
        kind: 'digest',
        period: 'daily',
        dedupe_key: 'digest:usr-owner:daily:2026-11-28',
      });
      expect(JSON.parse(row?.alert_ids_json ?? 'x')).toEqual([]); // a reference, not a copy

      // rendered from the open alerts when it is delivered
      const t = new FakeTransport();
      expect((await deliver(h, t, morning + 1000)).sent).toBe(1);
      expect(t.sent[0]?.subject).toBe('[Sample Ridge] Daily digest: 2 batches expiring');

      // next day's slot queues again
      expect((await digests(morning + DAY)).queued).toBe(1);
      // dismissed alerts are not in the digest, so none is queued the day after
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-1');
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-2');
      expect((await digests(morning + 2 * DAY)).queued).toBe(0);
      // ...and a digest already queued is cancelled rather than sent empty
      expect((await deliver(h, t, morning + DAY + 5000)).cancelled).toBe(1);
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
      await evaluate(h);
      await queueNow(h);
      const t = new FakeTransport();
      t.available = false;
      const ops = (await h.db.selectFrom('ops').select('id').execute()).length;
      const rep = await deliver(h, t, T0 + 1000);
      expect(rep).toMatchObject({ sent: 0, waiting: 1 });
      expect(rep.unavailableReason).toMatch(/Desktop app required/);
      expect((await h.db.selectFrom('ops').select('id').execute()).length).toBe(ops); // no churn
    } finally {
      h.close();
    }
  });

  it('cancels a stale message even where SMTP is unavailable (PWA)', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await evaluate(h);
      await queueNow(h);
      for (const [b, q] of [
        ['b-1', -300],
        ['b-2', -100],
      ] as const) {
        await h.bus.dispatch(
          {
            type: 'stock.moved',
            payload: {
              movementId: `m-${b}`,
              batchId: b,
              productId: 'p-pcm',
              qtyBase: q,
              movementType: 'dispose',
              reason: 'expired',
            },
          },
          h.ctx(),
        );
      }
      await evaluate(h, T0 + 1000); // both alerts resolve
      const t = new FakeTransport();
      t.available = false;
      const rep = await deliver(h, t, T0 + 2000);
      expect(rep).toMatchObject({ sent: 0, cancelled: 1, waiting: 0 });
      expect(rep.unavailableReason).toMatch(/Desktop app required/);
      expect((await outboxRows(h))[0]?.status).toBe('cancelled');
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
      await evaluate(h);
      await queueNow(h);
      const t = new FakeTransport();
      t.failWith = 'SMTP 535 authentication failed';
      let now = T0;
      for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i += 1) {
        now += 7 * 3_600_000; // beyond any back-off
        expect((await deliver(h, t, now)).retrying).toBe(1);
      }
      const mid = (await outboxRows(h))[0];
      expect(mid).toMatchObject({
        status: 'queued',
        attempts: MAX_DELIVERY_ATTEMPTS - 1,
        last_error: 'SMTP 535 authentication failed',
      });
      // not retried before its back-off elapses
      expect((await deliver(h, t, now + 1000)).retrying).toBe(0);
      now += 7 * 3_600_000;
      expect((await deliver(h, t, now)).failed).toBe(1);
      expect((await outboxRows(h))[0]?.status).toBe('failed');
      // the owner fixes SMTP and retries
      t.failWith = null;
      await requeueOutboxMessage(h.bus, at(h, now + 10), mid?.id ?? '');
      expect((await deliver(h, t, now + 20)).sent).toBe(1);
      // a sent message can never change state again
      await expect(requeueOutboxMessage(h.bus, at(h, now + 30), mid?.id ?? '')).rejects.toThrow(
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
      await evaluate(h);
      await queueNow(h);
      const t = new FakeTransport();
      const otherCtx = { ...at(h, T0 + 1000), deviceId: 'dev-b' };
      // another device sees the row (it synced) but never sends it
      expect(
        await deliverDueOutbox(h.db, h.bus, otherCtx, t, { pharmacyName: NAME }),
      ).toMatchObject({ sent: 0, waiting: 0 });
      expect(t.sent).toHaveLength(0);
      expect((await outboxRows(h))[0]?.status).toBe('queued');
    } finally {
      h.close();
    }
  });
});

describe('which device queues e-mail (review R2-M3)', () => {
  it('the only device queues even when it cannot send: its outbox is sent by hand', async () => {
    const h = await setupHarness('dev-solo');
    try {
      expect(await mayQueueEmail(h.db, 'dev-solo', false)).toBe(true);
      await seedExpiring(h);
      expect(await mayQueueEmail(h.db, 'dev-solo', false)).toBe(true);
      // Another device joins and writes: this one no longer queues what it cannot send.
      const phone = await h.secondDevice('dev-phone');
      await addProduct({ ...h, bus: phone.bus, ctx: phone.ctx }, 'p-other');
      expect(await mayQueueEmail(h.db, 'dev-solo', false)).toBe(false);
      expect(await mayQueueEmail(h.db, 'dev-solo', true)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('a phone that sees the alerts first leaves the e-mail to the PC, which sends it', async () => {
    const h = await setupHarness('dev-pc');
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', OWNER);
      // The owner's phone is open first: it raises the alerts (they sync to the PC).
      const phone = await h.secondDevice('dev-phone');
      const phoneCtx = phone.ctx({ nowMs: T0, asOfDateIso: undefined });
      const ev = await runAlertEvaluation(h.db, phone.bus, phoneCtx, {
        forecast: noForecast,
        backup: false,
      });
      expect(ev.raised.length).toBeGreaterThan(0);
      // The phone cannot send, and it is not the only device: it queues nothing.
      expect(await mayQueueEmail(h.db, 'dev-phone', false)).toBe(false);
      // The PC, with e-mail set up, queues the message and sends it.
      expect(await mayQueueEmail(h.db, 'dev-pc', true)).toBe(true);
      expect((await queueNow(h, T0 + 1000)).queued).toBe(1);
      const t = new FakeTransport();
      expect((await deliver(h, t, T0 + 2000)).sent).toBe(1);
      expect(t.sent[0]?.to).toBe('owner@example.ug');
      expect((await outboxRows(h)).map((r) => [r.device_id, r.status])).toEqual([
        ['dev-pc', 'sent'],
      ]);
    } finally {
      h.close();
    }
  });
});

describe('only devices still in the pharmacy count (review of #197)', () => {
  const FAST = { N: 2 ** 10, r: 8, p: 1 };
  async function withOwner(h: TestHarness) {
    const payload = await buildUserCreatedPayload(
      {
        userId: 'usr-owner',
        displayName: 'Owner',
        role: 'owner',
        pin: '1234',
        password: 'password-123',
        createdAt: new Date(T0).toISOString(),
      },
      { pin: FAST, password: FAST },
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: 'bootstrap' }));
  }
  const removal = (deviceId: string, extra: Record<string, unknown> = {}) => ({
    type: 'sync.device_removed' as const,
    payload: {
      deviceId,
      pubKey: 'a'.repeat(64),
      reason: 'retired' as const,
      lastSeq: 0,
      removedAt: new Date(T0).toISOString(),
      ...extra,
    },
  });

  it('a PC set up again as a new device queues on its own: the retired device does not count', async () => {
    // The old PC wrote the pharmacy's history, then retired itself (ADR-026).
    const h = await setupHarness('dev-old-pc');
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', OWNER);
      await withOwner(h);
      // The new PC holds the same ledger (restored or synced back), with no e-mail set up.
      const fresh = await h.secondDevice('dev-new-pc');
      expect(await mayQueueEmail(h.db, 'dev-new-pc', false)).toBe(false);
      await h.bus.dispatch(removal('dev-old-pc'), h.ctx({ actorUserId: 'usr-owner' }));
      expect(await mayQueueEmail(h.db, 'dev-new-pc', false, { nowMs: T0 })).toBe(true);
      // It queues into its own outbox, to send by hand (alerts run as the upkeep principal).
      const freshCtx = fresh.ctx({
        nowMs: T0,
        asOfDateIso: undefined,
        actorUserId: SYSTEM_PRINCIPAL_ID,
      });
      await runAlertEvaluation(h.db, fresh.bus, freshCtx, { forecast: noForecast, backup: false });
      expect((await queueImmediateNotifications(h.db, fresh.bus, freshCtx)).queued).toBe(1);
      expect((await outboxRows(h)).map((r) => r.device_id)).toEqual(['dev-new-pc']);
    } finally {
      h.close();
    }
  });

  it('a PC restored from a backup queues on its own when the old PC is off the licence', async () => {
    const h = await setupHarness('dev-old-pc');
    try {
      await seedExpiring(h);
      await h.secondDevice('dev-new-pc');
      // No removal record: the licence says which devices are in the pharmacy.
      expect(
        await mayQueueEmail(h.db, 'dev-new-pc', false, { licensedDeviceIds: ['dev-new-pc'] }),
      ).toBe(true);
      expect(
        await mayQueueEmail(h.db, 'dev-new-pc', false, {
          licensedDeviceIds: ['dev-new-pc', 'dev-old-pc'],
        }),
      ).toBe(false);
      // A licence that does not list this device is older than it: it is not used.
      expect(
        await mayQueueEmail(h.db, 'dev-new-pc', false, { licensedDeviceIds: ['dev-other'] }),
      ).toBe(false);
      expect(await mayQueueEmail(h.db, 'dev-new-pc', false, { licensedDeviceIds: null })).toBe(
        false,
      );
    } finally {
      h.close();
    }
  });

  it('a phone still in the pharmacy keeps counting, and a removal waits out its 24 hours', async () => {
    const h = await setupHarness('dev-pc');
    try {
      const phone = await h.secondDevice('dev-phone');
      await addProduct({ ...h, bus: phone.bus, ctx: phone.ctx }, 'p-other');
      await withOwner(h);
      expect(
        await mayQueueEmail(h.db, 'dev-pc', false, { licensedDeviceIds: ['dev-pc', 'dev-phone'] }),
      ).toBe(false);
      // Requested by a newer device: the phone counts until the wait is over.
      const removeAt = T0 + DAY;
      await h.bus.dispatch(
        removal('dev-phone', {
          reason: 'lost',
          stage: 'requested',
          removedAt: new Date(removeAt).toISOString(),
        }),
        h.ctx({ actorUserId: 'usr-owner' }),
      );
      expect(await mayQueueEmail(h.db, 'dev-pc', false, { nowMs: removeAt - 1 })).toBe(false);
      expect(await mayQueueEmail(h.db, 'dev-pc', false, { nowMs: removeAt })).toBe(true);
      // Cancelled: it counts again.
      await h.bus.dispatch(
        removal('dev-phone', {
          reason: 'lost',
          stage: 'cancelled',
          removedAt: new Date(removeAt).toISOString(),
        }),
        h.ctx({ actorUserId: 'usr-owner' }),
      );
      expect(await mayQueueEmail(h.db, 'dev-pc', false, { nowMs: removeAt })).toBe(false);
    } finally {
      h.close();
    }
  });
});

describe('e-mail is derived from stored state (survives a crash)', () => {
  it('queues the e-mail on the next pass if the app died between raising and queueing', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      // the alerts commit, then the power fails before the queue step runs
      const ev = await evaluate(h);
      expect(ev.raised).toHaveLength(2);
      expect(await outboxRows(h)).toHaveLength(0);

      // restart: the evaluator has nothing new to raise, but the mail is still owed
      expect((await evaluate(h, T0 + 60_000)).raised).toHaveLength(0);
      expect((await queueNow(h, T0 + 60_000)).queued).toBe(1);
      expect((await queueNow(h, T0 + 120_000)).queued).toBe(0);
    } finally {
      h.close();
    }
  });

  it('still mails a new alert after the PC clock was wrong and then corrected', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-1',
        productId: 'p-a',
        expiryDate: '2026-12-20',
        qtyBase: 100,
      });
      // while the clock was 7 days fast an op was recorded, so the HLC is now a week ahead
      await h.bus.dispatch(
        {
          type: 'supplier.upserted',
          payload: { supplierId: 's1', fields: { name: 'Quality Chemicals' } },
        },
        h.ctx({ nowMs: T0 + 7 * DAY }),
      );
      // the clock is corrected; the owner turns e-mail on; an alert is raised an hour later
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await evaluate(h, T0 + 3_600_000);
      expect((await queueNow(h, T0 + 3_600_000)).queued).toBe(1);
      // ...and it is still mailed exactly once, a month later
      expect((await queueNow(h, T0 + 30 * DAY)).queued).toBe(0);
      expect(await outboxRows(h)).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it('mails an escalation as a new message, and not the backlog from before opt-in', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-far6',
        productId: 'p-a',
        expiryDate: '2027-04-01',
        qtyBase: 100,
      });
      await evaluate(h); // raised BEFORE the owner turns e-mail on
      await h.bus.dispatch(
        {
          type: 'notification_pref.set',
          payload: {
            userId: 'usr-owner',
            alertType: '*',
            prefs: { ...DEFAULT_PREFS, ...OWNER },
          },
        },
        h.ctx({ nowMs: T0 + 1000 }),
      );
      expect((await queueNow(h, T0 + 2000)).queued).toBe(0); // no backlog flood
      // 50 days later the alert escalates (new id) and that one is mailed
      await evaluate(h, T0 + 50 * DAY);
      expect((await queueNow(h, T0 + 50 * DAY)).queued).toBe(1);
      expect((await outboxRows(h)).map((r) => r.kind)).toEqual(['alert']);
    } finally {
      h.close();
    }
  });

  it('cancels a held message when its alert escalated meanwhile, and mails the new one', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-a', { brandName: 'Panadol' });
      await receiveBatch(h, {
        batchId: 'b-1',
        productId: 'p-a',
        expiryDate: '2027-02-10',
        qtyBase: 100,
      });
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await evaluate(h);
      await queueNow(h);
      await evaluate(h, T0 + 50 * DAY); // tier rises: a new alert id
      await queueNow(h, T0 + 50 * DAY);
      const t = new FakeTransport();
      const rep = await deliver(h, t, T0 + 50 * DAY + 1000);
      expect(rep).toMatchObject({ sent: 1, cancelled: 1 }); // the stale one is dropped
      expect(t.sent[0]?.subject).toContain('1 batch expiring');
    } finally {
      h.close();
    }
  });
});

describe('ledger size', () => {
  it('keeps every outbox.queued op small however many alerts there are', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-pcm', { brandName: 'Panadol' });
      const N = 250;
      for (let i = 0; i < N; i += 1) {
        await receiveBatch(h, {
          batchId: `b-${String(i)}`,
          productId: 'p-pcm',
          expiryDate: '2026-12-20',
          qtyBase: 100,
        });
      }
      await setPrefs(h, 'usr-owner', 'expiry', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await setPrefs(h, 'usr-clerk', 'expiry', {
        channels: ['email'],
        emailAddress: 'clerk@example.ug',
        delivery: 'daily',
        digestTime: '08:00',
      });
      const ev = await evaluate(h);
      expect(ev.raised).toHaveLength(N);
      await queueNow(h);
      await queueDueDigests(h.db, h.bus, at(h, T0));

      const ops = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'outbox.queued')
        .execute();
      // 250 alerts reach the owner in chunks of at most MAX_ALERTS_PER_MESSAGE; the clerk's
      // digest is a single reference
      expect(ops).toHaveLength(Math.ceil(N / MAX_ALERTS_PER_MESSAGE) + 1);
      const biggest = Math.max(...ops.map((o) => o.payload.length));
      expect(biggest).toBeLessThan(5_000);
      const digest = ops.find((o) => (JSON.parse(o.payload) as { kind: string }).kind === 'digest');
      expect(digest?.payload.length).toBeLessThan(1_000);

      // nothing is lost: delivery renders all 250 rows across the chunks
      const t = new FakeTransport();
      await deliver(h, t, T0 + 1000);
      const owner = t.sent.filter((m) => m.to === 'owner@example.ug');
      expect(owner).toHaveLength(3);
      expect(owner.reduce((n, m) => n + (m.text.match(/B-\d+/g) ?? []).length, 0)).toBe(N);
    } finally {
      h.close();
    }
  });

  it('previews a queued message from the alert rows', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await evaluate(h);
      await queueNow(h);
      const row = (await outboxRows(h))[0];
      expect(row).toBeDefined();
      if (!row) return;
      const r = await renderOutboxMessage(h.db, row, { pharmacyName: NAME, nowMs: T0 });
      expect(r?.itemCount).toBe(2);
      expect(r?.subject).toContain('2 batches expiring');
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
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'expiry',
            scopeType: 'category',
            scopeId: 'Analgesic',
            active: true,
            params: { leads: [{ days: 365, severity: 'info' }] },
          },
        },
        h.ctx(),
      );
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
        quietStart: '22:00',
        quietEnd: '06:00',
      });
      const ev = await evaluate(h);
      await queueNow(h);
      await markAlertsRead(h.bus, h.ctx(), 'usr-owner', [ev.raised[0]?.alertId ?? '']);
      await dismissAlert(h.bus, h.ctx(), 'usr-owner', 'expiry:b-2');
      const t = new FakeTransport();
      await deliver(h, t, T0 + 1000);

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
      expect(before.prefs[0]?.updated_hlc).not.toBe('');
      expect(before.alerts[0]?.raised_hlc).not.toBe('');
      await rebuildProjections(h.db);
      expect(await snap()).toEqual(before);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });
});

describe('M08 carry-overs: outbox coverage by alert id and PWA cancel sweep', () => {
  const queueRaw = (
    h: TestHarness,
    i: number,
    alertIds: string[],
    notBeforeMs: number,
    kind: 'alert' | 'digest' = 'alert',
  ) =>
    h.bus.dispatch(
      {
        type: 'outbox.queued',
        payload: {
          outboxId: `ob-raw-${String(i)}`,
          userId: 'usr-owner',
          channel: 'email',
          toAddress: 'owner@example.ug',
          kind,
          ...(kind === 'digest' ? { period: 'daily' as const } : {}),
          dedupeKey: `raw:${String(i)}`,
          alertIds,
          notBefore: new Date(notBeforeMs).toISOString(),
          createdAt: new Date(T0 + i).toISOString(),
        },
      },
      h.ctx({ nowMs: T0 + i }),
    );

  it('finds coverage by alert id however many newer messages exist or whatever their clocks say', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', OWNER);
      await evaluate(h);
      expect((await queueNow(h)).queued).toBe(1);
      const alertIds = (await h.db.selectFrom('alerts').select('id').execute()).map((a) => a.id);
      expect(alertIds.length).toBeGreaterThan(0);

      // 2,100 newer messages for the same user (the old query only looked at the newest 2,000),
      // written straight into the projection tables to keep the test fast.
      const filler = Array.from({ length: 2100 }, (_, i) => ({
        id: `ob-filler-${String(i)}`,
        user_id: 'usr-owner',
        channel: 'email',
        to_address: 'owner@example.ug',
        kind: 'alert',
        period: null,
        dedupe_key: `filler:${String(i)}`,
        alert_ids_json: JSON.stringify([`other-${String(i)}`]),
        status: 'sent',
        attempts: 1,
        last_error: null,
        not_before: new Date(T0).toISOString(),
        device_id: 'x',
        // a PC clock that jumped far ahead made these look "newer" than the real message
        created_at: new Date(T0 + 365 * DAY + i).toISOString(),
        sent_at: null,
      }));
      for (let i = 0; i < filler.length; i += 200) {
        await h.db
          .insertInto('notification_outbox')
          .values(filler.slice(i, i + 200))
          .execute();
      }
      const covered = await coveredAlertIds(h.db, 'usr-owner', alertIds);
      expect([...covered].sort()).toEqual([...alertIds].sort());
      // and the evaluator does not queue the same alerts again
      expect((await queueNow(h, T0 + 1000)).queued).toBe(0);
      // other users and digests do not count as coverage
      expect((await coveredAlertIds(h.db, 'usr-other', alertIds)).size).toBe(0);
    } finally {
      h.close();
    }
  });

  it('looks up more ids than one SQL statement can bind', async () => {
    const h = await setupHarness();
    try {
      await queueRaw(
        h,
        1,
        Array.from({ length: 100 }, (_, i) => `a-${String(i)}`),
        T0,
      );
      const ids = Array.from({ length: 1300 }, (_, i) => `a-${String(i)}`);
      expect((await coveredAlertIds(h.db, 'usr-owner', ids)).size).toBe(100);
    } finally {
      h.close();
    }
  });

  it('rebuilds the coverage projection identically and backfills a database that predates it', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', OWNER);
      await evaluate(h);
      await queueNow(h);
      const read = () =>
        h.db
          .selectFrom('notification_outbox_alerts')
          .selectAll()
          .orderBy('outbox_id')
          .orderBy('alert_id')
          .execute();
      const before = await read();
      expect(before.length).toBeGreaterThan(0);
      await rebuildProjections(h.db);
      expect(await read()).toEqual(before);

      // an older database: outbox rows exist, the new table does not
      await h.db.deleteFrom('notification_outbox_alerts').execute();
      await sql`PRAGMA user_version = 1`.execute(h.db);
      await runLedgerMigrations(h.db, { rebuild: async (d) => void (await rebuildProjections(d)) }); // migration 4 replays the ops
      expect(await read()).toEqual(before);
      await runLedgerMigrations(h.db, { rebuild: async (d) => void (await rebuildProjections(d)) }); // idempotent
      expect(await read()).toEqual(before);
    } finally {
      h.close();
    }
  });

  it('counts only alert messages (not digests) as coverage', async () => {
    const h = await setupHarness();
    try {
      await queueRaw(h, 1, ['a-1'], T0, 'digest');
      await queueRaw(h, 2, ['a-2'], T0, 'alert');
      expect([...(await coveredAlertIds(h.db, 'usr-owner', ['a-1', 'a-2']))]).toEqual(['a-2']);
    } finally {
      h.close();
    }
  });

  it('cancels every stale message where SMTP is unavailable, even behind 20+ live ones (PWA)', async () => {
    const h = await setupHarness();
    try {
      await seedExpiring(h);
      await setPrefs(h, 'usr-owner', '*', {
        channels: ['email'],
        emailAddress: 'owner@example.ug',
      });
      await evaluate(h);
      const alerts = await h.db.selectFrom('alerts').selectAll().execute();
      const b1 = alerts.find((a) => a.dedupe_key === 'expiry:b-1');
      const b2 = alerts.find((a) => a.dedupe_key === 'expiry:b-2');
      expect(b1 && b2).toBeTruthy();
      // 25 messages for the alert that stays open, due EARLIER than the stale ones...
      for (let i = 0; i < 25; i += 1) await queueRaw(h, i, [b2?.id ?? ''], T0 - 2 * DAY + i);
      // ...then 5 for the alert that gets resolved
      for (let i = 100; i < 105; i += 1) await queueRaw(h, i, [b1?.id ?? ''], T0 - DAY + i);
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm-b1',
            batchId: 'b-1',
            productId: 'p-pcm',
            qtyBase: -300,
            movementType: 'dispose',
            reason: 'expired',
          },
        },
        h.ctx(),
      );
      await evaluate(h, T0 + 1000);
      const t = new FakeTransport();
      t.available = false;
      const rep = await deliver(h, t, T0 + 2000);
      expect(rep.cancelled).toBe(5);
      expect(rep.waiting).toBe(25);
      const rows = await outboxRows(h);
      expect(rows.filter((r) => r.status === 'cancelled')).toHaveLength(5);
      expect(rows.filter((r) => r.status === 'queued')).toHaveLength(25);
    } finally {
      h.close();
    }
  });
});

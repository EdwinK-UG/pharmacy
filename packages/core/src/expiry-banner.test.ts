import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  acknowledgeExpiry,
  removeBatchStock,
  TIER_TEXT,
  allowedActions,
  bannerSummary,
  bannerToday,
  bannerTierOf,
  ExpiryAckError,
  loadExpiryBanner,
  needsResponse,
  tierCutoffs,
} from './expiry-banner.js';
import { rebuildProjections } from './projections.js';
import { requiredPermissions } from './permissions.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_ASOF,
  type TestHarness,
} from './test-harness.js';

const leads = (...days: number[]) => days.map((d) => ({ days: d, severity: 'warning' as const }));

describe('expiry banner tiers', () => {
  it('uses 1, 2 and 3 calendar months by default, inclusive at each boundary', () => {
    const c = tierCutoffs('2026-11-28');
    expect(c).toEqual({ urgent: '2026-12-28', soon: '2027-01-28', watch: '2027-02-28' });
    const tier = (d: string) => bannerTierOf(d, '2026-11-28', c);
    expect(tier('2026-11-27')).toBe('expired');
    expect(tier('2026-11-28')).toBe('urgent'); // expires today: still sellable, but urgent
    expect(tier('2026-12-28')).toBe('urgent');
    expect(tier('2026-12-29')).toBe('soon');
    expect(tier('2027-01-28')).toBe('soon');
    expect(tier('2027-01-29')).toBe('watch');
    expect(tier('2027-02-28')).toBe('watch');
    expect(tier('2027-03-01')).toBeNull();
  });

  it('clamps to the end of a short month', () => {
    expect(tierCutoffs('2026-12-31').urgent).toBe('2027-01-31');
    expect(tierCutoffs('2026-11-30').soon).toBe('2027-01-30');
    expect(tierCutoffs('2027-01-31').urgent).toBe('2027-02-28');
  });

  it('never tiers a batch with no expiry date', () => {
    expect(bannerTierOf('9999-12-31', '2026-11-28', tierCutoffs('2026-11-28'))).toBeNull();
  });

  it('expired stock always needs an answer; others until answered at that tier or higher', () => {
    const ack = (tier: 'watch' | 'soon' | 'urgent' | 'expired') => ({
      tier,
      action: 'leave_on_shelf' as const,
      by: 'u',
      byName: null,
      at: 't',
      note: null,
    });
    expect(needsResponse('expired', ack('expired'))).toBe(true);
    expect(needsResponse('watch', null)).toBe(true);
    expect(needsResponse('watch', ack('watch'))).toBe(false);
    expect(needsResponse('soon', ack('watch'))).toBe(true);
    expect(needsResponse('soon', ack('urgent'))).toBe(false);
    expect(needsResponse('urgent', ack('soon'))).toBe(true);
  });

  it('offers return/quarantine/write-off for expired stock, never leave-on-shelf', () => {
    expect(allowedActions('expired')).not.toContain('leave_on_shelf');
    expect(allowedActions('expired')).not.toContain('discount');
    expect(allowedActions('urgent')).toEqual(
      expect.arrayContaining(['return_to_supplier', 'quarantine', 'discount', 'leave_on_shelf']),
    );
    expect(allowedActions('urgent')).not.toContain('write_off');
  });

  it('writes the headline the owner asked for', () => {
    expect(bannerSummary({ expired: 3, urgent: 5, soon: 12, watch: 0 })).toBe(
      '3 batches expired · 5 expire within 1 month · 12 within 2 months',
    );
    expect(bannerSummary({ expired: 1, urgent: 1, soon: 0, watch: 4 })).toBe(
      '1 batch expired · 1 expires within 1 month · 4 within 3 months',
    );
  });

  it('words every tier with its real limit', () => {
    expect(TIER_TEXT.expired.word).toBe('Expired');
    expect(TIER_TEXT.urgent.word).toBe('Within 1 month');
    expect(TIER_TEXT.soon.word).toBe('Within 2 months');
    expect(TIER_TEXT.watch.word).toBe('Within 3 months');
    expect(TIER_TEXT.urgent.headline).toMatch(/within 1 month/);
    expect(TIER_TEXT.soon.headline).toMatch(/within 2 months/);
    expect(TIER_TEXT.watch.headline).toMatch(/3 months/);
    // The summary, for one batch in each tier, says exactly the same limits.
    expect(bannerSummary({ expired: 1, urgent: 0, soon: 0, watch: 0 })).toBe('1 batch expired');
    expect(bannerSummary({ expired: 0, urgent: 1, soon: 0, watch: 0 })).toBe(
      '1 expires within 1 month',
    );
    expect(bannerSummary({ expired: 0, urgent: 0, soon: 1, watch: 0 })).toBe('1 within 2 months');
    expect(bannerSummary({ expired: 0, urgent: 0, soon: 0, watch: 1 })).toBe('1 within 3 months');
  });

  it('keeps the tier at its words wherever the date falls (each side of every limit)', () => {
    const c = tierCutoffs('2026-11-28');
    const at = (d: string) => bannerTierOf(d, '2026-11-28', c);
    const check = (d: string, tier: 'expired' | 'urgent' | 'soon' | 'watch' | null) => {
      expect(at(d), d).toBe(tier);
    };
    check('2026-12-28', 'urgent'); // "within 1 month": the last day
    check('2026-12-29', 'soon');
    check('2027-01-28', 'soon'); // "within 2 months": the last day
    check('2027-01-29', 'watch');
    check('2027-02-28', 'watch'); // "within 3 months": the last day
    check('2027-03-01', null);
  });

  it('takes "today" in Africa/Kampala, which is already tomorrow at 21:30 UTC', () => {
    expect(bannerToday(Date.UTC(2026, 10, 28, 20, 59))).toBe('2026-11-28');
    expect(bannerToday(Date.UTC(2026, 10, 28, 21, 0))).toBe('2026-11-29');
    expect(bannerToday(Date.UTC(2026, 10, 28, 21, 30))).toBe('2026-11-29');
    expect(bannerToday(Date.UTC(2026, 11, 31, 21, 30))).toBe('2027-01-01');
  });
});

async function seed(h: TestHarness) {
  await addProduct(h, 'p-a', { brandName: 'Testamol' });
  await addProduct(h, 'p-b', { brandName: 'Fakecillin' });
  const b = (id: string, product: string, expiry: string, qty = 100) =>
    receiveBatch(h, { batchId: id, productId: product, expiryDate: expiry, qtyBase: qty });
  await b('b-exp', 'p-a', '2026-11-01');
  await b('b-urg', 'p-a', '2026-12-10');
  await b('b-soon', 'p-b', '2027-01-15');
  await b('b-watch', 'p-b', '2027-02-10');
  await b('b-far', 'p-b', '2028-06-01');
}

const asOf = (h: TestHarness, day: string) => h.ctx({ asOfDateIso: day });

describe('loadExpiryBanner', () => {
  it('lists batches with stock in each tier, most urgent first', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.map((b) => [b.batchId, b.tier])).toEqual([
        ['b-exp', 'expired'],
        ['b-urg', 'urgent'],
        ['b-soon', 'soon'],
        ['b-watch', 'watch'],
      ]);
      expect(s.pending).toEqual({ expired: 1, urgent: 1, soon: 1, watch: 1 });
      expect(s.topPending).toBe('expired');
      expect(s.batches[0]?.daysLeft).toBe(-27);
    } finally {
      h.close();
    }
  });

  it('leaves out batches with no stock, and quarantined or damaged ones', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm-out',
            batchId: 'b-urg',
            productId: 'p-a',
            qtyBase: -100,
            movementType: 'return_supplier',
            reason: 'returned',
          },
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-exp', status: 'quarantined' } },
        h.ctx(),
      );
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.map((b) => b.batchId)).toEqual(['b-soon', 'b-watch']);
      expect(s.topPending).toBe('soon');
    } finally {
      h.close();
    }
  });

  it("ignores the owner's alert lead times: the tiers are fixed months", async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      for (const [scopeId, days] of [
        ['p-b', [400, 200, 100]],
        ['p-a', [30]],
      ] as const) {
        await h.bus.dispatch(
          {
            type: 'alert_rule.set',
            payload: {
              kind: 'expiry',
              scopeType: 'product',
              scopeId,
              active: true,
              params: { leads: leads(...days) },
            },
          },
          h.ctx(),
        );
      }
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.map((b) => [b.batchId, b.tier])).toEqual([
        ['b-exp', 'expired'],
        ['b-urg', 'urgent'],
        ['b-soon', 'soon'],
        ['b-watch', 'watch'],
      ]);
    } finally {
      h.close();
    }
  });

  it('a muted product stays quiet unless its stock is expired', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'expiry',
            scopeType: 'product',
            scopeId: 'p-a',
            active: false,
            params: { leads: leads(30) },
          },
        },
        h.ctx(),
      );
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.filter((b) => b.productId === 'p-a').map((b) => b.batchId)).toEqual([
        'b-exp',
      ]);
      // and an answer for the muted, near-expiry batch is refused
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-urg',
          tier: 'urgent',
          action: 'leave_on_shelf',
        }),
      ).rejects.toThrow(/switched off/);
    } finally {
      h.close();
    }
  });
});

describe('expiry.acknowledged', () => {
  it('records who and when, and clears the banner for that batch and tier', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      const done = await acknowledgeExpiry(h.bus, h.ctx({ actorUserId: 'usr-pharm' }), {
        batchId: 'b-urg',
        tier: 'urgent',
        action: 'leave_on_shelf',
        note: 'Selling this week',
      });
      expect(done).toBe(true);
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      const b = s.batches.find((x) => x.batchId === 'b-urg');
      expect(b?.needsResponse).toBe(false);
      expect(b?.ack).toMatchObject({
        tier: 'urgent',
        action: 'leave_on_shelf',
        by: 'usr-pharm',
        note: 'Selling this week',
      });
      expect(s.pending.urgent).toBe(0);
      const op = await h.db
        .selectFrom('ops')
        .selectAll()
        .where('type', '=', 'expiry.acknowledged')
        .executeTakeFirstOrThrow();
      expect(op.actor_user_id).toBe('usr-pharm');
    } finally {
      h.close();
    }
  });

  it('is idempotent: answering the same tier again writes nothing', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      const input = { batchId: 'b-soon', tier: 'soon' as const, action: 'discount' as const };
      expect(await acknowledgeExpiry(h.bus, h.ctx(), input)).toBe(true);
      expect(await acknowledgeExpiry(h.bus, h.ctx(), input)).toBe(false);
      expect(await acknowledgeExpiry(h.bus, h.ctx(), { ...input, action: 'leave_on_shelf' })).toBe(
        false,
      );
      const n = await h.db
        .selectFrom('ops')
        .select('id')
        .where('type', '=', 'expiry.acknowledged')
        .execute();
      expect(n).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it('brings the banner back when the batch moves to a more urgent tier', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await acknowledgeExpiry(h.bus, h.ctx(), {
        batchId: 'b-soon',
        tier: 'soon',
        action: 'leave_on_shelf',
      });
      // 2027-01-15 is `soon` on 2026-11-28 ...
      let s = await loadExpiryBanner(h.db, { asOfDateIso: '2026-11-30' });
      expect(s.batches.find((b) => b.batchId === 'b-soon')?.needsResponse).toBe(false);
      // ... and `urgent` a month later: the old answer no longer covers it.
      s = await loadExpiryBanner(h.db, { asOfDateIso: '2026-12-20' });
      const b = s.batches.find((x) => x.batchId === 'b-soon');
      expect(b?.tier).toBe('urgent');
      expect(b?.needsResponse).toBe(true);
      expect(s.pending.urgent).toBe(1);
      // Answering at the new tier is allowed (the old answer was a lower tier) ...
      expect(
        await acknowledgeExpiry(h.bus, asOf(h, '2026-12-20'), {
          batchId: 'b-soon',
          tier: 'urgent',
          action: 'return_to_supplier',
        }),
      ).toBe(true);
      s = await loadExpiryBanner(h.db, { asOfDateIso: '2026-12-20' });
      expect(s.batches.find((x) => x.batchId === 'b-soon')?.needsResponse).toBe(false);
      // ... and once expired it needs an answer again, however it was answered before.
      s = await loadExpiryBanner(h.db, { asOfDateIso: '2027-01-16' });
      expect(s.batches.find((x) => x.batchId === 'b-soon')?.tier).toBe('expired');
      expect(s.batches.find((x) => x.batchId === 'b-soon')?.needsResponse).toBe(true);
    } finally {
      h.close();
    }
  });

  it('refuses "leave on shelf" and "discount" for expired stock, and "write off" for the rest', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      for (const action of ['leave_on_shelf', 'discount'] as const) {
        await expect(
          acknowledgeExpiry(h.bus, h.ctx(), { batchId: 'b-exp', tier: 'expired', action }),
        ).rejects.toBeInstanceOf(ExpiryAckError);
      }
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-urg',
          tier: 'urgent',
          action: 'write_off',
        }),
      ).rejects.toBeInstanceOf(ExpiryAckError);
    } finally {
      h.close();
    }
  });

  it('keeps the banner for expired stock until it is quarantined, returned or written off', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await acknowledgeExpiry(h.bus, h.ctx(), {
        batchId: 'b-exp',
        tier: 'expired',
        action: 'quarantine',
      });
      let s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.find((b) => b.batchId === 'b-exp')?.needsResponse).toBe(true);
      expect(s.topPending).toBe('expired');
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-exp', status: 'quarantined' } },
        h.ctx(),
      );
      s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.some((b) => b.batchId === 'b-exp')).toBe(false);
      expect(s.topPending).toBe('urgent');
    } finally {
      h.close();
    }
  });

  it('refuses an answer for a tier the batch is not in, or a batch that does not exist', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-watch',
          tier: 'urgent',
          action: 'leave_on_shelf',
        }),
      ).rejects.toThrow(/different expiry tier/);
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-far',
          tier: 'watch',
          action: 'leave_on_shelf',
        }),
      ).rejects.toThrow(/not near expiry/);
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'nope',
          tier: 'watch',
          action: 'leave_on_shelf',
        }),
      ).rejects.toThrow(/Unknown batch/);
    } finally {
      h.close();
    }
  });

  it('refuses to answer for a batch that is not on the shelf, except how it left', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-urg', status: 'quarantined' } },
        h.ctx(),
      );
      await expect(
        acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-urg',
          tier: 'urgent',
          action: 'leave_on_shelf',
        }),
      ).rejects.toThrow(/no longer on the shelf/);
      // the record of the quarantine itself is accepted
      expect(
        await acknowledgeExpiry(h.bus, h.ctx(), {
          batchId: 'b-urg',
          tier: 'urgent',
          action: 'quarantine',
        }),
      ).toBe(true);
    } finally {
      h.close();
    }
  });

  it('returns or writes off the stock on hand NOW, not a stale count', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      // 30 units are sold elsewhere after the screen was loaded
      await h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: 'm-sold',
            batchId: 'b-urg',
            productId: 'p-a',
            qtyBase: -30,
            movementType: 'adjust',
            reason: 'sold elsewhere',
          },
        },
        h.ctx(),
      );
      const moved = await removeBatchStock(h.db, h.bus, h.ctx(), {
        batchId: 'b-urg',
        movementType: 'return_supplier',
        movementId: 'm-ret',
        reason: 'returned',
      });
      expect(moved).toBe(70);
      const level = await h.db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'b-urg')
        .executeTakeFirstOrThrow();
      expect(level.qty_base).toBe(0);
      // nothing left: a second return is refused rather than going negative
      await expect(
        removeBatchStock(h.db, h.bus, h.ctx(), {
          batchId: 'b-urg',
          movementType: 'return_supplier',
          movementId: 'm-ret2',
          reason: 'again',
        }),
      ).rejects.toThrow(/no stock left/);
      // a quarantined batch is not on sale either
      await h.bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId: 'b-exp', status: 'quarantined' } },
        h.ctx(),
      );
      await expect(
        removeBatchStock(h.db, h.bus, h.ctx(), {
          batchId: 'b-exp',
          movementType: 'expire_writeoff',
          movementId: 'm-wo',
          reason: 'x',
        }),
      ).rejects.toThrow(/not on sale/);
    } finally {
      h.close();
    }
  });

  it('stores the real quantity and refuses the reserved kind for other movements', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await removeBatchStock(h.db, h.bus, h.ctx(), {
        batchId: 'b-soon',
        movementType: 'expire_writeoff',
        movementId: 'm-wo-real',
        reason: 'x',
      });
      const op = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'stock.moved')
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      const p = JSON.parse(op.payload) as { qtyBase: number; refType: string };
      expect(p.qtyBase).toBe(-100);
      expect(p.refType).toBe('expiry_banner');
      await expect(
        h.bus.dispatch(
          {
            type: 'stock.moved',
            payload: {
              movementId: 'm-bad',
              batchId: 'b-urg',
              productId: 'p-a',
              qtyBase: -1,
              movementType: 'adjust',
              refType: 'expiry_banner_all',
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/return or a write-off/);
    } finally {
      h.close();
    }
  });

  it('needs the stock.adjust permission', () => {
    const reqs = requiredPermissions('expiry.acknowledged', {});
    expect(reqs.map((r) => r.permission)).toEqual(['stock.adjust']);
  });

  it('survives a projection rebuild', async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      await acknowledgeExpiry(h.bus, h.ctx({ actorUserId: 'usr-owner' }), {
        batchId: 'b-urg',
        tier: 'urgent',
        action: 'discount',
      });
      const before = await h.db.selectFrom('expiry_acks').selectAll().execute();
      await rebuildProjections(h.db);
      const after = await h.db.selectFrom('expiry_acks').selectAll().execute();
      expect(after).toEqual(before);
      expect(after[0]?.ack_by).toBe('usr-owner');
    } finally {
      h.close();
    }
  });
});

describe('expiry banner performance (PLAN §4.1)', () => {
  it('reads 20,000 batches in well under half a second (index in place)', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-big');
      // 20,000 batches spread over ten years, bulk-written straight into the projections.
      await h.db.transaction().execute(async (trx) => {
        for (let i = 0; i < 20_000; i += 1) {
          const day = new Date(Date.UTC(2025, 0, 1) + (i % 3650) * 86_400_000)
            .toISOString()
            .slice(0, 10);
          await sql`INSERT INTO batches (id, product_id, batch_no, expiry_date, cost_per_base_unit, received_at, status)
                    VALUES (${`bx-${String(i)}`}, 'p-big', ${`N${String(i)}`}, ${day}, 100, '2025-01-01T00:00:00Z', 'available')`.execute(
            trx,
          );
          await sql`INSERT INTO stock_levels (batch_id, product_id, qty_base) VALUES (${`bx-${String(i)}`}, 'p-big', 10)`.execute(
            trx,
          );
        }
      });
      const idx = await sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_batches_expiry'`.execute(
        h.db,
      );
      expect(idx.rows).toHaveLength(1);
      const t0 = performance.now();
      const s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      const ms = performance.now() - t0;
      expect(s.batches.length).toBeGreaterThan(0);
      // Measured at about 50 ms in Node; the real guard is the cold-start test.
      expect(ms).toBeLessThan(500);
    } finally {
      h.close();
    }
  }, 60_000);
});

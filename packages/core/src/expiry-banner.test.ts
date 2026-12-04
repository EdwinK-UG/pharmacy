import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  acknowledgeExpiry,
  allowedActions,
  bannerSummary,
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
    const c = tierCutoffs('2026-11-28', null);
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
    expect(tierCutoffs('2026-12-31', null).urgent).toBe('2027-01-31');
    expect(tierCutoffs('2026-11-30', null).soon).toBe('2027-01-30');
    expect(tierCutoffs('2027-01-31', null).urgent).toBe('2027-02-28');
  });

  it("follows the owner's lead times (180/90/30 days)", () => {
    const c = tierCutoffs('2026-11-28', leads(180, 90, 30));
    expect(c).toEqual({ urgent: '2026-12-28', soon: '2027-02-26', watch: '2027-05-27' });
    expect(bannerTierOf('2026-12-28', '2026-11-28', c)).toBe('urgent');
    expect(bannerTierOf('2026-12-29', '2026-11-28', c)).toBe('soon');
    expect(bannerTierOf('2027-02-27', '2026-11-28', c)).toBe('watch');
    expect(bannerTierOf('2027-05-27', '2026-11-28', c)).toBe('watch');
    expect(bannerTierOf('2027-05-28', '2026-11-28', c)).toBeNull();
  });

  it('copes with fewer or more lead times than three', () => {
    expect(tierCutoffs('2026-11-28', leads(60))).toEqual({
      urgent: '2027-01-27',
      soon: '2027-01-27',
      watch: '2027-01-27',
    });
    const two = tierCutoffs('2026-11-28', leads(60, 14));
    expect(two.urgent).toBe('2026-12-12');
    expect(two.soon).toBe('2027-01-27');
    expect(two.watch).toBe('2027-01-27');
    const four = tierCutoffs('2026-11-28', leads(365, 180, 90, 30));
    expect(four.urgent).toBe('2026-12-28');
    expect(four.soon).toBe('2027-02-26');
    expect(four.watch).toBe('2027-11-28');
  });

  it('never tiers a batch with no expiry date', () => {
    expect(bannerTierOf('9999-12-31', '2026-11-28', tierCutoffs('2026-11-28', null))).toBeNull();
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
    expect(bannerSummary({ expired: 1, urgent: 1, soon: 0, watch: 4 }, '6 months')).toBe(
      '1 batch expired · 1 expires within 1 month · 4 within 6 months',
    );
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

  it("uses the owner's expiry rule for that product, and a muted product stays quiet unless expired", async () => {
    const h = await setupHarness();
    try {
      await seed(h);
      // p-b: 400/200/100 days -> its Feb batch (74 days away) is `urgent`? No: 74 <= 100 yes.
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'expiry',
            scopeType: 'product',
            scopeId: 'p-b',
            active: true,
            params: { leads: leads(400, 200, 100) },
          },
        },
        h.ctx(),
      );
      let s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      expect(s.batches.find((b) => b.batchId === 'b-watch')?.tier).toBe('urgent');
      expect(s.batches.find((b) => b.batchId === 'b-soon')?.tier).toBe('urgent');
      // 2028-06-01 is 551 days away: beyond the widest lead.
      expect(s.batches.some((b) => b.batchId === 'b-far')).toBe(false);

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
      s = await loadExpiryBanner(h.db, { asOfDateIso: TEST_ASOF });
      // muted p-a: the expired batch still shows (safety), the near one does not.
      expect(s.batches.filter((b) => b.productId === 'p-a').map((b) => b.batchId)).toEqual([
        'b-exp',
      ]);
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
  it('reads 20,000 batches with the expiry index in place, well inside a frame budget', async () => {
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
      // Node here, with plenty of headroom for a 4x slower PC; the real guard is the cold-start test.
      expect(ms).toBeLessThan(1500);
    } finally {
      h.close();
    }
  }, 60_000);
});

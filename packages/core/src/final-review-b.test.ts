import { describe, expect, it } from 'vitest';
import { formatHlc } from './hlc.js';
import { GENESIS_HASH, computeOpHash } from './hash-chain.js';
import { verifyLedgerIntegrity } from './projections.js';
import { setupHarness } from './test-harness.js';
import type { Op } from './command-bus.js';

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

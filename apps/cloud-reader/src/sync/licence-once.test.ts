/**
 * R2-S4 (review #159): the Worker and the tenant Durable Object check a pharmacy's licence once per
 * isolate, not on every request. The licence check under the memo is counted here; made-up
 * licences only.
 */
import { newSyncKey } from '@dawa/sync';
import { describe, expect, it, vi } from 'vitest';
import { chain } from '@dawa/sync/testkit';

const checks = vi.hoisted(() => ({ n: 0, direct: 0 }));
vi.mock('@dawa/licensing', async (importOriginal) => {
  const m = await importOriginal<typeof import('@dawa/licensing')>();
  return {
    ...m,
    // Relay code that checked a licence without the memo would land here (the cloud client
    // checks none).
    verifyLicence: (...args: Parameters<typeof m.verifyLicence>) => {
      checks.direct += 1;
      return m.verifyLicence(...args);
    },
    // The memo the relay builds (licence-check.ts) counts the checks it really runs.
    memoizeVerifyLicence: (max?: number) =>
      m.memoizeVerifyLicence(max, (raw, keys, options) => {
        checks.n += 1;
        return m.verifyLicence(raw, keys, options);
      }),
  };
});

const { syncLicence, syncRig } = await import('./test-sync.js');
const { licenceBody } = await import('../test-helpers.js');

describe('the relay checks a licence once (R2-S4)', () => {
  it('signed requests, a push and a licence revision each check a licence text once', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const before = checks.n;
    const first = await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    expect(first.status).toBe(200);
    // The Worker's licence check goes through the memo: one real check.
    expect(checks.n - before).toBe(1);
    const second = await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    expect(second.status).toBe(200);
    const a = await rig.client('dev-1', newSyncKey());
    await a.push(await chain('dev-1', 1, 3));
    // Same licence text and keys: no second check, in the Worker or the Durable Object.
    expect(checks.n - before).toBe(1);
    // A newer revision, handed over twice: the Worker and then the Durable Object read it, and
    // only its first reading is a real check.
    const v2 = syncLicence({ revision: 2, devices: licenceBody().devices });
    for (let i = 0; i < 2; i += 1) {
      const res = await rig.send(
        new Request('https://reader.test/v1/sync/revision', {
          method: 'POST',
          headers: { 'content-length': String(v2.length) },
          body: v2,
        }),
      );
      expect(res.status).toBe(200);
    }
    expect(checks.n - before).toBe(2);
    expect(checks.direct).toBe(0);
  });
});

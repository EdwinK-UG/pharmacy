import { describe, expect, it } from 'vitest';
import { runAlertEvaluation } from './alerts.js';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import {
  hasUsableCredentialHash,
  hashSecret,
  isLockedCredentialHash,
  LOCKED_CREDENTIAL_HASH,
  parseCredentialHash,
  verifySecret,
} from './credentials.js';
import { redactCredentials } from './data-export.js';
import {
  REDACTABLE_OP_TYPES,
  verifyHashChain,
  computeOpHash,
  GENESIS_HASH,
  sha256Hex,
  type ChainedOp,
} from './hash-chain.js';
import { canonicalJson } from './canonical.js';
import { READ_ONLY_ALLOWED_OPS } from './licence-gate.js';
import { SYSTEM_PRINCIPAL_ID } from './permissions.js';
import { rebuildProjections } from './projections.js';
import { setupHarness, TEST_NOW, type TestHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const AT = new Date(TEST_NOW).toISOString();
const DIGEST = `sha256:${'a'.repeat(64)}`;
const HOUR = 3_600_000;

async function withUsers(): Promise<TestHarness> {
  const h = await setupHarness();
  for (const [id, role] of [
    ['usr-owner', 'owner'],
    ['usr-pharm', 'pharmacist'],
    ['usr-cash', 'cashier'],
  ] as const) {
    await h.bus.dispatch(
      {
        type: 'user.created',
        payload: await buildUserCreatedPayload(
          {
            userId: id,
            displayName: id,
            role,
            pin: '1111',
            password: role === 'cashier' ? null : 'password-123',
            createdAt: AT,
          },
          { pin: FAST, password: FAST },
        ),
      },
      h.ctx({ actorUserId: 'usr-owner' }),
    );
  }
  return h;
}

const completed = (at: string, backupId = 'bk-1', destination: 'file' | 'gdrive' = 'file') => ({
  type: 'backup.completed' as const,
  payload: { backupId, destination, at, bytes: 10, opCount: 5, contentDigest: DIGEST },
});

describe('the locked credential placeholder', () => {
  it('has the exact format of a hash, so every schema and rebuild accepts it, but matches nothing', async () => {
    expect(parseCredentialHash(LOCKED_CREDENTIAL_HASH)).not.toBeNull();
    expect(isLockedCredentialHash(LOCKED_CREDENTIAL_HASH)).toBe(true);
    expect(hasUsableCredentialHash(LOCKED_CREDENTIAL_HASH)).toBe(false);
    expect(hasUsableCredentialHash(null)).toBe(false);
    expect(hasUsableCredentialHash(await hashSecret('1234', FAST))).toBe(true);
    for (const guess of [
      '',
      '0000',
      '1234',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      LOCKED_CREDENTIAL_HASH,
    ]) {
      expect(await verifySecret(guess, LOCKED_CREDENTIAL_HASH)).toBe(false);
    }
  });

  it('redactCredentials can use it as the replacement and leaves an already-locked value alone', async () => {
    const real = await hashSecret('1234', FAST);
    const a = redactCredentials({ pinHash: real, x: [real], n: 1 }, LOCKED_CREDENTIAL_HASH);
    expect(a).toEqual({
      value: { pinHash: LOCKED_CREDENTIAL_HASH, x: [LOCKED_CREDENTIAL_HASH], n: 1 },
      redacted: true,
    });
    expect(redactCredentials(a.value, LOCKED_CREDENTIAL_HASH).redacted).toBe(false);
    // the export's default marker is unchanged
    expect(redactCredentials({ h: real }).value).toEqual({ h: '[redacted]' });
    // an export writes the marker for the placeholder too, without calling it redacted
    expect(redactCredentials({ h: LOCKED_CREDENTIAL_HASH })).toEqual({
      value: { h: '[redacted]' },
      redacted: false,
    });
  });
});

describe('backup ops: who may record them, and the licence', () => {
  it('only an owner (backup.manage) or the system principal may record a backup', async () => {
    const h = await withUsers();
    await h.bus.dispatch(completed(AT), h.ctx({ actorUserId: 'usr-owner' }));
    await h.bus.dispatch(completed(AT, 'bk-2'), h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID }));
    for (const who of ['usr-pharm', 'usr-cash']) {
      await expect(
        h.bus.dispatch(completed(AT, `bk-${who}`), h.ctx({ actorUserId: who })),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
    }
  });

  it('the system principal still cannot do anything else (no sale, no sign-in-like op)', async () => {
    const h = await withUsers();
    await expect(
      h.bus.dispatch(
        { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 9 } },
        h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID }),
      ),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(
      h.bus.dispatch(
        completed(AT),
        h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID, approverUserId: 'usr-owner' }),
      ),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('backing up and restoring stay possible when the licence is read-only ("export always works")', () => {
    expect(READ_ONLY_ALLOWED_OPS.has('backup.completed')).toBe(true);
    expect(READ_ONLY_ALLOWED_OPS.has('ledger.restored')).toBe(true);
  });

  it('keeps the last backup per destination, latest snapshot wins, and replays identically', async () => {
    const h = await withUsers();
    const t = (hours: number) => new Date(TEST_NOW - hours * HOUR).toISOString();
    await h.bus.dispatch(completed(t(30), 'bk-a', 'file'), h.ctx({ actorUserId: 'usr-owner' }));
    await h.bus.dispatch(completed(t(5), 'bk-b', 'file'), h.ctx({ actorUserId: 'usr-owner' }));
    await h.bus.dispatch(
      completed(t(40), 'bk-late-arrival', 'file'),
      h.ctx({ actorUserId: 'usr-owner' }),
    );
    await h.bus.dispatch(completed(t(2), 'bk-d', 'gdrive'), h.ctx({ actorUserId: 'usr-owner' }));
    const read = () =>
      h.db.selectFrom('backup_status').selectAll().orderBy('destination').execute();
    const before = await read();
    expect(before.map((r) => [r.destination, r.backup_id])).toEqual([
      ['file', 'bk-b'],
      ['gdrive', 'bk-d'],
    ]);
    await rebuildProjections(h.db);
    expect(await read()).toEqual(before);
  });
});

describe('backup overdue alert (M08 alerts engine)', () => {
  const ctxAt = (h: TestHarness, nowMs: number) =>
    h.ctx({ nowMs, actorUserId: SYSTEM_PRINCIPAL_ID });
  const open = (h: TestHarness) =>
    h.db.selectFrom('alerts').selectAll().where('kind', '=', 'backup').execute();

  it('stays quiet on a new install, warns once the threshold passes, then goes critical', async () => {
    const h = await withUsers();
    const first = await h.db
      .selectFrom('ops')
      .select('hlc')
      .orderBy('hlc')
      .executeTakeFirstOrThrow();
    const t0 = Number(first.hlc.split('-')[0]);
    const run = (ms: number) => runAlertEvaluation(h.db, h.bus, ctxAt(h, ms));

    await run(t0 + 10 * HOUR);
    expect(await open(h)).toHaveLength(0);

    await run(t0 + 49 * HOUR); // default threshold 48 h
    let rows = await open(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'open',
      severity: 'warning',
      tier: 1,
      dedupe_key: 'backup:overdue',
    });
    expect(rows[0]?.title).toBe('No backup has been made yet');

    await run(t0 + 49 * HOUR + 1000); // same state: no new alert
    expect(await open(h)).toHaveLength(1);

    await run(t0 + 150 * HOUR); // 3 x threshold
    rows = await open(h);
    expect(rows[0]).toMatchObject({ severity: 'critical', tier: 2 });
  });

  it('resolves itself the moment a backup finishes, and returns when it is overdue again', async () => {
    const h = await withUsers();
    const first = await h.db
      .selectFrom('ops')
      .select('hlc')
      .orderBy('hlc')
      .executeTakeFirstOrThrow();
    const t0 = Number(first.hlc.split('-')[0]);
    await runAlertEvaluation(h.db, h.bus, ctxAt(h, t0 + 60 * HOUR));
    expect((await open(h))[0]?.status).toBe('open');

    const backedUpAt = t0 + 61 * HOUR;
    await h.bus.dispatch(
      completed(new Date(backedUpAt).toISOString(), 'bk-ok', 'gdrive'),
      ctxAt(h, backedUpAt + 10),
    );
    await runAlertEvaluation(h.db, h.bus, ctxAt(h, backedUpAt + 20));
    expect((await open(h))[0]?.status).toBe('resolved');

    await runAlertEvaluation(h.db, h.bus, ctxAt(h, backedUpAt + 49 * HOUR));
    const rows = await open(h);
    expect(rows[0]?.status).toBe('open');
    expect(rows[0]?.title).toBe('Backups are overdue');
    const data = JSON.parse(rows[0]?.data_json ?? '{}') as { hoursAgo: number };
    expect(data.hoursAgo).toBe(49);
  });

  it('the owner can change the threshold (backup.overdueAfterHours)', async () => {
    const h = await withUsers();
    const first = await h.db
      .selectFrom('ops')
      .select('hlc')
      .orderBy('hlc')
      .executeTakeFirstOrThrow();
    const t0 = Number(first.hlc.split('-')[0]);
    await h.bus.dispatch(
      { type: 'setting.changed', payload: { key: 'backup.overdueAfterHours', value: 6 } },
      h.ctx({ actorUserId: 'usr-owner' }),
    );
    await runAlertEvaluation(h.db, h.bus, ctxAt(h, t0 + 7 * HOUR));
    expect(await open(h)).toHaveLength(1);
  });
});

describe('hash chain: link-only verification is narrow', () => {
  async function chain(types: string[]): Promise<ChainedOp[]> {
    const ops: ChainedOp[] = [];
    let prev = GENESIS_HASH;
    for (const [i, type] of types.entries()) {
      const base = {
        id: `op-${String(i)}`,
        tenantId: 't',
        branchId: 'b',
        deviceId: 'd',
        seq: i + 1,
        hlc: `${String(1000 + i)}-0000-d`,
        actorUserId: 'u',
        type,
        payload: { n: i },
        schemaVersion: 1,
        prevHash: prev,
      };
      const hash = await computeOpHash(base);
      ops.push({ ...base, hash });
      prev = hash;
    }
    return ops;
  }

  it('skips the content hash only for credential op types, still checks seq, links and the recorded payload digest', async () => {
    expect([...REDACTABLE_OP_TYPES].sort()).toEqual(['user.created', 'user.credential_set']);
    const ops = await chain(['user.created', 'sale.completed', 'user.credential_set']);
    // the backup replaced the payloads; it recorded their digest
    const edited = ops.map((o) => ({ ...o, payload: { n: 99 } }));
    const digest = await sha256Hex(canonicalJson({ n: 99 }));
    const only = new Map([
      ['op-0', digest],
      ['op-1', digest],
      ['op-2', digest],
    ]);
    const res = await verifyHashChain(edited, undefined, { linkOnlyOps: only });
    expect(res.linkOnlyCount).toBe(2);
    expect(res.errors.map((e) => e.opId)).toEqual(['op-1']); // the sale edit is still caught
    // a broken link on a link-only op is caught
    const broken = ops.map((o, i) => (i === 1 ? { ...o, prevHash: 'e'.repeat(64) } : o));
    const res2 = await verifyHashChain(broken, undefined, { linkOnlyOps: only });
    expect(res2.valid).toBe(false);
    // editing a restored credential op AFTER the restore changes its digest: caught
    const forged = edited.map((o, i) =>
      i === 0 ? { ...o, payload: { n: 99, role: 'owner' } } : o,
    );
    const res3 = await verifyHashChain(forged, undefined, { linkOnlyOps: only });
    expect(res3.errors.some((e) => e.opId === 'op-0' && e.reason === 'hash_mismatch')).toBe(true);
  });
});

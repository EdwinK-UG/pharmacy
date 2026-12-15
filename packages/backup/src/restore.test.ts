import {
  AuthService,
  AttemptLimiter,
  buildCredentialPayload,
  checkpointPosition,
  CommandBus,
  hasUsableCredentialHash,
  hashSecret,
  loadPrescriptionImage,
  LOCKED_CREDENTIAL_HASH,
  LOCKED_SIGNING_KEY_WRAP,
  listSyncConflicts,
  makeSigningKey,
  rebuildProjections,
  SignatureNeededError,
  signOpMessage,
  storePrescriptionImage,
  scrubbedUpsertPayload,
  takeCheckpoint,
  verifyLedgerIntegrity,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { fromUtf8 } from './bytes.js';
import { createBackupKeys, keyringOf, openBackup, unlockKeyring } from './container.js';
import { dataKeyCheck } from './crypto.js';
import { applySegments, buildSegment } from './segments.js';
import { canonicalJson, sha256Hex } from '@dawa/core';
import { RestoreVerificationError } from './errors.js';
import { repairRestoreRecords, replaceDatabase } from './restore.js';
import {
  createFileBackup,
  driveStateAfterRestore,
  driveStateAtHead,
  EMPTY_DRIVE_STATE,
  restoreFromBackup,
  runDriveCycle,
} from './service.js';
import { GDriveTransport, MemoryDriveApi } from './drive.js';
import { createSnapshot, dbContentDigest, listTables, parseSnapshot } from './snapshot.js';
import { CHEAP_KDF, newLedger, populate, type Ledger } from './testkit.js';

const PASS = 'a long backup passphrase';
const open: Ledger[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

async function source(): Promise<{
  l: Ledger;
  keys: Awaited<ReturnType<typeof createBackupKeys>>;
}> {
  const l = await newLedger('dev-old');
  open.push(l);
  await populate(l);
  const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
  return { l, keys };
}

async function freshInstall(deviceId = 'dev-new'): Promise<Ledger> {
  const l = await newLedger(deviceId);
  open.push(l);
  return l;
}

async function backupOf(l: Ledger, keys: Awaited<ReturnType<typeof createBackupKeys>>) {
  return createFileBackup({
    db: l.db,
    bus: l.bus,
    deviceId: l.deviceId,
    keyset: keys.keyset,
    actorUserId: 'usr-owner',
  });
}

async function restoreInto(target: Ledger, bytes: Uint8Array, credential: { passphrase: string }) {
  return restoreFromBackup({
    bytes,
    credential,
    destination: 'file',
    db: target.db,
    makeBus: () => CommandBus.open(target.db, target.deviceId, 'unenforced'),
    deviceId: target.deviceId,
  });
}

describe('snapshot: credentials never leave the device', () => {
  it('replaces every PIN and password hash, in users and in op payloads', async () => {
    const { l } = await source();
    // sanity: the live database does hold real hashes
    const live = await sql<{
      n: number;
    }>`SELECT COUNT(*) AS n FROM users WHERE pin_hash LIKE 'scrypt$1024%'`.execute(l.db);
    expect(Number(live.rows[0]?.n)).toBeGreaterThan(0);

    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-old',
      nowMs: Date.now(),
      backupId: 'bk-1',
    });
    const text = fromUtf8(snap.plaintext);
    const hashes = text.match(/scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+/g) ?? [];
    expect(hashes.length).toBeGreaterThan(0);
    expect(new Set(hashes)).toEqual(new Set([LOCKED_CREDENTIAL_HASH]));
    expect(snap.meta.credentialsExcluded).toBe(true);
    // user.created x2 and user.credential_set x1 carried hashes
    expect(Object.keys(snap.meta.redactedOps)).toHaveLength(3);
  });

  it('carries the licence-ID watermark the same way every export does', async () => {
    const { l } = await source();
    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-old',
      nowMs: Date.now(),
      backupId: 'bk-wm',
      verifiedLicenceId: 'lic_TEST123',
    });
    expect(snap.meta.export.format).toBe('dawa-export');
    expect(snap.meta.export.licence).toEqual({ licenceId: 'lic_TEST123', verified: true });
    expect(snap.meta.export.watermark.tag).toMatch(/^wm_[0-9a-f]{16}$/);
    expect(snap.meta.export.watermark.kind).toBe('backup');
  });
});

describe('restore on a fresh install', () => {
  it('replaces the whole database; the content digest is identical to the source', async () => {
    const { l, keys } = await source();
    const digestBefore = await dbContentDigest(l.db);
    const taken = await backupOf(l, keys);
    expect(taken.meta.contentDigest).toBe(digestBefore);

    const target = await freshInstall();
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.summary.schemaChanged).toBe(false);
    expect(result.summary.integrity.valid).toBe(true);
    // the restored database, read independently, hashes to the same value as the backup
    // (the ledger.restored record is appended afterwards, so compare the table sets that matter)
    for (const table of [
      'products',
      'batches',
      'stock_levels',
      'sales',
      'sale_lines',
      'payments',
      'settings',
      'users',
    ] as const) {
      const a = await sql`SELECT * FROM ${sql.table(table)} ORDER BY 1`.execute(l.db);
      const b = await sql`SELECT * FROM ${sql.table(table)} ORDER BY 1`.execute(target.db);
      const strip = (rows: unknown[]) => JSON.stringify(rows).replace(/scrypt\$[^"]+/g, 'H');
      expect(strip(b.rows)).toBe(strip(a.rows));
    }
    const opsA = await l.db.selectFrom('ops').select(['id', 'hash']).orderBy('id').execute();
    const opsB = await target.db
      .selectFrom('ops')
      .select(['id', 'hash'])
      .where('type', '<>', 'ledger.restored')
      .orderBy('id')
      .execute();
    expect(opsB).toEqual(opsA.filter((o) => opsB.some((x) => x.id === o.id)));
    // the one op the source wrote after the snapshot is the backup.completed record of the backup itself
    expect(opsB.length).toBe(opsA.length - 1);
    expect(opsA.filter((o) => !opsB.some((x) => x.id === o.id))).toHaveLength(1);
  });

  it('a backup holding its own emptied patient record and a forged waiting row is refused (ADR-025 §2)', async () => {
    const { l, keys } = await source();
    const op = await l.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: {
          patientId: 'pat-1',
          createdAt: new Date().toISOString(),
          fields: { name: 'Sim Patient Nakato' },
        },
      },
      l.ctx(),
    );
    // Emptied in the file, with a row claiming it only waits for another device's erase.
    await l.db
      .updateTable('ops')
      .set({ payload: canonicalJson(scrubbedUpsertPayload('pat-1', op.payload.createdAt)) })
      .where('id', '=', op.id)
      .execute();
    await l.db
      .insertInto('sync_local')
      .values({
        key: `scrub_pending:${op.id}`,
        value: JSON.stringify({ deviceId: l.deviceId, hash: op.hash }),
      })
      .execute();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await expect(restoreInto(target, taken.bytes, { passphrase: PASS })).rejects.toBeInstanceOf(
      RestoreVerificationError,
    );
    // The fresh install is left as it was.
    expect(await target.db.selectFrom('ops').select('id').execute()).toEqual([]);
  });

  it("projection checkpoints are never backed up, and a restore drops the target's (ADR-025 §7)", async () => {
    const { l, keys } = await source();
    expect(await takeCheckpoint(l.db)).toBe(true);
    const taken = await backupOf(l, keys);
    expect((await listTables(l.db)).some((t) => t.name.startsWith('ckpt_'))).toBe(false);
    const target = await freshInstall();
    await target.bus.dispatch(
      { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 5 } },
      target.ctx(),
    );
    expect(await takeCheckpoint(target.db)).toBe(true);
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.summary.integrity.valid).toBe(true);
    expect(await checkpointPosition(target.db)).toBeNull();
  });

  it('device-only tables stay on their device: not backed up, not cleared by a restore', async () => {
    const { l, keys } = await source();
    const row = {
      key: 'u-1',
      failures: 2,
      lock_remaining_ms: 0,
      updated_at: '2026-01-01T00:00:00Z',
    };
    await l.db.insertInto('local_sign_in_attempts').values(row).execute();
    expect((await listTables(l.db)).some((t) => t.name.startsWith('local_'))).toBe(false);
    const taken = await backupOf(l, keys);
    expect(Object.keys(taken.meta.tables)).not.toContain('local_sign_in_attempts');
    const target = await freshInstall();
    const own = { ...row, key: 'u-2', failures: 4 };
    await target.db.insertInto('local_sign_in_attempts').values(own).execute();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(await target.db.selectFrom('local_sign_in_attempts').selectAll().execute()).toEqual([
      own,
    ]);
  });

  it("a restore never copies the replaced ledger's rows into the checkpoint journal (privacy)", async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await target.bus.dispatch(
      { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 5 } },
      target.ctx(),
    );
    expect(await takeCheckpoint(target.db)).toBe(true);
    // A probe outside the restore's reach (TEMP objects are not in its table list): it records
    // every old image the journal takes while the restore runs.
    await sql`CREATE TEMP TABLE journal_probe (tbl TEXT)`.execute(target.db);
    for (const t of ['settings', 'users', 'patients', 'products']) {
      await sql
        .raw(
          `CREATE TEMP TRIGGER probe_${t} AFTER INSERT ON main.ckpt_old_${t}
           BEGIN INSERT INTO journal_probe VALUES ('${t}'); END`,
        )
        .execute(target.db);
    }
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.summary.integrity.valid).toBe(true);
    const probed = await sql<{ n: number }>`SELECT count(*) AS n FROM journal_probe`.execute(
      target.db,
    );
    expect(Number(probed.rows[0]?.n)).toBe(0);
    expect(await checkpointPosition(target.db)).toBeNull();
  });

  it('the ledger.restored record is on the new device chain and the whole ledger still verifies', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });

    const rec = await target.db.selectFrom('ledger_restores').selectAll().executeTakeFirstOrThrow();
    expect(rec.restore_id).toBe(result.restoreId);
    expect(rec.source_device_id).toBe('dev-old');
    expect(rec.content_digest).toBe(taken.meta.contentDigest);
    const redacted = await target.db.selectFrom('redacted_ops').select('op_id').execute();
    expect(redacted.map((r) => r.op_id).sort()).toEqual(Object.keys(taken.meta.redactedOps).sort());
    const restoredOp = await target.db
      .selectFrom('ops')
      .selectAll()
      .where('type', '=', 'ledger.restored')
      .executeTakeFirstOrThrow();
    expect(restoredOp.device_id).toBe('dev-new');
    expect(restoredOp.seq).toBe(1);

    const integrity = await verifyLedgerIntegrity(target.db);
    expect(integrity.valid).toBe(true);
    expect(integrity.linkOnlyOps).toBe(3);
    // The backup.completed record was written on the source AFTER the snapshot, so it is not in it.
    expect(await target.db.selectFrom('backup_status').selectAll().execute()).toEqual([]);
  });

  it('leaves nobody able to sign in: PINs and passwords were never in the backup', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    const auth = new AuthService(
      target.db,
      new AttemptLimiter({ get: () => null, set: () => undefined }),
    );
    const users = await auth.listUsers();
    expect(users.map((u) => u.displayName).sort()).toEqual(['Cara Cashier', 'Olivia Owner']);
    expect(users.every((u) => !u.hasPin && !u.hasPassword)).toBe(true);
    expect(await auth.verifyPin('usr-owner', '1234')).toMatchObject({
      ok: false,
      reason: 'no_credential',
    });
    expect(await auth.verifyPassword('usr-owner', 'owner-pass-1')).toMatchObject({
      ok: false,
      reason: 'no_credential',
    });
    // the source still signs in with its real PIN
    const src = new AuthService(
      l.db,
      new AttemptLimiter({ get: () => null, set: () => undefined }),
    );
    expect(await src.verifyPin('usr-owner', '1234')).toMatchObject({ ok: true });
    const row = await target.db
      .selectFrom('users')
      .select('pin_hash')
      .where('id', '=', 'usr-owner')
      .executeTakeFirstOrThrow();
    expect(hasUsableCredentialHash(row.pin_hash)).toBe(false);
  });

  it('an owner then sets a new PIN through the ordinary command path and signs in', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.ownerIds).toEqual(['usr-owner']);
    const bus = await CommandBus.open(target.db, 'dev-new', 'unenforced');
    const { buildCredentialPayload } = await import('@dawa/core');
    await bus.dispatch(
      {
        type: 'user.credential_set',
        payload: await buildCredentialPayload(
          'usr-owner',
          'pin',
          '5555',
          new Date().toISOString(),
          {
            pin: { N: 1024, r: 8, p: 1 },
            password: { N: 1024, r: 8, p: 1 },
          },
        ),
      },
      target.ctx({ actorUserId: 'usr-owner' }),
    );
    const auth = new AuthService(
      target.db,
      new AttemptLimiter({ get: () => null, set: () => undefined }),
    );
    expect(await auth.verifyPin('usr-owner', '5555')).toMatchObject({ ok: true });
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('a projection rebuild after restore reproduces the restored tables exactly (any row order)', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    const rows = async (t: string) =>
      (await sql<Record<string, unknown>>`SELECT * FROM ${sql.table(t)}`.execute(target.db)).rows
        .map((r) => JSON.stringify(r))
        .sort();
    const tables = [
      'products',
      'batches',
      'stock_levels',
      'sales',
      'sale_lines',
      'payments',
      'settings',
      'users',
      'redacted_ops',
      'ledger_restores',
    ];
    const before = await Promise.all(tables.map(rows));
    await rebuildProjections(target.db);
    expect(await Promise.all(tables.map(rows))).toEqual(before);
  });

  it('restores from the recovery key too, and a wrong passphrase changes nothing', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await expect(
      restoreInto(target, taken.bytes, { passphrase: 'wrong wrong wrong' }),
    ).rejects.toMatchObject({
      name: 'WrongKeyError',
    });
    expect((await target.db.selectFrom('ops').selectAll().execute()).length).toBe(0);
    const { parseRecoveryKey } = await import('./recovery-key.js');
    const result = await restoreFromBackup({
      bytes: taken.bytes,
      credential: { recoveryKey: parseRecoveryKey(keys.recoveryWords.join(' ')) },
      destination: 'file',
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(result.summary.integrity.valid).toBe(true);
    // the keyset recovered from the file lets this PC keep backing up under the same keys
    expect(result.keyset.dataKeyHex).toBe(keys.keyset.dataKeyHex);
  });

  it('a damaged backup (flipped bit) is refused and the existing data is untouched', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await populate(target, { products: 5 }).catch(() => undefined);
    const before = await dbContentDigest(target.db);
    const bad = taken.bytes.slice();
    bad[bad.length - 20] = (bad[bad.length - 20] ?? 0) ^ 1;
    await expect(restoreInto(target, bad, { passphrase: PASS })).rejects.toMatchObject({
      name: 'BackupCorruptError',
    });
    expect(await dbContentDigest(target.db)).toBe(before);
  });
});

describe('restore is atomic and verified', () => {
  it('rolls back when the restored content does not match the manifest', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const snap = parseSnapshot(opened.plaintext);
    // alter one product row after the manifest was made
    const products = snap.tables.get('products');
    if (!products) throw new Error('no products');
    const nameCol = products.columns.indexOf('brand_name');
    const row = products.rows[0];
    if (!row) throw new Error('no row');
    row[nameCol] = 'TAMPERED';

    const target = await freshInstall();
    await populate(target, { products: 5 });
    const before = await dbContentDigest(target.db);
    await expect(replaceDatabase(target.db, snap)).rejects.toBeInstanceOf(RestoreVerificationError);
    expect(await dbContentDigest(target.db)).toBe(before);
  });

  it('rolls back when the ledger chain is broken, even for a backup from an older schema', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const snap = parseSnapshot(opened.plaintext);
    const ops = snap.tables.get('ops');
    if (!ops) throw new Error('no ops');
    const iType = ops.columns.indexOf('type');
    const iPayload = ops.columns.indexOf('payload');
    const row = ops.rows.find((r) => r[iType] === 'sale.completed');
    if (!row) throw new Error('no sale');
    row[iPayload] = String(row[iPayload]).replace(/"totalUgx":\d+/, '"totalUgx":1');
    snap.meta.schemaFingerprint = 'an-older-schema'; // skips the digest; the chain must catch it

    const target = await freshInstall();
    await populate(target, { products: 5 });
    const before = await dbContentDigest(target.db);
    await expect(replaceDatabase(target.db, snap)).rejects.toBeInstanceOf(RestoreVerificationError);
    expect(await dbContentDigest(target.db)).toBe(before);
  });

  it('a credential op with a tampered LINK is still caught even though its content is link-verified only', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    const credOp = await target.db
      .selectFrom('ops')
      .select(['id', 'device_id', 'seq'])
      .where('type', '=', 'user.created')
      .orderBy('seq')
      .executeTakeFirstOrThrow();
    // break the link: the next op of that device no longer follows it
    await target.db
      .updateTable('ops')
      .set({ hash: 'f'.repeat(64) })
      .where('id', '=', credOp.id)
      .execute();
    const report = await verifyLedgerIntegrity(target.db);
    expect(report.valid).toBe(false);
    expect(report.hashChainErrors.some((e) => e.reason === 'prev_hash_mismatch')).toBe(true);
  });

  it('only credential ops can be link-verified: a redacted-list entry cannot hide a sale edit', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    const sale = await target.db
      .selectFrom('ops')
      .select(['id', 'payload'])
      .where('type', '=', 'sale.completed')
      .executeTakeFirstOrThrow();
    await target.db
      .updateTable('ops')
      .set({ payload: sale.payload.replace(/"totalUgx":\d+/, '"totalUgx":1') })
      .where('id', '=', sale.id)
      .execute();
    await target.db
      .insertInto('redacted_ops')
      .values({ op_id: sale.id, restore_id: 'rs-x', payload_digest: 'a'.repeat(64) })
      .execute();
    const report = await verifyLedgerIntegrity(target.db);
    expect(report.valid).toBe(false);
    expect(
      report.hashChainErrors.some((e) => e.reason === 'hash_mismatch' && e.opId === sale.id),
    ).toBe(true);
  });
});

describe('restoring an older backup into a newer schema', () => {
  it('loads what both know, rebuilds projections from the ops, and verifies the ledger', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const snap = parseSnapshot(opened.plaintext);
    // simulate an older app: no backup tables at all, and one column fewer on products
    for (const t of ['backup_status', 'ledger_restores', 'redacted_ops']) snap.tables.delete(t);
    const products = snap.tables.get('products');
    if (!products) throw new Error('no products');
    const col = products.columns.indexOf('therapeutic_class');
    products.columns.splice(col, 1);
    for (const r of products.rows) r.splice(col, 1);

    const target = await freshInstall();
    const summary = await replaceDatabase(target.db, snap);
    expect(summary.schemaChanged).toBe(true);
    expect(summary.integrity.valid).toBe(true);
    const n = await target.db
      .selectFrom('sales')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const m = await l.db
      .selectFrom('sales')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(n.n)).toBe(Number(m.n));
  });

  it('the rebuild goes to the replay runner when one is given (the PWA worker, review #164)', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const snap = parseSnapshot((await openBackup(taken.bytes, { passphrase: PASS })).plaintext);
    for (const t of ['backup_status', 'ledger_restores', 'redacted_ops']) snap.tables.delete(t);
    const target = await freshInstall();
    const calls: Array<{ fromCheckpoint: boolean }> = [];
    // A runner that refuses: the rebuild must have handed the replay to it, not run it here.
    const runner = (options: { fromCheckpoint: boolean }) => {
      calls.push({ fromCheckpoint: options.fromCheckpoint });
      return Promise.reject(new Error('replayed in the worker'));
    };
    await expect(
      replaceDatabase(target.db, snap, undefined, { replayRunner: runner }),
    ).rejects.toThrow('replayed in the worker');
    expect(calls).toEqual([{ fromCheckpoint: false }]);
  });
});

describe('restoring over a database that already has data (in-place restore)', () => {
  it('replaces everything, including rows the backup does not have', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall('dev-other');
    await populate(target, { products: 8 });
    const extra = await target.db
      .selectFrom('ops')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(extra.n)).toBeGreaterThan(0);
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    const devices = await target.db.selectFrom('ops').select('device_id').distinct().execute();
    expect(devices.map((d) => d.device_id).sort()).toEqual(
      ['dev-new'.replace('new', 'other'), 'dev-old', 'dev-old-demo'].sort(),
    );
  });
});

describe('review fixes: durable restore record, no laundering, key proof without local state', () => {
  const stamp = (keys: Awaited<ReturnType<typeof createBackupKeys>>, check: string) => ({
    restoreId: 'rs-test',
    restoredAtMs: Date.now(),
    destination: 'file' as const,
    keyCheck: check,
    keyring: keyringOf(keys.keyset),
  });

  it('a restore interrupted right after the replacement still asks for the key, and the ledger verifies', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const target = await freshInstall();
    // stop here: the replacement committed, nothing after it ran (no segments, no op, no keyset saved)
    await replaceDatabase(
      target.db,
      parseSnapshot(opened.plaintext),
      stamp(keys, dataKeyCheck(opened.dataKey)),
    );

    const auth = new AuthService(
      target.db,
      new AttemptLimiter({ get: () => null, set: () => undefined }),
    );
    const pending = await auth.restorePending();
    expect(pending.pending).toBe(true);
    expect(pending.owners.map((o) => o.id)).toEqual(['usr-owner']);
    expect(pending.keyCheck).toBe(dataKeyCheck(opened.dataKey));
    // fail closed: until the chained record exists the redactions cannot be authenticated
    const window = await verifyLedgerIntegrity(target.db);
    expect(window.valid).toBe(false);
    expect(window.unfinishedRestores).toBe(1);

    // the key is proven from the ledger's record alone (no local keyset needed) ...
    const proof = await unlockKeyring(pending.keyring as never, { passphrase: PASS });
    expect(proof.keyCheck).toBe(pending.keyCheck);
    expect(proof.keyset.dataKeyHex).toBe(keys.keyset.dataKeyHex);
    await expect(
      unlockKeyring(pending.keyring as never, { passphrase: 'nope nope nope' }),
    ).rejects.toMatchObject({
      name: 'WrongKeyError',
    });

    // ... and the missing op is appended once, idempotently, without breaking anything
    const ids = {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: 'dev-new',
      nowMs: Date.now(),
    };
    expect(await repairRestoreRecords(target.db, target.bus, ids)).toBe(1);
    expect(await repairRestoreRecords(target.db, target.bus, ids)).toBe(0);
    const ops = await target.db
      .selectFrom('ops')
      .select('type')
      .where('type', '=', 'ledger.restored')
      .execute();
    expect(ops).toHaveLength(1);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
    // a rebuild from the ops reproduces the restore rows
    await rebuildProjections(target.db);
    expect(await target.db.selectFrom('redacted_ops').selectAll().execute()).toHaveLength(3);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('the same holds for a backup from an older schema (rows survive the projection rebuild)', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const snap = parseSnapshot(opened.plaintext);
    snap.meta.schemaFingerprint = 'an-older-schema';
    const target = await freshInstall();
    await replaceDatabase(target.db, snap, stamp(keys, dataKeyCheck(opened.dataKey)));
    const auth = new AuthService(
      target.db,
      new AttemptLimiter({ get: () => null, set: () => undefined }),
    );
    expect((await auth.restorePending()).pending).toBe(true);
    expect((await verifyLedgerIntegrity(target.db)).unfinishedRestores).toBe(1);
    const ids = {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: 'dev-new',
      nowMs: Date.now(),
    };
    expect(await repairRestoreRecords(target.db, target.bus, ids)).toBe(1);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('refuses to back up a ledger whose credential op was edited, instead of laundering the edit', async () => {
    const { l, keys } = await source();
    // forge: the cashier's creation record now says owner
    const row = await l.db
      .selectFrom('ops')
      .select(['id', 'payload'])
      .where('type', '=', 'user.created')
      .orderBy('seq')
      .execute();
    const cara = row.find((r) => r.payload.includes('usr-cara'));
    if (!cara) throw new Error('no cara op');
    await l.db
      .updateTable('ops')
      .set({ payload: cara.payload.replace('"role":"cashier"', '"role":"owner"') })
      .where('id', '=', cara.id)
      .execute();
    expect((await verifyLedgerIntegrity(l.db)).valid).toBe(false);

    await expect(backupOf(l, keys)).rejects.toMatchObject({ name: 'BackupIntegrityError' });
    await expect(backupOf(l, keys)).rejects.toThrow(/changed after it was written/);
    // nothing was recorded as a backup
    expect(await l.db.selectFrom('backup_status').selectAll().execute()).toEqual([]);
    // op segments refuse the same way
    await expect(buildSegment(l.db, 'dev-old', 0, Date.now())).rejects.toMatchObject({
      name: 'BackupIntegrityError',
    });
  });

  it('a restored credential op that is edited afterwards is detected (its digest is in the chained restore op)', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
    const cara = (
      await target.db
        .selectFrom('ops')
        .select(['id', 'payload'])
        .where('type', '=', 'user.created')
        .execute()
    ).find((r) => r.payload.includes('usr-cara'));
    if (!cara) throw new Error('no cara op');
    await target.db
      .updateTable('ops')
      .set({ payload: cara.payload.replace('"role":"cashier"', '"role":"owner"') })
      .where('id', '=', cara.id)
      .execute();
    const report = await verifyLedgerIntegrity(target.db);
    expect(report.valid).toBe(false);
    expect(
      report.hashChainErrors.some((e) => e.opId === cara.id && e.reason === 'hash_mismatch'),
    ).toBe(true);
  });

  it('the redacted_ops TABLE is never trusted: a forged owner plus a matching row is still caught (never-restored ledger)', async () => {
    const { l } = await source();
    const cara = (
      await l.db
        .selectFrom('ops')
        .select(['id', 'payload'])
        .where('type', '=', 'user.created')
        .execute()
    ).find((r) => r.payload.includes('usr-cara'));
    if (!cara) throw new Error('no cara op');
    const forged = cara.payload.replace('"role":"cashier"', '"role":"owner"');
    await l.db.updateTable('ops').set({ payload: forged }).where('id', '=', cara.id).execute();
    expect((await verifyLedgerIntegrity(l.db)).valid).toBe(false);
    await l.db
      .insertInto('redacted_ops')
      .values({
        op_id: cara.id,
        restore_id: 'rs-fake',
        payload_digest: await sha256Hex(canonicalJson(JSON.parse(forged))),
      })
      .execute();
    expect((await verifyLedgerIntegrity(l.db)).valid).toBe(false);
  });

  it('a restored ledger: editing the op AND its redacted_ops digest is still caught (the digest in the chained restore op wins), also across a second backup', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const second = await freshInstall();
    await restoreInto(second, taken.bytes, { passphrase: PASS });
    const cara = (
      await second.db
        .selectFrom('ops')
        .select(['id', 'payload'])
        .where('type', '=', 'user.created')
        .execute()
    ).find((r) => r.payload.includes('usr-cara'));
    if (!cara) throw new Error('no cara op');
    const forged = cara.payload.replace('"role":"cashier"', '"role":"owner"');
    await second.db.updateTable('ops').set({ payload: forged }).where('id', '=', cara.id).execute();
    await second.db
      .updateTable('redacted_ops')
      .set({ payload_digest: await sha256Hex(canonicalJson(JSON.parse(forged))) })
      .where('op_id', '=', cara.id)
      .execute();
    expect((await verifyLedgerIntegrity(second.db)).valid).toBe(false);

    // a second-generation backup of the forged ledger cannot be restored on a third device
    const keys2 = {
      keyset: keys.keyset,
      recoveryWords: keys.recoveryWords,
      recoveryQrText: '',
    } as typeof keys;
    const again = await createFileBackup({
      db: second.db,
      bus: second.bus,
      deviceId: 'dev-new',
      keyset: keys2.keyset,
      actorUserId: 'usr-owner',
    });
    const third = await freshInstall('dev-third');
    await expect(restoreInto(third, again.bytes, { passphrase: PASS })).rejects.toBeInstanceOf(
      RestoreVerificationError,
    );
  });

  it('a Drive restore cut short AFTER some segments were applied still finishes with a valid ledger', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    // a new user with a real PIN after the snapshot, then an op segment holding it
    const { buildUserCreatedPayload } = await import('@dawa/core');
    await l.bus.dispatch(
      {
        type: 'user.created',
        payload: await buildUserCreatedPayload(
          {
            userId: 'usr-new',
            displayName: 'Nina New',
            role: 'cashier',
            pin: '5656',
            createdAt: new Date().toISOString(),
          },
          { pin: { N: 1024, r: 8, p: 1 }, password: { N: 1024, r: 8, p: 1 } },
        ),
      },
      l.ctx(),
    );
    const head = taken.meta.chainHeads.find((h) => h.deviceId === 'dev-old');
    const built = await buildSegment(l.db, 'dev-old', head?.seq ?? 0, Date.now());
    if (!built) throw new Error('no segment');
    expect(Object.keys(built.payload.redactedOps).length).toBeGreaterThan(0);

    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const target = await freshInstall();
    const rid = 'rs-cut';
    await replaceDatabase(target.db, parseSnapshot(opened.plaintext), {
      restoreId: rid,
      restoredAtMs: Date.now(),
      destination: 'gdrive',
      keyCheck: dataKeyCheck(opened.dataKey),
      keyring: keyringOf(keys.keyset),
    });
    const bus = await CommandBus.open(target.db, 'dev-new', 'unenforced');
    const applied = await applySegments(
      bus,
      [{ name: 's1', payload: built.payload }],
      Date.now(),
      rid,
    );
    expect(applied.applied).toBe(1);
    // ... and the restore stops here (power cut)
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(false);
    const ids = {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: 'dev-new',
      nowMs: Date.now(),
    };
    expect(await repairRestoreRecords(target.db, bus, ids)).toBe(1);
    const report = await verifyLedgerIntegrity(target.db);
    expect(report.valid).toBe(true);
    expect(report.linkOnlyOps).toBe(4); // 3 from the snapshot + the new user
    await rebuildProjections(target.db);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('nothing is backed up while a restore is unfinished (file, snapshot or Drive segment); after the repair it is, and it restores', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const opened = await openBackup(taken.bytes, { passphrase: PASS });
    const target = await freshInstall();
    await replaceDatabase(target.db, parseSnapshot(opened.plaintext), {
      restoreId: 'rs-half',
      restoredAtMs: Date.now(),
      destination: 'file',
      keyCheck: dataKeyCheck(opened.dataKey),
      keyring: keyringOf(keys.keyset),
    });
    const env = {
      db: target.db,
      bus: target.bus,
      deviceId: 'dev-new',
      keyset: keys.keyset,
      actorUserId: 'system:upkeep',
    };
    await expect(createFileBackup(env)).rejects.toMatchObject({ name: 'RestoreUnfinishedError' });
    await expect(buildSegment(target.db, 'dev-old', 0, Date.now())).rejects.toMatchObject({
      name: 'RestoreUnfinishedError',
    });
    const api = new MemoryDriveApi();
    await expect(
      runDriveCycle(env, new GDriveTransport(api, keys.keyset), EMPTY_DRIVE_STATE, {
        segmentMinutes: 15,
        snapshotHours: 24,
      }),
    ).rejects.toMatchObject({ name: 'RestoreUnfinishedError' });
    expect(api.files.size).toBe(0); // nothing uploaded, nothing recorded
    expect(await target.db.selectFrom('backup_status').selectAll().execute()).toEqual([]);

    const ids = {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: 'dev-new',
      nowMs: Date.now(),
    };
    await repairRestoreRecords(target.db, target.bus, ids);
    const again = await createFileBackup(env);
    const third = await freshInstall('dev-third');
    const res = await restoreInto(third, again.bytes, { passphrase: PASS });
    expect(res.summary.integrity.valid).toBe(true);
  });

  it('driveStateAtHead starts a new timeline at the given head', () => {
    expect(driveStateAtHead(42)).toMatchObject({
      uploadedSeq: 42,
      lastSnapshotAtMs: null,
      lastSegmentAtMs: null,
    });
  });

  it('only credential ops are redacted: a hash-shaped string in any other op is left alone', async () => {
    const { l } = await source();
    const hashLike = await hashSecret('x', { N: 1024, r: 8, p: 1 });
    await l.bus
      .dispatch(
        {
          type: 'customer.upserted',
          payload: { customerId: 'c-1', fields: { name: 'Note', notes: hashLike } } as never,
        },
        l.ctx(),
      )
      .catch(() => undefined);
    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-old',
      nowMs: Date.now(),
      backupId: 'bk-x',
    });
    // whatever happened to that op, no non-credential op is in the redacted list
    const types = await l.db.selectFrom('ops').select(['id', 'type']).execute();
    const credIds = new Set(
      types
        .filter((t) => t.type === 'user.created' || t.type === 'user.credential_set')
        .map((t) => t.id),
    );
    expect(Object.keys(snap.meta.redactedOps).every((id) => credIds.has(id))).toBe(true);
  });

  it('after a restore Drive starts a new timeline: cursor at the restored head, a fresh snapshot is due', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const head = taken.meta.chainHeads.find((h) => h.deviceId === 'dev-old');
    const state = driveStateAfterRestore(taken.meta, 'dev-old');
    expect(state).toMatchObject({
      uploadedSeq: head?.seq,
      lastSnapshotAtMs: null,
      lastSegmentAtMs: null,
    });
    expect(driveStateAfterRestore(taken.meta, 'dev-unknown').uploadedSeq).toBe(0);
  });
});

// Type-only use so the import is not flagged unused in some lint setups.
export type _Db = LedgerDatabase;
void createDawaDb;
void NodeSqliteExecutor;
void runLedgerMigrations;

describe('patients in a backup (PT1)', () => {
  it('restores patients, consents and an erased patient exactly, and the ledger still verifies', async () => {
    const { l, keys } = await source();
    const dispatch = (
      type: 'patient.upserted' | 'patient.consent_recorded' | 'patient.erased',
      payload: unknown,
    ) => l.bus.dispatch({ type, payload } as never, l.ctx());
    const now = new Date().toISOString();
    await dispatch('patient.upserted', {
      patientId: 'pat-keep',
      createdAt: now,
      fields: { name: 'Mary Keep', phone: '+256701000222' },
    });
    await dispatch('patient.consent_recorded', {
      patientId: 'pat-keep',
      kind: 'records',
      granted: true,
      how: 'verbal',
      recordedAt: now,
    });
    await dispatch('patient.upserted', {
      patientId: 'pat-keep',
      fields: { allergiesText: 'made-up allergy' },
    });
    await dispatch('patient.upserted', {
      patientId: 'pat-gone',
      createdAt: now,
      fields: { name: 'Jane Gone', phone: '+256772000111' },
    });
    await dispatch('patient.erased', {
      patientId: 'pat-gone',
      erasedAt: now,
      basis: 'patient_request',
      scrubbedOps: {},
    });

    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.summary.integrity.valid).toBe(true);

    const rows = (db: Ledger['db']) =>
      db.selectFrom('patients').selectAll().orderBy('id').execute();
    expect(await rows(target.db)).toEqual(await rows(l.db));
    const restored = await rows(target.db);
    expect(restored.map((r) => r.name)).toEqual(['Erased patient', 'Mary Keep']);
    expect(restored.find((r) => r.id === 'pat-keep')?.allergies_text).toBe('made-up allergy');

    // The erased person's data is in neither copy of the history.
    const text = (await target.db.selectFrom('ops').select('payload').execute())
      .map((o) => o.payload)
      .join('\n');
    expect(text).not.toContain('Jane Gone');
    expect(text).not.toContain('+256772000111');
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
    await rebuildProjections(target.db);
    expect(await rows(target.db)).toEqual(await rows(l.db));
  });
});

describe('erasures survive a restore of an older backup (PR 82)', () => {
  it('back up, erase, restore the old backup: the patient is erased again and no personal data is in the ops', async () => {
    const { l, keys } = await source();
    const now = new Date().toISOString();
    const send = (type: 'patient.upserted' | 'patient.erased', payload: unknown) =>
      l.bus.dispatch({ type, payload } as never, l.ctx());
    await send('patient.upserted', {
      patientId: 'pat-gone',
      createdAt: now,
      fields: { name: 'Jane Gone', phone: '+256772000111', address: 'Plot 9, Made-up Road' },
    });
    await send('patient.upserted', {
      patientId: 'pat-keep',
      createdAt: now,
      fields: { name: 'Mary Keep', phone: '+256701000222' },
    });
    const old = await backupOf(l, keys); // the patient is still here in this backup
    await send('patient.erased', {
      patientId: 'pat-gone',
      erasedAt: now,
      basis: 'patient_request',
      scrubbedOps: {},
    });
    expect(
      (await l.db.selectFrom('ops').select('payload').execute()).map((o) => o.payload).join(''),
    ).not.toContain('Jane Gone');

    // The PC fails: the owner restores the OLD backup over this ledger.
    const result = await restoreInto(l, old.bytes, { passphrase: PASS });
    expect(result.reappliedErasures).toHaveLength(1);
    expect(result.reappliedErasures[0]).toMatch(/^P-[0-9A-Z]{5}$/); // a reference, never a name

    const rows = await l.db
      .selectFrom('patients')
      .select(['id', 'name', 'phone', 'address', 'erased_at'])
      .orderBy('id')
      .execute();
    expect(rows.map((r) => [r.id, r.name, r.phone, r.address, r.erased_at !== null])).toEqual([
      ['pat-gone', 'Erased patient', null, null, true],
      ['pat-keep', 'Mary Keep', '+256701000222', null, false],
    ]);
    const text = (await l.db.selectFrom('ops').select('payload').execute())
      .map((o) => o.payload)
      .join('\n');
    expect(text).not.toContain('Jane Gone');
    expect(text).not.toContain('+256772000111');
    expect(text).not.toContain('Made-up Road');
    expect(text).toContain('Mary Keep');
    expect(await l.db.selectFrom('pending_erasures').selectAll().execute()).toEqual([]);
    expect((await verifyLedgerIntegrity(l.db)).valid).toBe(true);
    await rebuildProjections(l.db);
    expect(
      (
        await l.db
          .selectFrom('patients')
          .select('name')
          .where('id', '=', 'pat-gone')
          .executeTakeFirstOrThrow()
      ).name,
    ).toBe('Erased patient');
  });

  it('a restore onto a fresh install with no erasures re-applies nothing', async () => {
    const { l, keys } = await source();
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    expect(
      (await restoreInto(target, taken.bytes, { passphrase: PASS })).reappliedErasures,
    ).toEqual([]);
  });

  it('an interrupted restore leaves the carried erasures in the database, and repair finishes them', async () => {
    const { l, keys } = await source();
    const now = new Date().toISOString();
    await l.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: { patientId: 'pat-gone', createdAt: now, fields: { name: 'Jane Gone' } },
      } as never,
      l.ctx(),
    );
    const old = await backupOf(l, keys);
    await l.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-gone', erasedAt: now, basis: 'other', scrubbedOps: {} },
      } as never,
      l.ctx(),
    );
    // Replace the database but stop before the follow-up steps (a power cut after the replacement).
    const opened = await openBackup(old.bytes, { passphrase: PASS });
    const snap = parseSnapshot(opened.plaintext);
    await replaceDatabase(l.db, snap, {
      restoreId: 'rs-cut',
      restoredAtMs: Date.now(),
      destination: 'file',
      keyCheck: dataKeyCheck(opened.dataKey),
      keyring: keyringOf(opened.header),
      carriedErasures: ['pat-gone'],
    });
    expect(
      (await l.db.selectFrom('pending_erasures').selectAll().execute()).map((r) => r.patient_id),
    ).toEqual(['pat-gone']);
    expect(
      (await l.db.selectFrom('patients').select('erased_at').executeTakeFirstOrThrow()).erased_at,
    ).toBeNull(); // back, for now
    const bus = await CommandBus.open(l.db, l.deviceId, 'unenforced');
    await repairRestoreRecords(l.db, bus, {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: l.deviceId,
      nowMs: Date.now() + 5,
    });
    expect((await l.db.selectFrom('patients').select('name').executeTakeFirstOrThrow()).name).toBe(
      'Erased patient',
    );
    expect(await l.db.selectFrom('pending_erasures').selectAll().execute()).toEqual([]);
  });
});

describe('a carried erasure that keeps failing does not block the restore (PR 82 review)', () => {
  it('finishes the restore with a warning, keeps the erasure owed, and a later repair applies it', async () => {
    const { l, keys } = await source();
    const now = new Date().toISOString();
    await l.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: { patientId: 'pat-gone', createdAt: now, fields: { name: 'Jane Gone' } },
      } as never,
      l.ctx(),
    );
    const old = await backupOf(l, keys);
    await l.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-gone', erasedAt: now, basis: 'other', scrubbedOps: {} },
      } as never,
      l.ctx(),
    );
    // A bus whose erase always fails (whatever the reason): the restore must still complete.
    const failing = async (): Promise<CommandBus> => {
      const real = await CommandBus.open(l.db, l.deviceId, 'unenforced');
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'dispatch') {
            return (cmd: { type: string }, ctx: unknown) =>
              cmd.type === 'patient.erased'
                ? Promise.reject(new Error('disk is full'))
                : (target.dispatch as (c: unknown, x: unknown) => Promise<unknown>)(cmd, ctx);
          }
          const v = (target as never as Record<string | symbol, unknown>)[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    };
    const result = await restoreFromBackup({
      bytes: old.bytes,
      credential: { passphrase: PASS },
      destination: 'file',
      db: l.db,
      makeBus: failing,
      deviceId: l.deviceId,
    });
    expect(result.erasureWarning).toMatch(/could not be erased again/);
    expect(result.reappliedErasures).toEqual([]);
    expect(result.keyset).toBeDefined(); // the backup key was still proven
    expect(
      (await l.db.selectFrom('pending_erasures').selectAll().execute()).map((r) => r.patient_id),
    ).toEqual(['pat-gone']);
    expect((await verifyLedgerIntegrity(l.db)).valid).toBe(true);

    // With a working bus the repair step finishes it.
    const bus = await CommandBus.open(l.db, l.deviceId, 'unenforced');
    await repairRestoreRecords(l.db, bus, {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: l.deviceId,
      nowMs: Date.now() + 9,
    });
    expect((await l.db.selectFrom('patients').select('name').executeTakeFirstOrThrow()).name).toBe(
      'Erased patient',
    );
    expect(await l.db.selectFrom('pending_erasures').selectAll().execute()).toEqual([]);
  });
});

describe('prescriptions in a backup (PT1 part B)', () => {
  it('restores the prescription, its items and its photo exactly', async () => {
    const { l, keys } = await source();
    const now = new Date().toISOString();
    const jpeg =
      '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/';
    const sha = await storePrescriptionImage(l.db, 'usr-owner', jpeg);
    await l.bus.dispatch(
      {
        type: 'prescription.recorded',
        payload: {
          prescriptionId: 'rx-1',
          patientId: null,
          recordedAt: now,
          source: 'manual',
          imageSha256: sha,
          signed: true,
          repeatsAllowed: 0,
          items: [{ drug: 'Made-up drug', quantity: 10 }],
          checklist: {
            indelible: true,
            dated: false,
            signed: true,
            prescriber: false,
            patient: false,
            totals: false,
            notFullyDispensed: true,
            repeatsStated: true,
          },
        },
      },
      l.ctx(),
    );
    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    const result = await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect(result.summary.integrity.valid).toBe(true);
    for (const table of ['prescriptions', 'prescription_items', 'prescription_images'] as const) {
      const a = await sql`SELECT * FROM ${sql.table(table)} ORDER BY 1`.execute(l.db);
      const b = await sql`SELECT * FROM ${sql.table(table)} ORDER BY 1`.execute(target.db);
      expect(b.rows).toEqual(a.rows);
      expect(b.rows).toHaveLength(1);
    }
    expect(await loadPrescriptionImage(target.db, 'usr-owner', sha)).toBe(jpeg);
  });
});

describe('signing keys in a backup (ADR-035)', () => {
  it('leaves the wrapped key behind; after a restore the owner sets a new key once, listed', async () => {
    const { l, keys } = await source();
    const cheap = { N: 2 ** 10, r: 8, p: 1 };
    const first = await makeSigningKey('owner-pass-1', cheap);
    await l.bus.dispatch(
      {
        type: 'user.credential_set',
        payload: {
          ...(await buildCredentialPayload('usr-owner', 'password', 'owner-pass-1', 'x', {
            pin: cheap,
            password: cheap,
          })),
          signingKey: first.record,
        },
      },
      l.ctx(),
    );
    const sign = (secret: string) => ({ signOp: (m: Uint8Array) => signOpMessage(secret, m) });
    await l.bus.dispatch(
      { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 9 } },
      l.ctx(sign(first.secretKey)),
    );
    // A signed PIN change: the backup carries it with a stand-in payload.
    await l.bus.dispatch(
      {
        type: 'user.credential_set',
        payload: await buildCredentialPayload('usr-owner', 'pin', '4321', 'z', { pin: cheap }),
      },
      l.ctx(sign(first.secretKey)),
    );

    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-old',
      nowMs: Date.now(),
      backupId: 'bk-k',
    });
    const wrapped =
      fromUtf8(snap.plaintext).match(
        /scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+/g,
      ) ?? [];
    expect(wrapped.length).toBeGreaterThan(0);
    expect(new Set(wrapped)).toEqual(new Set([LOCKED_SIGNING_KEY_WRAP]));

    const taken = await backupOf(l, keys);
    const target = await freshInstall();
    await restoreInto(target, taken.bytes, { passphrase: PASS });
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
    const owner = await target.db
      .selectFrom('users')
      .select(['signing_public_key', 'signing_key_wrapped'])
      .where('id', '=', 'usr-owner')
      .executeTakeFirstOrThrow();
    expect(owner).toEqual({
      signing_public_key: first.record.publicKey,
      signing_key_wrapped: LOCKED_SIGNING_KEY_WRAP,
    });
    // The old key's signed changes still count after a rebuild, the PIN change's stand-in too.
    await rebuildProjections(target.db);
    expect(await listSyncConflicts(target.db)).toEqual([]);
    const lockAfter = async () =>
      (
        await target.db
          .selectFrom('settings')
          .select('value_json')
          .where('key', '=', 'security.autoLockMinutes')
          .executeTakeFirst()
      )?.value_json;
    expect(await lockAfter()).toBe('9');

    // The owner's new key, signed by itself, right after the restore on this device.
    const bus = await CommandBus.open(target.db, target.deviceId, 'unenforced');
    const next = await makeSigningKey('owner-pass-2', cheap);
    const newKey = async (record: typeof next.record) => ({
      type: 'user.credential_set' as const,
      payload: {
        ...(await buildCredentialPayload('usr-owner', 'password', 'owner-pass-2', 'y', {
          pin: cheap,
          password: cheap,
        })),
        signingKey: record,
      },
    });
    await bus.dispatch(await newKey(next.record), target.ctx(sign(next.secretKey)));
    expect(
      (await listSyncConflicts(target.db)).map((c) => [c.kind, c.winner_id, c.device_id]),
    ).toEqual([['signing_key_restored', 'usr-owner', target.deviceId]]);
    await bus.dispatch(
      { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 11 } },
      target.ctx(sign(next.secretKey)),
    );
    expect(await lockAfter()).toBe('11');
    // Once only: a further new key needs the current key's signature.
    const third = await makeSigningKey('owner-pass-3', cheap);
    await expect(
      bus.dispatch(await newKey(third.record), target.ctx(sign(third.secretKey))),
    ).rejects.toBeInstanceOf(SignatureNeededError);
  });
});

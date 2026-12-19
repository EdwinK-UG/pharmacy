import { CommandBus, rebuildProjections, verifyLedgerIntegrity } from '@dawa/core';
import { afterEach, describe, expect, it } from 'vitest';
import { fromUtf8, utf8 } from './bytes.js';
import { createBackupKeys, sealBackup } from './container.js';
import { BackupFormatError } from './errors.js';
import { parseSegment, buildSegment } from './segments.js';
import { createFileBackup, restoreFromBackup } from './service.js';
import { createSnapshot, dbContentDigest, parseSnapshot, type SnapshotMeta } from './snapshot.js';
import { CHEAP, CHEAP_KDF, newLedger, populate, type Ledger } from './testkit.js';
import { LATEST_SCHEMA_VERSION } from '@dawa/db';

/** Final Phase 1 review, Fix PR B, SHOULD 9: restore version safety. */

const PASS = 'a long backup passphrase';
const open: Ledger[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

async function ledger(deviceId: string): Promise<Ledger> {
  const l = await newLedger(deviceId);
  open.push(l);
  return l;
}

/** Re-seals a snapshot whose manifest (and optionally ops table) was edited. */
async function sealEdited(
  src: Ledger,
  edit: (lines: string[]) => string[],
): Promise<{ bytes: Uint8Array; keys: Awaited<ReturnType<typeof createBackupKeys>> }> {
  const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
  const snap = await createSnapshot(src.db, {
    deviceId: src.deviceId,
    nowMs: Date.now(),
    backupId: 'bk-test',
  });
  const lines = edit(fromUtf8(snap.plaintext).split('\n'));
  const bytes = await sealBackup({
    kind: 'snapshot',
    keyset: keys.keyset,
    plaintext: utf8(lines.join('\n')),
    nowMs: Date.now(),
    watermark: snap.meta.export.watermark.tag,
  });
  return { bytes, keys };
}

function withMeta(lines: string[], patch: Partial<SnapshotMeta>): string[] {
  const [first, ...rest] = lines;
  return [JSON.stringify({ ...(JSON.parse(first ?? '{}') as SnapshotMeta), ...patch }), ...rest];
}

describe('restore version safety', () => {
  it('a snapshot records the schema version and the op types it holds', async () => {
    const l = await ledger('dev-a');
    await populate(l);
    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-a',
      nowMs: Date.now(),
      backupId: 'b1',
    });
    expect(snap.meta.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(snap.meta.opTypes).toContain('user.created');
    expect([...(snap.meta.opTypes ?? [])]).toEqual([...(snap.meta.opTypes ?? [])].sort());
  });

  it('refuses a backup from a newer schema, naming "Update the app first"', async () => {
    const l = await ledger('dev-a');
    await populate(l);
    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-a',
      nowMs: Date.now(),
      backupId: 'b1',
    });
    const newer = withMeta(fromUtf8(snap.plaintext).split('\n'), {
      schemaVersion: LATEST_SCHEMA_VERSION + 1,
    }).join('\n');
    expect(() => parseSnapshot(utf8(newer))).toThrow(BackupFormatError);
    expect(() => parseSnapshot(utf8(newer))).toThrow(/Update the app first/);
    // the same schema is fine
    expect(parseSnapshot(snap.plaintext).meta.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
  });

  it('refuses unknown op types, whether the manifest lists them or only the ops table holds them', async () => {
    const l = await ledger('dev-a');
    await populate(l);
    const snap = await createSnapshot(l.db, {
      deviceId: 'dev-a',
      nowMs: Date.now(),
      backupId: 'b1',
    });
    const lines = fromUtf8(snap.plaintext).split('\n');

    // (1) listed in the manifest
    const listed = withMeta(lines, { opTypes: [...(snap.meta.opTypes ?? []), 'future.thing'] });
    expect(() => parseSnapshot(utf8(listed.join('\n')))).toThrow(/future\.thing/);

    // (2) an old backup with no manifest list: the ops table itself gives it away
    const noList = withMeta(lines, {});
    const meta = JSON.parse(noList[0] ?? '{}') as Record<string, unknown>;
    delete meta['opTypes'];
    delete meta['schemaVersion'];
    noList[0] = JSON.stringify(meta);
    const opsHeader = noList.findIndex((x) => x.startsWith('{"t":"table","name":"ops"'));
    const cols = (JSON.parse(noList[opsHeader] ?? '{}') as { columns: string[] }).columns;
    const typeIdx = cols.indexOf('type');
    const firstOp = JSON.parse(noList[opsHeader + 1] ?? '[]') as unknown[];
    firstOp[typeIdx] = 'sale.teleported';
    noList[opsHeader + 1] = JSON.stringify(firstOp);
    expect(() => parseSnapshot(utf8(noList.join('\n')))).toThrow(/sale\.teleported/);

    // an old backup with only known types still restores (no schemaVersion, no opTypes)
    const clean = withMeta(lines, {});
    const cm = JSON.parse(clean[0] ?? '{}') as Record<string, unknown>;
    delete cm['opTypes'];
    delete cm['schemaVersion'];
    clean[0] = JSON.stringify(cm);
    expect(() => parseSnapshot(utf8(clean.join('\n')))).not.toThrow();
  });

  it('a refused restore leaves the target database exactly as it was', async () => {
    const src = await ledger('dev-a');
    await populate(src);
    const { bytes } = await sealEdited(src, (lines) =>
      withMeta(lines, { schemaVersion: LATEST_SCHEMA_VERSION + 3 }),
    );
    const target = await ledger('dev-b');
    await populate(target, { products: 3 });
    const before = (await target.db.selectFrom('ops').select('id').execute()).length;
    await expect(
      restoreFromBackup({
        bytes,
        credential: { passphrase: PASS },
        destination: 'file',
        db: target.db,
        makeBus: () => CommandBus.open(target.db, 'dev-b', 'unenforced'),
        deviceId: 'dev-b',
      }),
    ).rejects.toThrow(/Update the app first/);
    expect((await target.db.selectFrom('ops').select('id').execute()).length).toBe(before);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('an op segment with an unknown op type is refused', async () => {
    const l = await ledger('dev-a');
    await populate(l);
    const built = await buildSegment(l.db, 'dev-a', 0, Date.now());
    if (!built) throw new Error('no segment');
    const edited = JSON.parse(JSON.stringify(built.payload)) as typeof built.payload;
    (edited.ops[0] as { type: string }).type = 'future.thing';
    expect(() => parseSegment(utf8(JSON.stringify(edited)))).toThrow(/future\.thing/);
    expect(() => parseSegment(built.plaintext)).not.toThrow();
  });
});

describe('NIT: projections are re-derived after segments are applied', () => {
  it('a restore with op segments ends with the same content as a full rebuild, a valid ledger and the redaction records', async () => {
    const src = await ledger('dev-old');
    await populate(src);
    const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
    const taken = await createFileBackup({
      db: src.db,
      bus: src.bus,
      deviceId: 'dev-old',
      keyset: keys.keyset,
      actorUserId: 'usr-owner',
    });
    const { buildUserCreatedPayload } = await import('@dawa/core');
    await src.bus.dispatch(
      {
        type: 'user.created',
        payload: await buildUserCreatedPayload(
          {
            userId: 'usr-late',
            displayName: 'Late Lucy',
            role: 'cashier',
            pin: '5656',
            createdAt: new Date().toISOString(),
          },
          { pin: CHEAP, password: CHEAP },
        ),
      },
      src.ctx(),
    );
    const head = taken.meta.chainHeads.find((h) => h.deviceId === 'dev-old');
    const built = await buildSegment(src.db, 'dev-old', head?.seq ?? 0, Date.now());
    if (!built) throw new Error('no segment');

    const target = await ledger('dev-new');
    const res = await restoreFromBackup({
      bytes: taken.bytes,
      credential: { passphrase: PASS },
      destination: 'gdrive',
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
      segmentsFor: () => Promise.resolve([{ name: 's1', payload: built.payload }]),
    });
    expect(res.segments?.opsInserted).toBeGreaterThan(0);
    const before = await dbContentDigest(target.db);
    await rebuildProjections(target.db);
    // (a rebuild after the restore changes nothing: it was already done, in ledger order)
    expect(await dbContentDigest(target.db)).toBe(before);
    const report = await verifyLedgerIntegrity(target.db);
    expect(report.valid).toBe(true);
    // the credential op that arrived in the segment is a recorded redaction
    expect(report.linkOnlyOps).toBeGreaterThanOrEqual(4);
    // and the restore itself is recorded
    const restores = await target.db.selectFrom('ledger_restores').select('restore_id').execute();
    expect(restores.map((r) => r.restore_id)).toEqual([res.restoreId]);
  });

  it('the rebuild after op segments goes to the replay runner when one is given (review #164)', async () => {
    const src = await ledger('dev-old');
    await populate(src);
    const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
    const taken = await createFileBackup({
      db: src.db,
      bus: src.bus,
      deviceId: 'dev-old',
      keyset: keys.keyset,
      actorUserId: 'usr-owner',
    });
    await src.bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId: 'p-late', fields: { brandName: 'Late Tabs', regClass: 'OTC' } },
      },
      src.ctx(),
    );
    const head = taken.meta.chainHeads.find((h) => h.deviceId === 'dev-old');
    const built = await buildSegment(src.db, 'dev-old', head?.seq ?? 0, Date.now());
    if (!built) throw new Error('no segment');
    const target = await ledger('dev-new');
    const calls: boolean[] = [];
    await expect(
      restoreFromBackup({
        bytes: taken.bytes,
        credential: { passphrase: PASS },
        destination: 'gdrive',
        db: target.db,
        makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
        deviceId: 'dev-new',
        segmentsFor: () => Promise.resolve([{ name: 's1', payload: built.payload }]),
        replayRunner: (options) => {
          calls.push(options.fromCheckpoint);
          return Promise.reject(new Error('replayed in the worker'));
        },
      }),
    ).rejects.toThrow('replayed in the worker');
    expect(calls).toEqual([false]);
  });
});

import { runLedgerMigrations } from '@dawa/db';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { setupHarness, type TestHarness } from './test-harness.js';

/** An outbox row as an older database holds it: a message with alerts but no projection rows. */
async function legacyOutboxRow(h: TestHarness, id: string, alertIdsJson: string): Promise<void> {
  await h.db
    .insertInto('notification_outbox')
    .values({
      id,
      user_id: 'u1',
      channel: 'email',
      to_address: 'a@example.com',
      kind: 'alert',
      period: null,
      dedupe_key: `dk-${id}`,
      alert_ids_json: alertIdsJson,
      status: 'queued',
      attempts: 0,
      last_error: null,
      not_before: '2026-11-28T00:00:00.000Z',
      device_id: 'dev-t-1',
      created_at: '2026-11-28T00:00:00.000Z',
      sent_at: null,
    })
    .execute();
}

/** Makes the database look like one written before migration 2 (the outbox projection backfill). */
const asVersion1 = async (h: TestHarness): Promise<void> => {
  await sql`PRAGMA user_version = 1`.execute(h.db);
};

const covered = async (h: TestHarness): Promise<string[]> =>
  (await h.db.selectFrom('notification_outbox_alerts').select(['outbox_id', 'alert_id']).execute())
    .map((r) => `${r.outbox_id}:${r.alert_id}`)
    .sort();

describe('M09 carry-over: the outbox backfill is transactional and resumable', () => {
  it('fills the projection for rows that have none', async () => {
    const h = await setupHarness();
    try {
      await legacyOutboxRow(h, 'o1', '["a1","a2"]');
      await legacyOutboxRow(h, 'o2', '["a3"]');
      await asVersion1(h);
      await runLedgerMigrations(h.db);
      expect(await covered(h)).toEqual(['o1:a1', 'o1:a2', 'o2:a3']);
      // running it again changes nothing
      await runLedgerMigrations(h.db);
      expect(await covered(h)).toEqual(['o1:a1', 'o1:a2', 'o2:a3']);
    } finally {
      h.close();
    }
  });

  it('picks up where an interrupted run stopped, even when SOME rows already have projection rows', async () => {
    const h = await setupHarness();
    try {
      await legacyOutboxRow(h, 'o1', '["a1"]');
      await legacyOutboxRow(h, 'o2', '["a2"]');
      // o1 was filled by an earlier, half finished run; o2 was not.
      await h.db
        .insertInto('notification_outbox_alerts')
        .values({ outbox_id: 'o1', alert_id: 'a1', user_id: 'u1', kind: 'alert' })
        .execute();
      await asVersion1(h);
      await runLedgerMigrations(h.db);
      expect(await covered(h)).toEqual(['o1:a1', 'o2:a2']);
    } finally {
      h.close();
    }
  });

  it('is all-or-nothing: a failure part way leaves no half-filled projection, and a rerun completes', async () => {
    const h = await setupHarness();
    try {
      await legacyOutboxRow(h, 'o1', '["a1"]');
      await legacyOutboxRow(h, 'o2', 'not json'); // breaks the run after o1 was handled
      await asVersion1(h);
      await expect(runLedgerMigrations(h.db)).rejects.toThrow();
      expect(await covered(h)).toEqual([]); // o1's rows were rolled back with the rest

      await h.db
        .updateTable('notification_outbox')
        .set({ alert_ids_json: '["a2"]' })
        .where('id', '=', 'o2')
        .execute();
      // the failed run rolled back its version bump too: the database is still at version 1
      expect(
        (await sql<{ user_version: number }>`PRAGMA user_version`.execute(h.db)).rows[0]
          ?.user_version,
      ).toBe(1);
      await runLedgerMigrations(h.db);
      expect(await covered(h)).toEqual(['o1:a1', 'o2:a2']);
    } finally {
      h.close();
    }
  });

  it('leaves a digest with no alerts alone and does not rescan it forever', async () => {
    const h = await setupHarness();
    try {
      await legacyOutboxRow(h, 'digest-1', '[]');
      await runLedgerMigrations(h.db);
      await runLedgerMigrations(h.db);
      expect(await covered(h)).toEqual([]);
    } finally {
      h.close();
    }
  });
});

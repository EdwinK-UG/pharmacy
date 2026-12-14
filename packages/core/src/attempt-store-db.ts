import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import type { AttemptState, AttemptStore } from './attempt-limiter.js';

type Writer = Pick<Kysely<LedgerDatabase>, 'selectFrom' | 'insertInto' | 'deleteFrom'>;

/**
 * Keeps wrong sign-in tries in the database's `local_sign_in_attempts` table, on this device only.
 * `db` is read on every call, so a ledger that is opened again (after a restore) is followed.
 */
export class DbAttemptStore implements AttemptStore {
  constructor(
    private readonly db: () => Writer | Promise<Writer>,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  async get(key: string): Promise<AttemptState | null> {
    const db = await this.db();
    const row = await db
      .selectFrom('local_sign_in_attempts')
      .select(['failures', 'lock_remaining_ms'])
      .where('key', '=', key)
      .executeTakeFirst();
    if (!row) return null;
    return {
      failures: Number(row.failures),
      lockRemainingMs: Math.max(0, Number(row.lock_remaining_ms)),
    };
  }

  async set(key: string, state: AttemptState | null): Promise<void> {
    const db = await this.db();
    if (state === null) {
      await db.deleteFrom('local_sign_in_attempts').where('key', '=', key).execute();
      return;
    }
    const row = {
      key,
      failures: state.failures,
      lock_remaining_ms: Math.round(state.lockRemainingMs),
      updated_at: this.nowIso(),
    };
    await db
      .insertInto('local_sign_in_attempts')
      .values(row)
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({
          failures: row.failures,
          lock_remaining_ms: row.lock_remaining_ms,
          updated_at: row.updated_at,
        }),
      )
      .execute();
  }
}

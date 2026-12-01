import { sql, type Kysely } from 'kysely';

export interface SpikeDatabase {
  spike_ops: {
    id: string;
    hlc: string;
    type: string;
    payload: string;
    hash: string;
  };
  spike_kv: {
    key: string;
    value: string;
  };
}

export async function runSpikeMigrations(db: Kysely<SpikeDatabase>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS spike_ops (
      id TEXT PRIMARY KEY NOT NULL,
      hlc TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      hash TEXT NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS spike_kv (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    )
  `.execute(db);
}

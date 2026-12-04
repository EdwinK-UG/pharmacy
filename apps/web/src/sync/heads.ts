/**
 * Head beacons (ADR-026): each till publishes what it holds of every device's chain, and compares
 * the other tills' beacons with its own ledger, to catch a relay that forks, withholds or rolls
 * back a chain. This file reads the ledger side; the cloud transport does the rest.
 */
import type { HeadFinding } from '@dawa/sync';
import type { getAppLedger } from '../db/client.js';

type LedgerDb = Awaited<ReturnType<typeof getAppLedger>>['db'];

export interface LedgerHeads {
  /** Every device's newest op here: what this till publishes as its beacon. */
  view: Record<string, { seq: number; hash: string }>;
  headOf(deviceId: string): { seq: number; hash: string } | null;
  hashAt(deviceId: string, seq: number): string | null;
}

/**
 * The ledger's heads, plus the hashes at the positions other tills' beacons name (`asked`), so
 * the comparison runs on plain lookups.
 */
export async function ledgerHeads(
  db: LedgerDb,
  asked: ReadonlyArray<{ device: string; seq: number }>,
): Promise<LedgerHeads> {
  const heads = await db
    .selectFrom('ops as o')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('ops')
          .select(['device_id', (e) => e.fn.max<number>('seq').as('seq')])
          .groupBy('device_id')
          .as('h'),
      (join) => join.onRef('h.device_id', '=', 'o.device_id').onRef('h.seq', '=', 'o.seq'),
    )
    .select(['o.device_id', 'o.seq', 'o.hash'])
    .execute();
  const view: LedgerHeads['view'] = {};
  for (const h of heads) view[h.device_id] = { seq: Number(h.seq), hash: h.hash };
  const at = new Map<string, string>();
  for (const { device, seq } of asked) {
    const row = await db
      .selectFrom('ops')
      .select('hash')
      .where('device_id', '=', device)
      .where('seq', '=', seq)
      .executeTakeFirst();
    if (row) at.set(`${device}\u0000${String(seq)}`, row.hash);
  }
  return {
    view,
    headOf: (d) => view[d] ?? null,
    hashAt: (d, seq) =>
      at.get(`${d}\u0000${String(seq)}`) ?? (view[d]?.seq === seq ? view[d].hash : null),
  };
}

/** Plain words for what the beacons showed; null when nothing is wrong. */
export function describeHeadFindings(findings: readonly HeadFinding[]): string | null {
  if (findings.some((f) => f.kind === 'fork')) {
    return 'Another device saw different changes in the cloud than this device holds. Contact support before relying on the totals.';
  }
  if (findings.some((f) => f.kind === 'rollback' || f.kind === 'missing')) {
    return 'The cloud served an older record of this device than it last sent. Contact support.';
  }
  if (findings.some((f) => f.kind === 'behind')) {
    return 'The cloud has not sent this device changes another device already has. Sync will keep trying; contact support if this stays.';
  }
  return null;
}

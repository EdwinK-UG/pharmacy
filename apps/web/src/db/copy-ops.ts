import type { createDawaDb, LedgerDatabase } from '@dawa/db';

type LedgerDb = ReturnType<typeof createDawaDb<LedgerDatabase>>;

/**
 * Copies every op of one ledger into another, a page at a time along the ops (device_id, seq)
 * index, so a large ledger is never held whole in memory (review R3-N3).
 */
export async function copyOpsInPages(
  from: LedgerDb,
  to: LedgerDb,
  pageSize = 500,
): Promise<number> {
  let copied = 0;
  for (let after: { device_id: string; seq: number } | null = null; ; ) {
    let query = from
      .selectFrom('ops')
      .selectAll()
      .orderBy('device_id', 'asc')
      .orderBy('seq', 'asc')
      .limit(pageSize);
    if (after) {
      const { device_id, seq } = after;
      query = query.where((eb) =>
        eb.or([
          eb('device_id', '>', device_id),
          eb.and([eb('device_id', '=', device_id), eb('seq', '>', seq)]),
        ]),
      );
    }
    const page = await query.execute();
    const last = page[page.length - 1];
    if (!last) return copied;
    await to.insertInto('ops').values(page).execute();
    copied += page.length;
    if (page.length < pageSize) return copied;
    after = { device_id: last.device_id, seq: last.seq };
  }
}

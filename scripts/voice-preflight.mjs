// Run only on a closed, consistent backup copy. Emit counts, never payloads or identifiers.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readStoredVoiceRecord } from '../packages/core/dist/voice-sale/record.js';

export function preflightVoiceHistory(db) {
  const counts = {
    settingChanges: 0,
    entries: 0,
    historical: 0,
    context: 0,
    unsupported: 0,
    duplicate: 0,
    unlinked: 0,
    unknownApprover: 0,
  };
  const seen = new Set();
  const sale = db.prepare('select cashier_id from sales where id=?');
  const sold = db.prepare('select product_id,unit_level,qty_base from sale_lines where sale_id=?');
  const user = db.prepare('select id from users where id=?');
  counts.settingChanges = db
    .prepare(
      "select count(*) as n from ops where type='setting.changed' and json_extract(payload,'$.key')='voiceSale.enabled'",
    )
    .get().n;
  for (const row of db
    .prepare("select actor_user_id,payload from ops where type='voice_sale.recorded'")
    .iterate()) {
    counts.entries++;
    let data;
    try {
      data = readStoredVoiceRecord(JSON.parse(row.payload));
    } catch {
      counts.unsupported++;
      continue;
    }
    if (!data.version) counts.historical++;
    if (data.lines.some((l) => l.flags.some((f) => f.startsWith('context_')))) counts.context++;
    if (seen.has(data.saleId)) counts.duplicate++;
    seen.add(data.saleId);
    if (data.lines.some((l) => l.approverUserId && !user.get(l.approverUserId)))
      counts.unknownApprover++;
    const remaining = new Map();
    for (const line of sold.all(data.saleId)) {
      const key = JSON.stringify([line.product_id, line.unit_level]);
      remaining.set(key, (remaining.get(key) ?? 0) + line.qty_base);
    }
    for (const line of data.lines) {
      const key = JSON.stringify([line.productId, line.finalUnitLevel]);
      remaining.set(key, (remaining.get(key) ?? 0) - line.finalQtyBase);
    }
    if (
      sale.get(data.saleId)?.cashier_id !== row.actor_user_id ||
      [...remaining.values()].some((q) => q < 0)
    )
      counts.unlinked++;
  }
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    if (process.argv.length !== 3) throw new Error();
    db = new DatabaseSync(process.argv[2], { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;');
    const result = preflightVoiceHistory(db);
    console.log(JSON.stringify(result));
    if (
      result.historical ||
      result.unsupported ||
      result.duplicate ||
      result.unlinked ||
      result.unknownApprover
    )
      process.exitCode = 2;
  } catch {
    console.error(
      'Preflight failed. Supply one readable, consistent SQLite copy with the ledger and projections.',
    );
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

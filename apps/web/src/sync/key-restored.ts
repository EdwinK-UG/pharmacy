/**
 * The notices of a new password set straight after a restore (ADR-035) that an owner has not
 * marked seen on this till yet.
 */
import { KEY_AFTER_RESTORE_CONFLICT } from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { keyAfterRestoreText } from './conflict-text.js';

/** The notices an owner marked seen on this till (op ids). */
export const KEY_RESTORED_SEEN_KEY = 'dawa.sync.keyRestoredSeen';

function readSeen(): Set<string> {
  try {
    const raw = localStorage.getItem(KEY_RESTORED_SEEN_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function markSeen(ids: readonly string[]): void {
  const seen = readSeen();
  for (const id of ids) seen.add(id);
  try {
    localStorage.setItem(KEY_RESTORED_SEEN_KEY, JSON.stringify([...seen]));
  } catch {
    // Storage full or blocked: the notice comes back next time, which is the safe side.
  }
}

export interface KeyRestoredNotice {
  id: string;
  text: string;
}

/** The notices not yet marked seen on this till, newest first. */
export async function unseenKeyRestoredNotices(): Promise<KeyRestoredNotice[]> {
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('sync_conflicts as c')
    .leftJoin('users as u', 'u.id', 'c.winner_id')
    .select(['c.op_id', 'c.device_id', 'u.display_name'])
    .where('c.kind', '=', KEY_AFTER_RESTORE_CONFLICT)
    .orderBy('c.at_hlc', 'desc')
    .execute();
  const seen = readSeen();
  return rows
    .filter((r) => !seen.has(r.op_id))
    .map((r) => ({
      id: r.op_id,
      text: keyAfterRestoreText(r.display_name ?? 'Someone', r.device_id),
    }));
}

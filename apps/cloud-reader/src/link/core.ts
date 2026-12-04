import {
  ITEM_ID_RE,
  LINK_ITEMS_PER_MINUTE,
  LINK_ITEM_TTL_MS,
  LINK_MAX_ITEM_BYTES,
  LINK_MAX_PENDING_BYTES,
  LINK_MAX_PENDING_ITEMS,
  LINK_MAX_PHONES,
  LINK_SESSION_MS,
  TOKEN_HASH_RE,
  looksLikeEnvelope,
  sha256Hex,
  toB64u,
  type LinkErrorCode,
  type LinkPcItem,
  type LinkPhoneStatus,
} from '@dawa/cloud-reading';

/** What the session core needs from a Durable Object's storage (so tests can use a Map). */
export interface LinkStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  list<T>(prefix: string): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(atMs: number): Promise<void>;
  /** The alarm now set, or null. */
  getAlarm(): Promise<number | null>;
}

/** Large values are split so each stored row stays well under the 2 MB storage row limit. */
export const CHUNK_BYTES = 1024 * 1024;

interface Meta {
  createdAt: number;
  expiresAt: number;
  /** SHA-256 hex of the PC's token. The token itself is never stored. */
  pcHash: string;
  /** SHA-256 hex of the secret derived from the key; a phone must present the secret to join. */
  joinHash: string;
  hello: string | null;
  /** SHA-256 hex of each phone's token, in join order (index + 1 is the phone number). */
  phones: string[];
  nextSeq: number;
  disconnected: boolean;
  pendingCount: number;
  pendingBytes: number;
}

interface Dup {
  seq: number;
  at: number;
}

interface ItemRow {
  seq: number;
  id: string;
  phone: number;
  at: number;
  size: number;
  chunks: number;
}

export type Fail = { ok: false; status: number; code: LinkErrorCode; message: string };
const fail = (status: number, code: LinkErrorCode, message: string): Fail => ({
  ok: false,
  status,
  code,
  message,
});

const pad = (n: number): string => String(n).padStart(10, '0');
const itemKey = (seq: number): string => `i:${pad(seq)}`;
const chunkKey = (seq: number, n: number): string => `d:${pad(seq)}:${String(n).padStart(3, '0')}`;
const dupKey = (id: string): string => `x:${id}`;
const ackKey = (phone: number, id: string): string => `k:${String(phone)}:${id}`;
const rateKey = (minute: number): string => `r:${String(minute)}`;

/** Compares two hex digests without stopping at the first difference. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * One phone-link session (ADR-023). It holds opaque encrypted items between a phone and a PC. It
 * cannot read them (the key is only in the QR code), it checks nothing but size and shape, and it
 * forgets everything when the PC takes an item, after 15 minutes, or when the session ends.
 */
export class LinkCore {
  constructor(private readonly store: LinkStorage) {}

  private async meta(): Promise<Meta | undefined> {
    return this.store.get<Meta>('m');
  }

  /** The live session, or why there is none. Items and tombstone are removed once it has expired. */
  private async live(now: number): Promise<{ ok: true; meta: Meta } | Fail> {
    const meta = await this.meta();
    if (!meta) return fail(404, 'not_found', 'This link does not exist');
    if (meta.disconnected) return fail(410, 'gone', 'This phone link was disconnected');
    if (now >= meta.expiresAt) return fail(410, 'gone', 'This phone link has expired');
    return { ok: true, meta };
  }

  async create(
    input: { pcHash: string; joinHash: string; hello: string | null },
    now: number,
  ): Promise<{ ok: true; expiresAt: number } | Fail> {
    if (!TOKEN_HASH_RE.test(input.pcHash) || !TOKEN_HASH_RE.test(input.joinHash)) {
      return fail(400, 'invalid_request', 'Bad token hash');
    }
    if (await this.meta()) return fail(409, 'invalid_request', 'This session already exists');
    const meta: Meta = {
      createdAt: now,
      expiresAt: now + LINK_SESSION_MS,
      pcHash: input.pcHash,
      joinHash: input.joinHash,
      hello: input.hello,
      phones: [],
      nextSeq: 1,
      disconnected: false,
      pendingCount: 0,
      pendingBytes: 0,
    };
    await this.store.put('m', meta);
    await this.schedule(meta.expiresAt, now);
    return { ok: true, expiresAt: meta.expiresAt };
  }

  /**
   * Sets the cleanup alarm, but never later than one already waiting: the oldest item's deadline
   * must not be pushed back by a newer item (ADR-023: gone after 15 minutes, whatever happens).
   */
  private async schedule(target: number, now: number): Promise<void> {
    const cur = await this.store.getAlarm();
    if (cur === null || cur <= now || target < cur) await this.store.setAlarm(target);
  }

  private isPc(meta: Meta, hash: string): boolean {
    return TOKEN_HASH_RE.test(hash) && same(meta.pcHash, hash);
  }
  private phoneIndex(meta: Meta, hash: string): number {
    if (!TOKEN_HASH_RE.test(hash)) return 0;
    const i = meta.phones.findIndex((p) => same(p, hash));
    return i < 0 ? 0 : i + 1;
  }

  /** A phone joins (idempotent for the same token). At most two different phones. */
  async join(
    phoneHash: string,
    joinSecret: string,
    now: number,
  ): Promise<{ ok: true; phone: number; expiresAt: number; phones: number } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    if (!TOKEN_HASH_RE.test(phoneHash)) return fail(401, 'unauthorized', 'Bad phone token');
    // Joining needs the key (the QR code), not just the session id, which shows up in URLs.
    if (!same(s.meta.joinHash, await sha256Hex(joinSecret))) {
      return fail(401, 'unauthorized', 'This phone did not scan the QR code');
    }
    let phone = this.phoneIndex(s.meta, phoneHash);
    if (phone === 0) {
      if (s.meta.phones.length >= LINK_MAX_PHONES) {
        return fail(409, 'full', 'Two phones are already connected to this link');
      }
      s.meta.phones.push(phoneHash);
      phone = s.meta.phones.length;
      await this.store.put('m', s.meta);
    }
    return { ok: true, phone, expiresAt: s.meta.expiresAt, phones: s.meta.phones.length };
  }

  async putItem(
    phoneHash: string,
    id: string,
    body: Uint8Array,
    now: number,
  ): Promise<{ ok: true; item: LinkPcItem; duplicate: boolean } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    const { meta } = s;
    const phone = this.phoneIndex(meta, phoneHash);
    if (phone === 0) return fail(401, 'unauthorized', 'This phone has not joined this link');
    if (!ITEM_ID_RE.test(id)) return fail(400, 'invalid_request', 'Bad item id');
    if (body.length > LINK_MAX_ITEM_BYTES) return fail(413, 'too_large', 'The item is too large');
    if (!looksLikeEnvelope(body)) return fail(400, 'invalid_request', 'Not an encrypted item');

    const prior = await this.store.get<Dup>(dupKey(id));
    if (prior !== undefined) {
      const row = await this.store.get<ItemRow>(itemKey(prior.seq));
      // Already sent (and maybe already taken): say "fine" without storing a second copy.
      if (row) return { ok: true, item: await this.toPcItem(row), duplicate: true };
      return { ok: true, item: { seq: prior.seq, id, phone, at: now, data: '' }, duplicate: true };
    }

    const minute = Math.floor(now / 60_000);
    const count = ((await this.store.get<number>(rateKey(minute))) ?? 0) + 1;
    if (count > LINK_ITEMS_PER_MINUTE) {
      return fail(429, 'rate_limited', 'Too many items at once. Wait a moment.');
    }
    if (
      meta.pendingCount + 1 > LINK_MAX_PENDING_ITEMS ||
      meta.pendingBytes + body.length > LINK_MAX_PENDING_BYTES
    ) {
      return fail(429, 'rate_limited', 'The PC has not collected the earlier items yet.');
    }
    await this.store.put(rateKey(minute), count);

    const seq = meta.nextSeq;
    const chunks = Math.max(1, Math.ceil(body.length / CHUNK_BYTES));
    for (let n = 0; n < chunks; n++) {
      await this.store.put(chunkKey(seq, n), body.slice(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
    }
    const row: ItemRow = { seq, id, phone, at: now, size: body.length, chunks };
    await this.store.put(itemKey(seq), row);
    await this.store.put<Dup>(dupKey(id), { seq, at: now });
    meta.nextSeq = seq + 1;
    meta.pendingCount += 1;
    meta.pendingBytes += body.length;
    await this.store.put('m', meta);
    await this.schedule(Math.min(meta.expiresAt, now + LINK_ITEM_TTL_MS), now);
    return { ok: true, item: { seq, id, phone, at: now, data: toB64u(body) }, duplicate: false };
  }

  private async toPcItem(row: ItemRow): Promise<LinkPcItem> {
    const out = new Uint8Array(row.size);
    for (let n = 0; n < row.chunks; n++) {
      const part = await this.store.get<Uint8Array>(chunkKey(row.seq, n));
      if (part) out.set(part, n * CHUNK_BYTES);
    }
    return { seq: row.seq, id: row.id, phone: row.phone, at: row.at, data: toB64u(out) };
  }

  /** The PC reads what is waiting after `after` (oldest first, at most `limit`). */
  async pending(
    pcHash: string,
    after: number,
    limit: number,
    now: number,
  ): Promise<{ ok: true; items: LinkPcItem[]; expiresAt: number; phones: number } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    if (!this.isPc(s.meta, pcHash)) return fail(401, 'unauthorized', 'Not the PC of this link');
    const rows = [...(await this.store.list<ItemRow>('i:')).values()]
      .filter((r) => r.seq > after && now < r.at + LINK_ITEM_TTL_MS)
      .slice(0, limit);
    const items: LinkPcItem[] = [];
    for (const r of rows) items.push(await this.toPcItem(r));
    return { ok: true, items, expiresAt: s.meta.expiresAt, phones: s.meta.phones.length };
  }

  /** The PC took these items: they are deleted, and the phone that sent each is told. */
  async ack(
    pcHash: string,
    ids: string[],
    now: number,
  ): Promise<{ ok: true; removed: number } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    if (!this.isPc(s.meta, pcHash)) return fail(401, 'unauthorized', 'Not the PC of this link');
    return { ok: true, removed: await this.removeAcked(s.meta, ids, now) };
  }

  /** For a socket that already proved the PC's token: acknowledge without asking again. */
  async ackAuthed(ids: string[], now: number): Promise<number> {
    const s = await this.live(now);
    return s.ok ? this.removeAcked(s.meta, ids, now) : 0;
  }

  private async removeAcked(meta: Meta, ids: string[], now: number): Promise<number> {
    let removed = 0;
    for (const id of ids.slice(0, LINK_MAX_PENDING_ITEMS)) {
      if (!ITEM_ID_RE.test(id)) continue;
      const dup = await this.store.get<Dup>(dupKey(id));
      if (dup === undefined) continue;
      const row = await this.store.get<ItemRow>(itemKey(dup.seq));
      if (!row) continue;
      await this.removeItem(row, meta);
      await this.store.put(ackKey(row.phone, id), now);
      removed += 1;
    }
    if (removed > 0) await this.store.put('m', meta);
    return removed;
  }

  private async removeItem(row: ItemRow, meta: Meta): Promise<void> {
    const keys = [itemKey(row.seq)];
    for (let n = 0; n < row.chunks; n++) keys.push(chunkKey(row.seq, n));
    await this.store.delete(keys);
    meta.pendingCount = Math.max(0, meta.pendingCount - 1);
    meta.pendingBytes = Math.max(0, meta.pendingBytes - row.size);
  }

  /** A phone may read only: its own acknowledgements and the PC's greeting. Never an item. */
  async phoneStatus(
    phoneHash: string,
    now: number,
  ): Promise<{ ok: true; status: LinkPhoneStatus } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    const phone = this.phoneIndex(s.meta, phoneHash);
    if (phone === 0) return fail(401, 'unauthorized', 'This phone has not joined this link');
    const acks = await this.store.list<number>(`k:${String(phone)}:`);
    return {
      ok: true,
      status: {
        state: 'active',
        expiresAt: s.meta.expiresAt,
        acked: [...acks.keys()].map((k) => k.slice(`k:${String(phone)}:`.length)),
        hello: s.meta.hello,
      },
    };
  }

  /** The PC ends the link: every waiting item is deleted and nobody can send again. */
  async disconnect(pcHash: string, now: number): Promise<{ ok: true } | Fail> {
    const meta = await this.meta();
    if (!meta) return fail(404, 'not_found', 'This link does not exist');
    if (!this.isPc(meta, pcHash)) return fail(401, 'unauthorized', 'Not the PC of this link');
    if (!meta.disconnected) {
      // Everything goes except a tombstone, so a phone is told "disconnected", not "no such link".
      await this.store.deleteAll();
      await this.store.put<Meta>('m', {
        ...meta,
        hello: null,
        phones: [],
        disconnected: true,
        pendingCount: 0,
        pendingBytes: 0,
      });
      await this.store.setAlarm(Math.max(now + 60_000, Math.min(meta.expiresAt, now + 3_600_000)));
    }
    return { ok: true };
  }

  /** A joined phone's token check, before its body is read (no state change). */
  async isPhoneToken(phoneHash: string, now: number): Promise<{ ok: true } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    if (this.phoneIndex(s.meta, phoneHash) === 0) {
      return fail(401, 'unauthorized', 'This phone has not joined this link');
    }
    return { ok: true };
  }

  /** The PC's token check for a socket (no state change). */
  async isPcToken(pcHash: string, now: number): Promise<{ ok: true; expiresAt: number } | Fail> {
    const s = await this.live(now);
    if (!s.ok) return s;
    if (!this.isPc(s.meta, pcHash)) return fail(401, 'unauthorized', 'Not the PC of this link');
    return { ok: true, expiresAt: s.meta.expiresAt };
  }

  /**
   * Alarm: forget what has expired. Returns the next time it must run (null: nothing left, and the
   * session itself is gone). Items older than 15 minutes go even if the PC never came back.
   */
  async purge(now: number): Promise<number | null> {
    const meta = await this.meta();
    if (!meta) return null;
    if (now >= meta.expiresAt) {
      await this.store.deleteAll();
      return null;
    }
    let next = meta.expiresAt;
    for (const row of (await this.store.list<ItemRow>('i:')).values()) {
      if (now >= row.at + LINK_ITEM_TTL_MS) {
        await this.removeItem(row, meta);
      } else {
        next = Math.min(next, row.at + LINK_ITEM_TTL_MS);
      }
    }
    for (const [key, ackedAt] of await this.store.list<number>('k:')) {
      if (now >= ackedAt + LINK_ITEM_TTL_MS) await this.store.delete(key);
    }
    // An item id is remembered (to ignore a phone's retry) for as long as the item could live.
    for (const [key, dup] of await this.store.list<Dup>('x:')) {
      if (now >= dup.at + LINK_ITEM_TTL_MS) await this.store.delete(key);
    }
    const minute = Math.floor(now / 60_000);
    for (const key of (await this.store.list<number>('r:')).keys()) {
      if (Number(key.slice(2)) < minute - 1) await this.store.delete(key);
    }
    await this.store.put('m', meta);
    return next;
  }
}

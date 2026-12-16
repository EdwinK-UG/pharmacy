import {
  exportMetadata,
  LOCKED_CREDENTIAL_HASH,
  LOCKED_SIGNING_KEY_WRAP,
  OP_PAYLOAD_SCHEMAS,
  REDACTABLE_OP_TYPES,
  unfinishedRestoreIds,
  type ExportMetadata,
} from '@dawa/core';
import { LATEST_SCHEMA_VERSION, readSchemaVersion, type LedgerDatabase } from '@dawa/db';
import { sha256 } from '@noble/hashes/sha2.js';
import { sql, type Kysely } from 'kysely';
import { bytesToHex, utf8 } from './bytes.js';
import { redactOpForBackup } from './redaction.js';
import { BackupFormatError, RestoreUnfinishedError } from './errors.js';

/**
 * A logical snapshot of the whole database (ADR-011 §1): every table, every row, read inside ONE
 * transaction (so it is a consistent point in time) through the same executor interface on the
 * browser worker, the Tauri shell and Node. This is the portable equivalent of `VACUUM INTO`:
 * it gives a consistent compact copy, and it lets credentials be left out at the source.
 *
 * File layout (UTF-8 lines, then gzip and AES-GCM):
 *   line 1            {"t":"meta", ...}                the manifest (`SnapshotMeta`)
 *   per table         {"t":"table","name":..,"columns":[..]}  then one JSON array per row
 */

type Runner = Kysely<LedgerDatabase>;

export const SNAPSHOT_FORMAT = 'dawa-backup';
export const SNAPSHOT_FORMAT_VERSION = 1;

export interface ChainHead {
  deviceId: string;
  seq: number;
  hash: string;
}

export interface SnapshotMeta {
  t: 'meta';
  format: typeof SNAPSHOT_FORMAT;
  formatVersion: typeof SNAPSHOT_FORMAT_VERSION;
  backupId: string;
  createdAt: string;
  deviceId: string;
  /** Licence-ID watermark (PLAN §14.3 layer 4), from the same `exportMetadata` as every export. */
  export: ExportMetadata;
  schemaFingerprint: string;
  /**
   * The database schema version (migration number) of the app that made this backup, and the
   * distinct op types its ledger holds. A restore into an app that is older than the backup
   * (newer schema, or op types it does not know) is refused before anything is changed. Absent in
   * backups made before this field existed: those are checked from the ops table itself.
   */
  schemaVersion?: number;
  opTypes?: string[];
  tables: Record<string, { columns: string[]; rows: number }>;
  opCount: number;
  chainHeads: ChainHead[];
  /** `sha256:<hex>` of the credential-free table lines, in order. */
  contentDigest: string;
  /**
   * Credential ops whose hashes were replaced by the locked placeholder in THIS snapshot, with the
   * sha256 of each placeholder payload (`op id -> digest`, ADR-011 §4).
   */
  redactedOps: Record<string, string>;
  /** PIN and password hashes are never in a backup (ADR-011 §3). */
  credentialsExcluded: true;
}

export interface TableDef {
  name: string;
  columns: string[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Unexpected table or column name: ${name}`);
  return `"${name}"`;
}

/** Every user table (not SQLite's own), with its columns in order. Must be ordinary rowid tables. */
export async function listTables(db: Runner): Promise<TableDef[]> {
  const tables = await sql<{ name: string; sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'
      -- Projection checkpoints (ADR-025 §7) are a local cache of the projections: never backed up.
      AND substr(name, 1, 5) <> 'ckpt_'
      -- Device-local tables (wrong sign-in tries and the like) stay on the device they belong to.
      AND substr(name, 1, 6) <> 'local_'
    ORDER BY name
  `.execute(db);
  const out: TableDef[] = [];
  for (const t of tables.rows) {
    if (/WITHOUT\s+ROWID/i.test(t.sql)) {
      throw new Error(`Backup cannot read table ${t.name}: WITHOUT ROWID tables are not supported`);
    }
    const info = await sql<{
      name: string;
      cid: number;
    }>`${sql.raw(`PRAGMA table_info(${quoteIdent(t.name)})`)}`.execute(db);
    const columns = [...info.rows].sort((a, b) => a.cid - b.cid).map((c) => c.name);
    out.push({ name: t.name, columns });
  }
  return out;
}

export function schemaFingerprintOf(tables: readonly TableDef[]): string {
  const text = tables.map((t) => `${t.name}(${t.columns.join(',')})`).join('\n');
  return bytesToHex(sha256(utf8(text)));
}

type Cell = string | number | null | { $i: string };

function cell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number') return v;
  if (typeof v === 'bigint') return { $i: v.toString() };
  if (typeof v === 'boolean') return v ? 1 : 0;
  throw new Error('Backup found a value it cannot store (a binary column?)');
}

function restoreCell(v: unknown): string | number | bigint | null {
  if (v === null) return null;
  if (typeof v === 'string' || typeof v === 'number') return v;
  if (typeof v === 'object' && v !== null && '$i' in v)
    return BigInt(String((v as { $i: unknown }).$i));
  throw new BackupFormatError('This backup holds a value this app cannot read');
}

const PAGE_ROWS = 2_000;

export interface DumpResult {
  lines: string[];
  tables: Record<string, { columns: string[]; rows: number }>;
  schemaFingerprint: string;
  contentDigest: string;
  redactedOps: Record<string, string>;
  opCount: number;
  chainHeads: ChainHead[];
}

/**
 * Reads every table into credential-free lines and digests them. The caller supplies the
 * transaction (or accepts an unprotected read for the digest of a database nobody writes to).
 * `keepLines: false` computes only the digest (restore verification).
 */
export async function dumpDatabase(
  db: Runner,
  options: { keepLines?: boolean } = {},
): Promise<DumpResult> {
  const keep = options.keepLines ?? true;
  const defs = await listTables(db);
  const hasher = sha256.create();
  const lines: string[] = [];
  const tables: DumpResult['tables'] = {};
  const redactedOps: Record<string, string> = {};
  const enc = new TextEncoder();
  // Lines are digested a page at a time (each line followed by a newline, as one text): the same
  // bytes, so the same digest, as one line at a time, with far fewer encode and hash calls.
  let pending: string[] = [];
  const emit = (line: string) => {
    pending.push(line);
    if (keep) lines.push(line);
  };
  const flush = () => {
    if (pending.length === 0) return;
    pending.push('');
    hasher.update(enc.encode(pending.join('\n')));
    pending = [];
  };

  for (const def of defs) {
    emit(JSON.stringify({ t: 'table', name: def.name, columns: def.columns }));
    const idx = (col: string) => def.columns.indexOf(col);
    const iPin = def.name === 'users' ? idx('pin_hash') : -1;
    const iPw = def.name === 'users' ? idx('password_hash') : -1;
    // A signing key's secret half, wrapped under a password (ADR-035), stays behind too.
    const iKey = def.name === 'users' ? idx('signing_key_wrapped') : -1;
    const iPayload = def.name === 'ops' ? idx('payload') : -1;
    const iOpId = def.name === 'ops' ? idx('id') : -1;
    let last = Number.MIN_SAFE_INTEGER;
    let count = 0;
    for (;;) {
      const page = await sql<Record<string, unknown>>`
        SELECT rowid AS "__rid", * FROM ${sql.raw(quoteIdent(def.name))}
        WHERE rowid > ${last} ORDER BY rowid LIMIT ${PAGE_ROWS}
      `.execute(db);
      if (page.rows.length === 0) break;
      for (const row of page.rows) {
        last = Number(row['__rid']);
        const values: Cell[] = def.columns.map((c) => cell(row[c]));
        // Credentials never leave the device: a present hash becomes the locked placeholder.
        for (const i of [iPin, iPw]) {
          if (i >= 0 && typeof values[i] === 'string' && values[i] !== '') {
            values[i] = LOCKED_CREDENTIAL_HASH;
          }
        }
        if (iKey >= 0 && typeof values[iKey] === 'string' && values[iKey] !== '') {
          values[iKey] = LOCKED_SIGNING_KEY_WRAP;
        }
        if (iPayload >= 0 && typeof values[iPayload] === 'string') {
          // Every payload is still parsed, so a record that is not valid JSON stops the backup.
          // Only the op types that can hold a credential go on to be checked and redacted: every
          // other op is copied as it is (what `redactOpForBackup` returns for them).
          const payload = JSON.parse(values[iPayload]) as unknown;
          if (REDACTABLE_OP_TYPES.has(String(row['type']))) {
            const r = await redactOpForBackup({
              id: String(row['id']),
              tenantId: String(row['tenant_id']),
              branchId: String(row['branch_id']),
              deviceId: String(row['device_id']),
              seq: Number(row['seq']),
              hlc: String(row['hlc']),
              actorUserId: String(row['actor_user_id']),
              approverUserId: (row['approver_user_id'] as string | null) ?? null,
              type: String(row['type']),
              payload,
              schemaVersion: Number(row['schema_version']),
              prevHash: String(row['prev_hash']),
              hash: String(row['hash']),
            });
            if (r.digest !== null) {
              values[iPayload] = JSON.stringify(r.payload);
              redactedOps[String(values[iOpId])] = r.digest;
            }
          }
        }
        emit(JSON.stringify(values));
        count += 1;
      }
      flush();
      if (page.rows.length < PAGE_ROWS) break;
    }
    flush();
    tables[def.name] = { columns: def.columns, rows: count };
  }

  const heads = await sql<{ device_id: string; seq: number; hash: string }>`
    SELECT o.device_id AS device_id, o.seq AS seq, o.hash AS hash
    FROM ops o
    JOIN (SELECT device_id, MAX(seq) AS seq FROM ops GROUP BY device_id) m
      ON m.device_id = o.device_id AND m.seq = o.seq
    ORDER BY o.device_id
  `.execute(db);
  return {
    lines,
    tables,
    schemaFingerprint: schemaFingerprintOf(defs),
    contentDigest: `sha256:${bytesToHex(hasher.digest())}`,
    redactedOps,
    opCount: tables['ops']?.rows ?? 0,
    chainHeads: heads.rows.map((h) => ({
      deviceId: h.device_id,
      seq: Number(h.seq),
      hash: h.hash,
    })),
  };
}

/**
 * The digest of what a backup of this database would hold (credentials excluded). Two databases
 * with the same digest hold the same business records, settings, users and ledger. This is what
 * the restore test compares.
 */
export async function dbContentDigest(db: Runner): Promise<string> {
  return db
    .transaction()
    .execute(async (trx) => (await dumpDatabase(trx, { keepLines: false })).contentDigest);
}

export interface CreateSnapshotContext {
  deviceId: string;
  nowMs: number;
  backupId: string;
  /** The verified licence id when the app knows it (as for every export). */
  verifiedLicenceId?: string | null;
  /** A test build's stamp (ADR-016), carried in the backup's export metadata. */
  testStamp?: string | null;
}

export interface Snapshot {
  meta: SnapshotMeta;
  plaintext: Uint8Array;
}

async function distinctOpTypes(db: Runner): Promise<string[]> {
  const r = await sql<{ type: string }>`SELECT DISTINCT type FROM ops ORDER BY type`.execute(db);
  return r.rows.map((x) => x.type);
}

/** The op types this app can read (every op type has a payload schema). */
export function knownOpTypes(): ReadonlySet<string> {
  return new Set(Object.keys(OP_PAYLOAD_SCHEMAS));
}

/** Op types that this app does not know, from a list of types seen in a backup or segment. */
export function unknownOpTypes(types: Iterable<string>): string[] {
  const known = knownOpTypes();
  return [...new Set(types)].filter((t) => !known.has(t)).sort();
}

export function updateAppMessage(unknown: readonly string[]): string {
  const list = unknown.slice(0, 5).join(', ') + (unknown.length > 5 ? ', ...' : '');
  return `This backup holds records this version of the app does not know (${list}). Update the app first, then restore`;
}

export async function createSnapshot(db: Runner, ctx: CreateSnapshotContext): Promise<Snapshot> {
  return db.transaction().execute(async (trx) => {
    // A snapshot of a half-finished restore would hold credential ops nothing vouches for, and
    // could never be restored. Refuse until the restore record exists.
    if ((await unfinishedRestoreIds(trx)).length > 0) throw new RestoreUnfinishedError();
    const dump = await dumpDatabase(trx);
    const exportMeta = await exportMetadata(trx, 'backup', ctx.backupId, {
      deviceId: ctx.deviceId,
      nowMs: ctx.nowMs,
      verifiedLicenceId: ctx.verifiedLicenceId ?? null,
      testStamp: ctx.testStamp ?? null,
    });
    const meta: SnapshotMeta = {
      t: 'meta',
      format: SNAPSHOT_FORMAT,
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      backupId: ctx.backupId,
      createdAt: new Date(ctx.nowMs).toISOString(),
      deviceId: ctx.deviceId,
      export: exportMeta,
      schemaFingerprint: dump.schemaFingerprint,
      schemaVersion: await readSchemaVersion(trx),
      opTypes: await distinctOpTypes(trx),
      tables: dump.tables,
      opCount: dump.opCount,
      chainHeads: dump.chainHeads,
      contentDigest: dump.contentDigest,
      redactedOps: dump.redactedOps,
      credentialsExcluded: true,
    };
    return { meta, plaintext: utf8([JSON.stringify(meta), ...dump.lines].join('\n')) };
  });
}

type SnapshotRow = (string | number | bigint | null)[];

/**
 * One table of a parsed snapshot. Its rows stay where they are in the decrypted backup (only their
 * start and end are kept) and are read a chunk at a time while they are written to the database,
 * so a restore never holds the whole backup a second time as one long text and a third time as
 * JS arrays (R2: a 51,812-op restore needed about 540 MB more memory).
 */
export class SnapshotTable {
  readonly columns: string[];
  readonly #bytes: Uint8Array;
  /** The width every row was checked against when the backup was read. */
  readonly #width: number;
  /** Start and end byte offsets of each row line, two per row. */
  #spans: Uint32Array;
  #count = 0;
  #rows: SnapshotRow[] | null = null;

  constructor(columns: string[], bytes: Uint8Array) {
    this.columns = columns;
    this.#bytes = bytes;
    this.#width = columns.length;
    this.#spans = new Uint32Array(64);
  }

  /** Only `parseSnapshot` adds rows. */
  addSpan(start: number, end: number): void {
    if (this.#count * 2 + 2 > this.#spans.length) {
      const grown = new Uint32Array(this.#spans.length * 2);
      grown.set(this.#spans);
      this.#spans = grown;
    }
    this.#spans[this.#count * 2] = start;
    this.#spans[this.#count * 2 + 1] = end;
    this.#count += 1;
  }

  get rowCount(): number {
    return this.#rows ? this.#rows.length : this.#count;
  }

  /**
   * Every row as arrays, read once and kept (tests edit rows through this). A restore does not use
   * it: it reads rows a chunk at a time with `chunks`.
   */
  get rows(): SnapshotRow[] {
    if (!this.#rows) {
      const all: SnapshotRow[] = [];
      for (const chunk of this.chunks(PAGE_ROWS)) all.push(...chunk);
      this.#rows = all;
    }
    return this.#rows;
  }

  /** The rows in order, `size` at a time, each chunk read from the backup only when asked for. */
  *chunks(size: number): Generator<SnapshotRow[]> {
    if (this.#rows) {
      for (let i = 0; i < this.#rows.length; i += size) yield this.#rows.slice(i, i + size);
      return;
    }
    for (let i = 0; i < this.#count; i += size) {
      const end = Math.min(this.#count, i + size);
      const out: SnapshotRow[] = [];
      for (let r = i; r < end; r += 1) {
        out.push(
          parseRow(
            LINE_DECODER.decode(
              this.#bytes.subarray(this.#spans[r * 2] ?? 0, this.#spans[r * 2 + 1] ?? 0),
            ),
            this.#width,
          ),
        );
      }
      yield out;
    }
  }
}

const LINE_DECODER = new TextDecoder();

function parseRow(line: string, width: number): SnapshotRow {
  const values = (JSON.parse(line) as unknown[]).map(restoreCell);
  if (values.length !== width) {
    throw new BackupFormatError('This backup is damaged (a row has the wrong width)');
  }
  return values;
}

export interface ParsedSnapshot {
  meta: SnapshotMeta;
  tables: Map<string, SnapshotTable>;
}

export function parseSnapshot(plaintext: Uint8Array): ParsedSnapshot {
  // Line by line on the bytes themselves: decoding the whole backup into one string would hold it
  // a second time (twice its size again if any text is not plain ASCII).
  let pos = 0;
  const nextLine = (): { start: number; end: number } | null => {
    if (pos >= plaintext.length) return null;
    const nl = plaintext.indexOf(10, pos);
    const start = pos;
    const end = nl === -1 ? plaintext.length : nl;
    pos = nl === -1 ? plaintext.length : nl + 1;
    return { start, end };
  };
  const text = (span: { start: number; end: number }) =>
    LINE_DECODER.decode(plaintext.subarray(span.start, span.end));
  const first = nextLine();
  let meta: SnapshotMeta;
  try {
    meta = JSON.parse(first ? text(first) : '') as SnapshotMeta;
  } catch {
    throw new BackupFormatError('This backup has no readable manifest');
  }
  if (meta.t !== 'meta' || meta.format !== SNAPSHOT_FORMAT) {
    throw new BackupFormatError('This file is not a full Dawa backup');
  }
  if (meta.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new BackupFormatError(
      'This backup was made by a newer version of the app. Update the app',
    );
  }
  // Refuse a backup from a NEWER app before reading anything else: loading its tables into an
  // older schema could drop columns or replay ops this version cannot apply.
  if (typeof meta.schemaVersion === 'number' && meta.schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new BackupFormatError(
      `This backup was made by a newer version of the app (database version ${String(meta.schemaVersion)}, this app understands ${String(LATEST_SCHEMA_VERSION)}). Update the app first, then restore`,
    );
  }
  const tables: ParsedSnapshot['tables'] = new Map();
  // Unknown op types: from the manifest AND from the ops table itself (an older backup has no
  // list, and the manifest is not what is replayed).
  const seen = new Set<string>(meta.opTypes ?? []);
  let current: SnapshotTable | null = null;
  let typeIdx = -1;
  for (let span = nextLine(); span !== null; span = nextLine()) {
    if (span.end === span.start) continue;
    const firstByte = plaintext[span.start];
    if (firstByte === 0x7b /* { */) {
      const head = JSON.parse(text(span)) as { t?: string; name?: string; columns?: string[] };
      if (head.t !== 'table' || !head.name || !head.columns) {
        throw new BackupFormatError('This backup is damaged (bad table header)');
      }
      current = new SnapshotTable(head.columns, plaintext);
      typeIdx = head.name === 'ops' ? head.columns.indexOf('type') : -1;
      tables.set(head.name, current);
    } else if (current) {
      // Every row is read once here, so a damaged backup is refused before anything is changed.
      const values = parseRow(text(span), current.columns.length);
      if (typeIdx >= 0) seen.add(String(values[typeIdx]));
      current.addSpan(span.start, span.end);
    } else {
      throw new BackupFormatError('This backup is damaged (a row before any table)');
    }
  }
  for (const [name, def] of Object.entries(meta.tables)) {
    if (tables.get(name)?.rowCount !== def.rows) {
      throw new BackupFormatError(`This backup is incomplete (table ${name} is missing rows)`);
    }
  }
  const unknown = unknownOpTypes(seen);
  if (unknown.length > 0) throw new BackupFormatError(updateAppMessage(unknown));
  return { meta, tables };
}

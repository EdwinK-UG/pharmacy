import {
  exportMetadata,
  LOCKED_CREDENTIAL_HASH,
  OP_PAYLOAD_SCHEMAS,
  unfinishedRestoreIds,
  type ExportMetadata,
} from '@dawa/core';
import { LATEST_SCHEMA_VERSION, readSchemaVersion, type LedgerDatabase } from '@dawa/db';
import { sha256 } from '@noble/hashes/sha2.js';
import { sql, type Kysely } from 'kysely';
import { bytesToHex, fromUtf8, utf8 } from './bytes.js';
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

function q(name: string): string {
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
    }>`${sql.raw(`PRAGMA table_info(${q(t.name)})`)}`.execute(db);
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
  const emit = (line: string) => {
    hasher.update(enc.encode(line));
    hasher.update(NEWLINE);
    if (keep) lines.push(line);
  };

  for (const def of defs) {
    emit(JSON.stringify({ t: 'table', name: def.name, columns: def.columns }));
    const idx = (col: string) => def.columns.indexOf(col);
    const iPin = def.name === 'users' ? idx('pin_hash') : -1;
    const iPw = def.name === 'users' ? idx('password_hash') : -1;
    const iPayload = def.name === 'ops' ? idx('payload') : -1;
    const iOpId = def.name === 'ops' ? idx('id') : -1;
    let last = Number.MIN_SAFE_INTEGER;
    let count = 0;
    for (;;) {
      const page = await sql<Record<string, unknown>>`
        SELECT rowid AS "__rid", * FROM ${sql.raw(q(def.name))}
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
        if (iPayload >= 0 && typeof values[iPayload] === 'string') {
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
            payload: JSON.parse(values[iPayload]) as unknown,
            schemaVersion: Number(row['schema_version']),
            prevHash: String(row['prev_hash']),
            hash: String(row['hash']),
          });
          if (r.digest !== null) {
            values[iPayload] = JSON.stringify(r.payload);
            redactedOps[String(values[iOpId])] = r.digest;
          }
        }
        emit(JSON.stringify(values));
        count += 1;
      }
      if (page.rows.length < PAGE_ROWS) break;
    }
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

const NEWLINE = new Uint8Array([10]);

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

export interface ParsedSnapshot {
  meta: SnapshotMeta;
  tables: Map<string, { columns: string[]; rows: (string | number | bigint | null)[][] }>;
}

export function parseSnapshot(plaintext: Uint8Array): ParsedSnapshot {
  const text = fromUtf8(plaintext);
  let pos = 0;
  const nextLine = (): string | null => {
    if (pos >= text.length) return null;
    const end = text.indexOf('\n', pos);
    const line = end === -1 ? text.slice(pos) : text.slice(pos, end);
    pos = end === -1 ? text.length : end + 1;
    return line;
  };
  const first = nextLine();
  let meta: SnapshotMeta;
  try {
    meta = JSON.parse(first ?? '') as SnapshotMeta;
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
  let current: { columns: string[]; rows: (string | number | bigint | null)[][] } | null = null;
  for (let line = nextLine(); line !== null; line = nextLine()) {
    if (line === '') continue;
    if (line.startsWith('{')) {
      const head = JSON.parse(line) as { t?: string; name?: string; columns?: string[] };
      if (head.t !== 'table' || !head.name || !head.columns) {
        throw new BackupFormatError('This backup is damaged (bad table header)');
      }
      current = { columns: head.columns, rows: [] };
      tables.set(head.name, current);
    } else if (current) {
      const values = (JSON.parse(line) as unknown[]).map(restoreCell);
      if (values.length !== current.columns.length) {
        throw new BackupFormatError('This backup is damaged (a row has the wrong width)');
      }
      current.rows.push(values);
    } else {
      throw new BackupFormatError('This backup is damaged (a row before any table)');
    }
  }
  for (const [name, def] of Object.entries(meta.tables)) {
    if (tables.get(name)?.rows.length !== def.rows) {
      throw new BackupFormatError(`This backup is incomplete (table ${name} is missing rows)`);
    }
  }
  // Unknown op types: from the manifest AND from the ops table itself (an older backup has no
  // list, and the manifest is not what is replayed).
  const seen = new Set<string>(meta.opTypes ?? []);
  const ops = tables.get('ops');
  const typeIdx = ops ? ops.columns.indexOf('type') : -1;
  if (ops && typeIdx >= 0) for (const row of ops.rows) seen.add(String(row[typeIdx]));
  const unknown = unknownOpTypes(seen);
  if (unknown.length > 0) throw new BackupFormatError(updateAppMessage(unknown));
  return { meta, tables };
}

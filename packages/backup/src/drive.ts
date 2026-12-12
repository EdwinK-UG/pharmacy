import {
  isChainedSyncOp,
  type ChainedSyncOp,
  type SyncOpEnvelope,
  type SyncTransport,
} from '@dawa/sync';
import type { Op } from '@dawa/core';
import { concatBytes, utf8 } from './bytes.js';
import { openBackup, sealBackup, type BackupKeyset } from './container.js';
import { BackupFormatError } from './errors.js';
import { redactOpForBackup } from './redaction.js';
import { parseSegment, SEGMENT_FORMAT, type SegmentPayload } from './segments.js';

/**
 * Google Drive as a backup destination (PLAN §3.4 `gdrive`).
 *
 *  - Scope `drive.file` ONLY: the app sees only the files it created itself, so it cannot read
 *    anything else in the owner's Drive, and Google needs no restricted-scope review.
 *  - Everything uploaded is a sealed `.dawabak` / `.dawaseg` container: nothing readable ever
 *    leaves the PC (the transport refuses to upload anything that is not).
 *  - The OAuth client id is the pharmacy's own, configured in settings. Tokens are obtained in
 *    the browser and kept in memory only.
 *  - The Drive API is behind `DriveApi`, so tests and E2E run against an in-memory or mocked
 *    server and never touch Google.
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_FOLDER_NAME = 'Dawa backups';

export interface DriveFile {
  id: string;
  name: string;
  size: number;
  /** ISO time Drive created it. */
  createdTime: string;
}

export interface DriveApi {
  ensureFolder(name: string): Promise<string>;
  list(folderId: string): Promise<DriveFile[]>;
  upload(folderId: string, name: string, data: Uint8Array): Promise<DriveFile>;
  download(fileId: string): Promise<Uint8Array>;
  remove(fileId: string): Promise<void>;
}

/** No network, or Google could not be reached: the work stays queued and is retried. */
export class DriveNetworkError extends Error {
  constructor(message = 'Could not reach Google Drive (no internet?)') {
    super(message);
    this.name = 'DriveNetworkError';
  }
}

/** The owner has to sign in to Google again (token missing, expired or refused). */
export class DriveAuthError extends Error {
  constructor(message = 'Sign in to Google Drive again') {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export class DriveApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DriveApiError';
  }
}

export interface AccessTokenProvider {
  getAccessToken(): Promise<string>;
  /** The token was refused: forget it so the next call asks for a fresh one. */
  invalidate(): void;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FILE_FIELDS = 'id,name,size,createdTime';

/** Files at least this big go up in parts (Google's advice: one request up to 5 MB). */
export const RESUMABLE_MIN_BYTES = 5 * 1024 * 1024;
/** One part of a resumable upload: a multiple of 256 KiB, as Drive requires. */
export const RESUMABLE_CHUNK_BYTES = 4 * 1024 * 1024;
/** Drive keeps a session about a week; an older one than this is not trusted and starts again. */
export const RESUMABLE_SESSION_MAX_AGE_MS = 24 * 3_600_000;
/** Dropped parts in a row that one pass waits out before it leaves the rest to the next pass. */
const RESUMABLE_RETRIES = 4;

export interface UploadSession {
  uri: string;
  startedAtMs: number;
}

/** Unfinished resumable uploads by folder, file name and size (kept in memory only). */
export type UploadSessions = Map<string, UploadSession>;

type UploadStatus =
  | { kind: 'done'; file: DriveFile }
  | { kind: 'partial'; next: number }
  | { kind: 'gone' };

/** A dropped line or a busy Drive: worth asking how much arrived and carrying on. */
function isPassingUploadFailure(err: unknown): boolean {
  if (err instanceof DriveNetworkError) return true;
  return err instanceof DriveApiError && (err.status === 429 || err.status >= 500);
}

/** The next byte Drive wants, from a 308 reply's `Range: bytes=0-N` (none: nothing kept yet). */
function rangeEnd(res: Response): number {
  const m = /^bytes=0-(\d+)$/.exec(res.headers.get('Range') ?? '');
  return m?.[1] ? Number(m[1]) + 1 : 0;
}

async function driveFileOf(res: Response, size: number): Promise<DriveFile> {
  const f = (await res.json()) as {
    id: string;
    name: string;
    size?: string;
    createdTime: string;
  };
  return { id: f.id, name: f.name, size: Number(f.size ?? size), createdTime: f.createdTime };
}

export class RestDriveApi implements DriveApi {
  constructor(
    private readonly tokens: AccessTokenProvider,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
    /**
     * Unfinished resumable uploads. Give every adapter of the app the same map: a new adapter is
     * made for each backup pass, and the next pass resumes what this one could not finish.
     */
    private readonly sessions: UploadSessions = new Map(),
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private async request(
    url: string,
    init: RequestInit = {},
    opts: {
      /** Statuses that are an answer, not an error (308: a resumable upload is not finished). */
      accept?: readonly number[];
      /**
       * Retry 429 and 5xx here. Off for a part of a resumable upload: Drive may have kept some
       * of it, so the upload asks how much arrived before it sends more.
       */
      retryBusy?: boolean;
    } = {},
  ): Promise<Response> {
    const retryBusy = opts.retryBusy ?? true;
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.tokens.getAccessToken();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            Authorization: `Bearer ${token}`,
          },
        });
      } catch {
        throw new DriveNetworkError();
      }
      if (opts.accept?.includes(res.status)) return res;
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        this.tokens.invalidate();
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        // 403 here is a refused scope or a revoked grant; a quota or rate limit is retried below.
        const text = await res.text().catch(() => '');
        if (
          res.status === 401 ||
          /insufficient|forbidden|scope|access.not.configured/i.test(text)
        ) {
          throw new DriveAuthError();
        }
        if (attempt < 3) {
          await this.sleep(400 * 2 ** attempt);
          continue;
        }
        throw new DriveApiError(res.status, 'Google Drive refused the request');
      }
      if (res.status === 429 || res.status >= 500) {
        if (retryBusy && attempt < 3) {
          await this.sleep(400 * 2 ** attempt);
          continue;
        }
        throw new DriveApiError(
          res.status,
          `Google Drive is busy or not working right now (error ${String(res.status)})`,
        );
      }
      if (!res.ok) throw new DriveApiError(res.status, `Google Drive error ${String(res.status)}`);
      return res;
    }
  }

  async ensureFolder(name: string): Promise<string> {
    const q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const found = await this.request(
      `${API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive&pageSize=10`,
    );
    const body = (await found.json()) as { files?: { id: string }[] };
    const existing = body.files?.[0];
    if (existing) return existing.id;
    const created = await this.request(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }),
    });
    return ((await created.json()) as { id: string }).id;
  }

  async list(folderId: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken = '';
    do {
      const q = `'${folderId}' in parents and trashed = false`;
      const res = await this.request(
        `${API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(${FILE_FIELDS})&pageSize=1000&spaces=drive${
          pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
        }`,
      );
      const body = (await res.json()) as {
        nextPageToken?: string;
        files?: { id: string; name: string; size?: string; createdTime: string }[];
      };
      for (const f of body.files ?? []) {
        out.push({ id: f.id, name: f.name, size: Number(f.size ?? 0), createdTime: f.createdTime });
      }
      pageToken = body.nextPageToken ?? '';
    } while (pageToken);
    return out;
  }

  /**
   * A file bigger than `RESUMABLE_MIN_BYTES` (the daily snapshot) goes up in parts through a Drive
   * resumable upload: a dropped connection costs at most the part in flight, not the whole file
   * (R2: on a slow line the snapshot could never finish). The session is kept in `sessions` when
   * the pass gives up, so the next pass, which re-sends the same held snapshot, carries on from
   * what Drive already has. Smaller files go up in one request.
   */
  async upload(folderId: string, name: string, data: Uint8Array): Promise<DriveFile> {
    if (data.length < RESUMABLE_MIN_BYTES) return this.uploadMultipart(folderId, name, data);
    return this.uploadResumable(folderId, name, data);
  }

  private async uploadMultipart(
    folderId: string,
    name: string,
    data: Uint8Array,
  ): Promise<DriveFile> {
    const boundary = `dawa-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const head = utf8(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
        name,
        parents: [folderId],
      })}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = utf8(`\r\n--${boundary}--`);
    const body = concatBytes(head, data, tail);
    const res = await this.request(`${UPLOAD}/files?uploadType=multipart&fields=${FILE_FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: new Blob([body as unknown as ArrayBuffer]),
    });
    return driveFileOf(res, data.length);
  }

  private async uploadResumable(
    folderId: string,
    name: string,
    data: Uint8Array,
  ): Promise<DriveFile> {
    const total = data.length;
    const key = `${folderId}/${name}/${String(total)}`;
    // Sessions too old to trust, and those of snapshots that were dropped, are forgotten.
    for (const [k, v] of this.sessions) {
      if (this.nowMs() - v.startedAtMs >= RESUMABLE_SESSION_MAX_AGE_MS) this.sessions.delete(k);
    }
    let session = this.sessions.get(key) ?? null;
    // A session from an earlier pass: ask Drive how much of this file it already has.
    let askFirst = session !== null;
    if (!session) {
      session = await this.startUpload(folderId, name, total);
      this.sessions.set(key, session);
    }
    let offset = 0;
    let tries = 0;
    let restarted = false;
    /** A part failed or did not move the upload on: wait, or leave the rest to the next pass. */
    const setback = async (err: unknown): Promise<void> => {
      tries += 1;
      if (tries > RESUMABLE_RETRIES) throw err; // the session stays: the next pass resumes it
      await this.sleep(1_000 * 2 ** (tries - 1));
    };
    /** Drive forgot the session (it keeps one about a week): start the file again, once. */
    const restart = async (): Promise<UploadSession> => {
      this.sessions.delete(key);
      if (restarted) {
        throw new DriveApiError(404, 'Google Drive lost the upload. It will be tried again');
      }
      restarted = true;
      const fresh = await this.startUpload(folderId, name, total);
      this.sessions.set(key, fresh);
      offset = 0;
      askFirst = false;
      return fresh;
    };
    for (;;) {
      if (askFirst) {
        let st: UploadStatus;
        try {
          st = await this.uploadStatus(session.uri, total);
        } catch (err) {
          if (!isPassingUploadFailure(err)) throw err;
          await setback(err);
          continue;
        }
        askFirst = false;
        if (st.kind === 'done') {
          this.sessions.delete(key);
          return st.file;
        }
        if (st.kind === 'gone') {
          session = await restart();
          continue;
        }
        offset = st.next;
      }
      if (offset >= total) {
        // Drive holds every byte but has not said the file is done: ask again.
        await setback(new DriveApiError(308, 'Google Drive did not finish the upload'));
        askFirst = true;
        continue;
      }
      const end = Math.min(total, offset + RESUMABLE_CHUNK_BYTES);
      let res: Response;
      try {
        res = await this.request(
          session.uri,
          {
            method: 'PUT',
            headers: {
              'Content-Range': `bytes ${String(offset)}-${String(end - 1)}/${String(total)}`,
            },
            body: new Blob([data.subarray(offset, end) as unknown as ArrayBuffer]),
          },
          { accept: [308, 404, 410], retryBusy: false },
        );
      } catch (err) {
        // The line dropped or Drive was busy: wait, ask how much arrived, carry on from there.
        if (!isPassingUploadFailure(err)) throw err;
        await setback(err);
        askFirst = true;
        continue;
      }
      if (res.status === 404 || res.status === 410) {
        session = await restart();
        continue;
      }
      if (res.status === 308) {
        // Drive says how much it holds; a part it did not keep whole is sent again from there.
        const next = rangeEnd(res);
        if (next > offset) tries = 0;
        else await setback(new DriveApiError(308, 'Google Drive did not take the upload'));
        offset = next;
        continue;
      }
      this.sessions.delete(key);
      return driveFileOf(res, total);
    }
  }

  private async startUpload(folderId: string, name: string, total: number): Promise<UploadSession> {
    const res = await this.request(`${UPLOAD}/files?uploadType=resumable&fields=${FILE_FIELDS}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/octet-stream',
        'X-Upload-Content-Length': String(total),
      },
      body: JSON.stringify({ name, parents: [folderId] }),
    });
    const uri = res.headers.get('Location');
    if (!uri?.startsWith(`${UPLOAD}/`)) {
      throw new DriveApiError(res.status, 'Google Drive did not start the upload');
    }
    return { uri, startedAtMs: this.nowMs() };
  }

  /** How much of a resumable upload Drive holds (an empty part with `bytes *` asks). */
  private async uploadStatus(uri: string, total: number): Promise<UploadStatus> {
    const res = await this.request(
      uri,
      { method: 'PUT', headers: { 'Content-Range': `bytes */${String(total)}` } },
      { accept: [308, 404, 410], retryBusy: false },
    );
    if (res.status === 404 || res.status === 410) return { kind: 'gone' };
    if (res.status === 308) return { kind: 'partial', next: rangeEnd(res) };
    return { kind: 'done', file: await driveFileOf(res, total) };
  }

  async download(fileId: string): Promise<Uint8Array> {
    const res = await this.request(`${API}/files/${encodeURIComponent(fileId)}?alt=media`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async remove(fileId: string): Promise<void> {
    await this.request(`${API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  }
}

/** An in-memory Drive for unit tests and local development. Same contract as the REST adapter. */
export class MemoryDriveApi implements DriveApi {
  readonly files = new Map<string, { file: DriveFile; data: Uint8Array; folderId: string }>();
  private nextId = 1;
  private folders = new Map<string, string>();
  /** Set to make every call fail as if offline. */
  offline = false;
  /** Names of calls made, for assertions. */
  readonly calls: string[] = [];

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  private guard(call: string): void {
    this.calls.push(call);
    if (this.offline) throw new DriveNetworkError();
  }

  ensureFolder(name: string): Promise<string> {
    this.guard('ensureFolder');
    let id = this.folders.get(name);
    if (!id) {
      id = `folder-${String(this.nextId++)}`;
      this.folders.set(name, id);
    }
    return Promise.resolve(id);
  }

  list(folderId: string): Promise<DriveFile[]> {
    this.guard('list');
    return Promise.resolve(
      [...this.files.values()].filter((f) => f.folderId === folderId).map((f) => f.file),
    );
  }

  upload(folderId: string, name: string, data: Uint8Array): Promise<DriveFile> {
    this.guard('upload');
    const id = `file-${String(this.nextId++)}`;
    const file: DriveFile = {
      id,
      name,
      size: data.length,
      createdTime: new Date(this.nowMs()).toISOString(),
    };
    this.files.set(id, { file, data: data.slice(), folderId });
    return Promise.resolve(file);
  }

  download(fileId: string): Promise<Uint8Array> {
    this.guard('download');
    const f = this.files.get(fileId);
    if (!f) return Promise.reject(new DriveApiError(404, 'Not found'));
    return Promise.resolve(f.data.slice());
  }

  remove(fileId: string): Promise<void> {
    this.guard('remove');
    this.files.delete(fileId);
    return Promise.resolve();
  }
}

// ---- naming ---------------------------------------------------------------------------------

const pad = (n: number, w: number) => String(n).padStart(w, '0');

export function snapshotFileName(
  createdAtIso: string,
  backupId: string,
  /**
   * A TEST build's snapshot says so in its name (ADR-016). The mark goes AFTER the time stamp, so
   * names still sort by time (retention keeps the newest by name) and still match `isSnapshotName`.
   */
  testBuild = false,
): string {
  const stamp = createdAtIso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const test = testBuild ? '-TEST' : '';
  return `dawa-snapshot-${stamp}-${backupId.replace(/[^A-Za-z0-9]/g, '').slice(-8)}${test}.dawabak`;
}

export function segmentFileName(deviceId: string, fromSeq: number, toSeq: number): string {
  return `dawa-ops-${deviceId.replace(/[^A-Za-z0-9_-]/g, '')}-${pad(fromSeq, 10)}-${pad(toSeq, 10)}.dawaseg`;
}

export interface ParsedSegmentName {
  deviceId: string;
  fromSeq: number;
  toSeq: number;
}

export function parseSegmentFileName(name: string): ParsedSegmentName | null {
  const m = /^dawa-ops-(.+)-(\d{10})-(\d{10})\.dawaseg$/.exec(name);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return { deviceId: m[1], fromSeq: Number(m[2]), toSeq: Number(m[3]) };
}

export const isSnapshotName = (name: string): boolean => /^dawa-snapshot-.+\.dawabak$/.test(name);

// ---- the transport --------------------------------------------------------------------------

/** How many daily snapshots Drive keeps; older ones, and segments before them, are deleted. */
export const KEEP_SNAPSHOTS = 14;

/**
 * Looks sealed (starts with the container magic). The last line of defence behind "never upload
 * unencrypted data": whatever a caller passes, a plaintext file is refused here.
 */
function assertSealed(bytes: Uint8Array): void {
  const magic = 'DAWABAK1';
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic.charCodeAt(i)) {
      throw new BackupFormatError('Refusing to upload data that is not an encrypted backup');
    }
  }
}

export class GDriveTransport implements SyncTransport {
  readonly kind = 'gdrive' as const;
  private folderId: string | null = null;

  constructor(
    private readonly api: DriveApi,
    /** Needed to push and pull ops; a restore on a fresh PC lists and downloads without one. */
    private readonly keyset: BackupKeyset | null,
    private readonly options: { folderName?: string; nowMs?: () => number } = {},
  ) {}

  private async folder(): Promise<string> {
    this.folderId ??= await this.api.ensureFolder(this.options.folderName ?? DRIVE_FOLDER_NAME);
    return this.folderId;
  }

  /**
   * A cheap check, made before any heavy work, that Google can be reached and the sign-in still
   * works: it gets an access token and looks the backup folder up. It fails exactly as an upload
   * would (`DriveNetworkError` offline, `DriveAuthError` when the owner must connect again), so a
   * pass that cannot upload stops before it reads the database or seals anything.
   */
  async probe(): Promise<void> {
    this.folderId = await this.api.ensureFolder(this.options.folderName ?? DRIVE_FOLDER_NAME);
  }

  /** Uploads already-sealed bytes under `name`. */
  async putSealed(name: string, sealed: Uint8Array): Promise<DriveFile> {
    assertSealed(sealed);
    return this.api.upload(await this.folder(), name, sealed);
  }

  async listFiles(): Promise<DriveFile[]> {
    return this.api.list(await this.folder());
  }

  async getFile(file: DriveFile): Promise<Uint8Array> {
    return this.api.download(file.id);
  }

  async removeFile(file: DriveFile): Promise<void> {
    await this.api.remove(file.id);
  }

  /**
   * Seals the ops as one segment and uploads it. Ops must carry their chain fields so the receiver
   * can verify them. Credential hashes are replaced before sealing.
   */
  private requireKeyset(): BackupKeyset {
    if (!this.keyset) throw new Error('Backup keys are needed to send or read ops');
    return this.keyset;
  }

  async push(ops: SyncOpEnvelope[]): Promise<{ acceptedUpTo: string }> {
    const keyset = this.requireKeyset();
    const chained: ChainedSyncOp[] = [];
    for (const o of ops) {
      if (!isChainedSyncOp(o)) {
        throw new Error('Drive backup needs ops with their hash-chain fields');
      }
      chained.push(o);
    }
    const first = chained[0];
    const last = chained[chained.length - 1];
    if (!first || !last) return { acceptedUpTo: '' };
    if (chained.some((o) => o.deviceId !== first.deviceId)) {
      throw new Error('One segment holds the ops of one device');
    }
    const redactedOps: Record<string, string> = {};
    const redactedList: Op[] = [];
    for (const o of chained) {
      const r = await redactOpForBackup({
        id: o.id,
        tenantId: o.tenantId,
        branchId: o.branchId,
        deviceId: o.deviceId,
        seq: o.seq,
        hlc: o.hlc,
        actorUserId: o.actorUserId,
        approverUserId: o.approverUserId ?? null,
        type: o.type,
        payload: o.payload,
        schemaVersion: o.schemaVersion,
        prevHash: o.prevHash,
        hash: o.hash,
      });
      if (r.digest !== null) redactedOps[o.id] = r.digest;
      redactedList.push({ ...o, payload: r.payload } as unknown as Op);
    }
    const payload: SegmentPayload = {
      format: SEGMENT_FORMAT,
      formatVersion: 1,
      deviceId: first.deviceId,
      fromSeq: first.seq,
      toSeq: last.seq,
      createdAt: new Date((this.options.nowMs ?? Date.now)()).toISOString(),
      redactedOps,
      ops: redactedList,
    };
    const sealed = await sealBackup({
      kind: 'segment',
      keyset,
      plaintext: utf8(JSON.stringify(payload)),
    });
    await this.putSealed(segmentFileName(first.deviceId, first.seq, last.seq), sealed);
    return { acceptedUpTo: last.id };
  }

  /** `cursor` is the name of the last segment file already read. */
  async *pull(cursor: string | null): AsyncIterable<{ ops: SyncOpEnvelope[]; cursor: string }> {
    const keyset = this.requireKeyset();
    const files = (await this.listFiles())
      .filter((f) => parseSegmentFileName(f.name) !== null)
      .sort((a, b) => a.name.localeCompare(b.name))
      .filter((f) => cursor === null || f.name > cursor);
    for (const f of files) {
      const opened = await openBackup(await this.getFile(f), {
        dataKey: fromHex(keyset.dataKeyHex),
      });
      const seg = parseSegment(opened.plaintext);
      yield { ops: seg.ops as unknown as SyncOpEnvelope[], cursor: f.name };
    }
  }
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** What a restore finds in Drive: snapshots newest first, and the op segments. */
export interface DriveInventory {
  snapshots: DriveFile[];
  segments: { file: DriveFile; parsed: ParsedSegmentName }[];
}

export async function inventory(transport: GDriveTransport): Promise<DriveInventory> {
  const files = await transport.listFiles();
  const snapshots = files
    .filter((f) => isSnapshotName(f.name))
    .sort((a, b) => b.name.localeCompare(a.name));
  const segments = files
    .map((file) => ({ file, parsed: parseSegmentFileName(file.name) }))
    .filter((s): s is { file: DriveFile; parsed: ParsedSegmentName } => s.parsed !== null)
    .sort((a, b) => a.file.name.localeCompare(b.file.name));
  return { snapshots, segments };
}

/**
 * Deletes snapshots beyond the newest `KEEP_SNAPSHOTS`, and segments uploaded before the oldest
 * snapshot kept (that snapshot already contains everything they hold). Deleting is best-effort.
 */
export async function pruneDrive(
  transport: GDriveTransport,
  keep: number = KEEP_SNAPSHOTS,
): Promise<number> {
  const inv = await inventory(transport);
  const kept = inv.snapshots.slice(0, keep);
  const oldestKept = kept[kept.length - 1];
  if (!oldestKept || inv.snapshots.length <= keep) return 0;
  let removed = 0;
  for (const s of inv.snapshots.slice(keep)) {
    await transport.removeFile(s);
    removed += 1;
  }
  for (const seg of inv.segments) {
    if (seg.file.createdTime < oldestKept.createdTime) {
      await transport.removeFile(seg.file);
      removed += 1;
    }
  }
  return removed;
}

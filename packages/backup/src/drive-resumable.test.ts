import { describe, expect, it } from 'vitest';
import {
  DriveNetworkError,
  RESUMABLE_CHUNK_BYTES,
  RESUMABLE_MIN_BYTES,
  RESUMABLE_SESSION_MAX_AGE_MS,
  RestDriveApi,
  type AccessTokenProvider,
  type UploadSessions,
} from './drive.js';

/**
 * R2 (backup, SHOULD): the daily Drive snapshot went up as one request, so a dropped connection
 * meant sending the whole file again, and on a slow line it might never finish. A big file now
 * goes up through a Drive resumable upload, and a pass that gives up leaves the rest to the next.
 */

const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const MIB = 1024 * 1024;
const QUANTUM = 256 * 1024;

const tokens = (): AccessTokenProvider => ({
  getAccessToken: () => Promise.resolve('tok-1'),
  invalidate: () => undefined,
});
const noWait = () => Promise.resolve();

/** Byte for byte (a deep equal of megabytes is far too slow in the test runner). */
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean =>
  a !== undefined && Buffer.compare(a, b) === 0;

function bytesOf(size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = 2463534242;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

interface Session {
  name: string;
  total: number;
  received: Uint8Array[];
  have: number;
  gone: boolean;
}

/** Google's resumable upload protocol, as far as the app uses it, with ways to break the line. */
function fakeResumableDrive() {
  const sessions = new Map<string, Session>();
  const files = new Map<string, Uint8Array>();
  const log: { method: string; url: string; range?: string; bytes: number }[] = [];
  let next = 1;
  const state = {
    offline: false,
    /** The next part is cut off after this many bytes reach Drive (it keeps whole 256 KiB). */
    dropNextPartAfter: null as number | null,
    /** Go offline once this many parts have gone up. */
    offlineAfterParts: null as number | null,
    /** The next part gets this busy reply. */
    busyNextPart: null as number | null,
  };
  let partsDone = 0;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  const incomplete = (s: Session) =>
    new Response(null, {
      status: 308,
      headers: s.have > 0 ? { Range: `bytes=0-${String(s.have - 1)}` } : {},
    });
  const finish = (s: Session, id: string) => {
    const all = new Uint8Array(s.total);
    let at = 0;
    for (const p of s.received) {
      all.set(p, at);
      at += p.length;
    }
    files.set(id, all);
    return json(200, { id, name: s.name, size: String(s.total), createdTime: '2026-12-12' });
  };

  const fetchImpl = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : null;
    log.push({ method, url, range: headers['Content-Range'], bytes: body?.length ?? 0 });
    if (state.offline) throw new TypeError('Failed to fetch');
    if (method === 'POST' && url.startsWith(`${UPLOAD}/files?uploadType=multipart`)) {
      const id = `file-${String(next++)}`;
      files.set(id, body ?? new Uint8Array());
      return json(200, { id, name: 'small', size: String(body?.length ?? 0), createdTime: 'x' });
    }
    if (method === 'POST' && url.startsWith(`${UPLOAD}/files?uploadType=resumable`)) {
      const meta = JSON.parse(String(init.body)) as { name: string };
      const id = `s${String(next++)}`;
      sessions.set(id, {
        name: meta.name,
        total: Number(headers['X-Upload-Content-Length']),
        received: [],
        have: 0,
        gone: false,
      });
      return new Response(null, {
        status: 200,
        headers: { Location: `${UPLOAD}/files?uploadType=resumable&upload_id=${id}` },
      });
    }
    const sid = /upload_id=(\w+)/.exec(url)?.[1] ?? '';
    const s = sessions.get(sid);
    if (method !== 'PUT' || !s) return json(400, { error: 'unexpected request' });
    if (s.gone) return json(404, { error: 'session expired' });
    const range = headers['Content-Range'] ?? '';
    if (range === `bytes */${String(s.total)}`) {
      return s.have === s.total ? finish(s, `file-${sid}`) : incomplete(s);
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (!m || !body || Number(m[1]) !== s.have || Number(m[2]) - Number(m[1]) + 1 !== body.length) {
      return json(400, { error: `bad part ${range} (Drive holds ${String(s.have)})` });
    }
    if (state.busyNextPart !== null) {
      const status = state.busyNextPart;
      state.busyNextPart = null;
      return json(status, { error: 'busy' });
    }
    if (state.dropNextPartAfter !== null) {
      const kept = Math.floor(Math.min(body.length, state.dropNextPartAfter) / QUANTUM) * QUANTUM;
      state.dropNextPartAfter = null;
      s.received.push(body.slice(0, kept));
      s.have += kept;
      throw new TypeError('network connection was lost');
    }
    s.received.push(body);
    s.have += body.length;
    partsDone += 1;
    if (state.offlineAfterParts !== null && partsDone >= state.offlineAfterParts) {
      state.offline = true;
      state.offlineAfterParts = null;
    }
    return s.have === s.total ? finish(s, `file-${sid}`) : incomplete(s);
  };

  const sent = () => log.filter((c) => c.method === 'PUT').reduce((n, c) => n + c.bytes, 0);
  const starts = () =>
    log.filter((c) => c.url.includes('uploadType=resumable') && c.method === 'POST');
  return { fetchImpl, files, sessions, log, state, sent, starts };
}

describe('Drive snapshot upload that can resume (R2)', () => {
  it('a big file goes up in parts and arrives whole', async () => {
    const drive = fakeResumableDrive();
    const api = new RestDriveApi(tokens(), drive.fetchImpl, noWait);
    const data = bytesOf(13 * MIB);
    const file = await api.upload('folder-1', 'dawa-snapshot-a.dawabak', data);
    expect(same(drive.files.get(file.id), data)).toBe(true);
    expect(file.size).toBe(data.length);
    expect(drive.starts()).toHaveLength(1);
    const parts = drive.log.filter((c) => c.method === 'PUT').map((c) => c.bytes);
    expect(parts).toEqual([4 * MIB, 4 * MIB, 4 * MIB, 1 * MIB]);
    expect(RESUMABLE_CHUNK_BYTES % QUANTUM).toBe(0);
  });

  it('a dropped connection costs only the part in flight, not the whole file', async () => {
    const drive = fakeResumableDrive();
    const data = bytesOf(13 * MIB);
    // The line drops while the second part is going up; Drive kept 1.5 MiB of it.
    let parts = 0;
    const fetchImpl = (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && init.body && (parts += 1) === 2) {
        drive.state.dropNextPartAfter = 1.5 * MIB;
      }
      return drive.fetchImpl(url, init);
    };
    const file = await new RestDriveApi(tokens(), fetchImpl, noWait).upload(
      'folder-1',
      'dawa-snapshot-b.dawabak',
      data,
    );
    expect(same(drive.files.get(file.id), data)).toBe(true);
    // One session: nothing was sent from the start again.
    expect(drive.starts()).toHaveLength(1);
    expect(drive.sent()).toBeLessThanOrEqual(data.length + 4 * MIB);
    // It asked Drive how much arrived, and sent the next part from there.
    const after = drive.log.findIndex((c) => c.range === `bytes */${String(data.length)}`);
    expect(after).toBeGreaterThan(0);
    expect(drive.log[after + 1]?.range).toBe(
      `bytes ${String(5.5 * MIB)}-${String(9.5 * MIB - 1)}/${String(data.length)}`,
    );
  });

  it('a pass that gives up leaves the rest to the next pass, which carries on from there', async () => {
    const drive = fakeResumableDrive();
    const sessions: UploadSessions = new Map();
    const data = bytesOf(13 * MIB);
    drive.state.offlineAfterParts = 2; // the line goes down after 8 MiB are in Drive
    await expect(
      new RestDriveApi(tokens(), drive.fetchImpl, noWait, sessions).upload(
        'folder-1',
        'dawa-snapshot-c.dawabak',
        data,
      ),
    ).rejects.toBeInstanceOf(DriveNetworkError);
    expect(sessions.size).toBe(1);

    // The next pass makes a new adapter (the app does, each pass) with the same sessions.
    drive.state.offline = false;
    const sentBefore = drive.sent();
    const file = await new RestDriveApi(tokens(), drive.fetchImpl, noWait, sessions).upload(
      'folder-1',
      'dawa-snapshot-c.dawabak',
      data,
    );
    expect(same(drive.files.get(file.id), data)).toBe(true);
    expect(drive.starts()).toHaveLength(1);
    expect(drive.sent() - sentBefore).toBe(5 * MIB);
    expect(sessions.size).toBe(0);
  });

  it('a session Drive forgot, or one older than a day, starts the file again', async () => {
    const drive = fakeResumableDrive();
    const sessions: UploadSessions = new Map();
    const data = bytesOf(9 * MIB);
    drive.state.offlineAfterParts = 1;
    await expect(
      new RestDriveApi(tokens(), drive.fetchImpl, noWait, sessions).upload('f', 'd.dawabak', data),
    ).rejects.toBeInstanceOf(DriveNetworkError);
    drive.state.offline = false;
    for (const s of drive.sessions.values()) s.gone = true;
    const file = await new RestDriveApi(tokens(), drive.fetchImpl, noWait, sessions).upload(
      'f',
      'd.dawabak',
      data,
    );
    expect(same(drive.files.get(file.id), data)).toBe(true);
    expect(drive.starts()).toHaveLength(2);

    // A day-old session is not trusted, even if Drive still has it.
    let now = 1_000_000;
    const later = fakeResumableDrive();
    const kept: UploadSessions = new Map();
    later.state.offlineAfterParts = 1;
    await expect(
      new RestDriveApi(tokens(), later.fetchImpl, noWait, kept, () => now).upload(
        'f',
        'e.dawabak',
        data,
      ),
    ).rejects.toBeInstanceOf(DriveNetworkError);
    later.state.offline = false;
    now += RESUMABLE_SESSION_MAX_AGE_MS;
    const again = await new RestDriveApi(tokens(), later.fetchImpl, noWait, kept, () => now).upload(
      'f',
      'e.dawabak',
      data,
    );
    expect(same(later.files.get(again.id), data)).toBe(true);
    expect(later.starts()).toHaveLength(2);
  });

  it('a busy Drive on one part is waited out without sending the file again', async () => {
    const drive = fakeResumableDrive();
    const data = bytesOf(9 * MIB);
    let parts = 0;
    const fetchImpl = (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && init.body && (parts += 1) === 2) drive.state.busyNextPart = 503;
      return drive.fetchImpl(url, init);
    };
    const file = await new RestDriveApi(tokens(), fetchImpl, noWait).upload('f', 'g.dawabak', data);
    expect(same(drive.files.get(file.id), data)).toBe(true);
    expect(drive.starts()).toHaveLength(1);
    expect(drive.sent()).toBe(data.length + 4 * MIB); // the busy part, once more
  });

  it('a small file (an op segment) still goes up in one request', async () => {
    const drive = fakeResumableDrive();
    const data = bytesOf(RESUMABLE_MIN_BYTES - 1);
    await new RestDriveApi(tokens(), drive.fetchImpl, noWait).upload('f', 'h.dawaseg', data);
    expect(drive.log).toHaveLength(1);
    expect(drive.log[0]?.url).toContain('uploadType=multipart');
  });
});

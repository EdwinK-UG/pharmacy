/**
 * Test helpers for the cloud transport: made-up hash-linked ops and an in-memory stand-in for the
 * tenant Durable Object (same wire contract, no authentication, so client behaviour can be tested
 * on its own; the real server is tested in apps/cloud-reader).
 */
import { computeOpHash } from '@dawa/core';
import type { ChainedSyncOp } from '../index.js';
import {
  formatCursor,
  parseCursor,
  SYNC_DEVICE_HEADER,
  SYNC_LIMITS,
  SYNC_PATHS,
  parseEnvelope,
  toB64u,
  type PullResponse,
} from './protocol.js';

export const TEST_TENANT = 'lic_SYNCTEST0001';

/** Made-up ops for `deviceId`, linked with the same content hashes as the ledger. */
export async function chain(
  deviceId: string,
  from: number,
  count: number,
  prev = '0'.repeat(64),
  /** The ops' ledger tenant id: what the app writes ('ten-local'), not the licence id. */
  tenant = 'ten-local',
): Promise<ChainedSyncOp[]> {
  const ops: ChainedSyncOp[] = [];
  let prevHash = prev;
  for (let i = 0; i < count; i++) {
    const seq = from + i;
    const id = `op-${deviceId}-${String(seq)}`;
    const op = {
      id,
      tenantId: tenant,
      branchId: 'br-1',
      deviceId,
      seq,
      hlc: `${String(1_700_000_000_000 + seq)}-0000-${deviceId}`,
      actorUserId: 'user-1',
      type: 'product.updated',
      payload: { productId: `p-${String(seq)}`, name: 'Test Paracetamol 500mg' },
      schemaVersion: 1,
      prevHash,
    };
    const hash = await computeOpHash(op);
    ops.push({ ...op, hash });
    prevHash = hash;
  }
  return ops;
}

interface Stored {
  cursor: number;
  d: string;
  f: number;
  to: number;
  h: string;
  bytes: Uint8Array;
}

/** Device id from a proof `deviceId.ts.nonce.bind.sig` (the fake trusts it). */
const deviceOf = (proof: string | null): string => (proof ?? '').split('.').slice(0, -4).join('.');

export class FakeSyncServer {
  /** Change it to simulate a re-created relay (cursors from before become foreign). */
  epoch = 'e0e0e0e0e0e0e0e0';
  batches: Stored[] = [];
  heads = new Map<string, number>();
  hashes = new Map<string, string>();
  blobs = new Map<string, Uint8Array>();
  pairings = new Set<string>();
  requests: { method: string; path: string; device: string }[] = [];
  /** Answers the next N requests with this status (then behaves). */
  failNext: { status: number; count: number } | null = null;
  /** Throw (as a network failure) while true. */
  offline = false;
  /** Accept the next push but lose the reply (a network failure after the server stored it). */
  loseNextReply = false;
  pageBatches: number = SYNC_LIMITS.pullPageBatches;

  private c(n: number): string {
    return formatCursor(this.epoch, n);
  }

  /** Forgets everything under a new epoch (a re-created relay object). */
  wipe(epoch: string): void {
    this.epoch = epoch;
    this.batches = [];
    this.heads.clear();
    this.hashes.clear();
  }

  fetch = async (request: Request): Promise<Response> => {
    if (this.offline) throw new TypeError('fetch failed');
    const url = new URL(request.url);
    const device = deviceOf(request.headers.get(SYNC_DEVICE_HEADER));
    this.requests.push({ method: request.method, path: url.pathname + url.search, device });
    if (this.failNext && this.failNext.count > 0) {
      this.failNext.count--;
      return this.json(this.failNext.status, { error: { code: 'server', message: 'busy' } });
    }
    const op = url.pathname.slice(SYNC_PATHS.prefix.length);
    if (op === 'push') {
      const res = this.push(device, new Uint8Array(await request.arrayBuffer()));
      if (this.loseNextReply && res.ok) {
        this.loseNextReply = false;
        throw new TypeError('fetch failed');
      }
      return res;
    }
    if (op === 'pull') {
      const limit = url.searchParams.get('limit');
      const own = url.searchParams.get('own');
      const after = parseCursor(url.searchParams.get('after') ?? '0');
      if (!after) return this.json(400, { error: { code: 'invalid_request', message: '?' } });
      if ((after.epoch !== null && after.epoch !== this.epoch) || after.n > this.batches.length) {
        return this.json(409, { error: { code: 'cursor_ahead', message: 'not ours' } });
      }
      return this.json(
        200,
        this.pull(
          device,
          after.n,
          limit === null ? Infinity : Number(limit),
          own === null ? null : Number(own),
          url.searchParams.get('only') === 'own',
        ),
      );
    }
    if (op === 'heads') {
      return this.json(200, {
        head: this.c(this.batches.length),
        epoch: this.epoch,
        devices: Object.fromEntries(this.heads),
        hashes: Object.fromEntries(this.hashes),
        usedBytes: 0,
        quotaBytes: 1,
      });
    }
    if (op === 'held') {
      const seq = Number(url.searchParams.get('seq'));
      const target = url.searchParams.get('device') ?? device;
      const b = this.batches.find((x) => x.d === target && x.f <= seq && seq <= x.to);
      return this.json(200, {
        ...(url.searchParams.has('device') ? { head: this.c(this.batches.length) } : {}),
        batch: b ? { cursor: this.c(b.cursor), device: b.d, data: toB64u(b.bytes) } : null,
      });
    }
    if (op === 'ticket') return this.json(200, { ticket: toB64u(new Uint8Array(24)) });
    if (op === 'wait') return this.json(200, { head: this.c(this.batches.length) });
    if (op === 'pairing') {
      const { hash } = (await request.json()) as { hash: string };
      this.pairings.add(hash);
      return this.json(200, { ok: true });
    }
    if (op.startsWith('blob/')) {
      const key = op.slice(5);
      if (request.method === 'PUT') {
        this.blobs.set(key, new Uint8Array(await request.arrayBuffer()));
        return this.json(200, { size: 1 });
      }
      const b = this.blobs.get(key);
      return b
        ? new Response(b as Uint8Array<ArrayBuffer>, { status: 200 })
        : this.json(404, { error: { code: 'not_found', message: 'none' } });
    }
    return this.json(400, { error: { code: 'invalid_request', message: '?' } });
  };

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status });
  }

  private push(device: string, bytes: Uint8Array): Response {
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'ops' || env.header.d !== device) {
      return this.json(400, { error: { code: 'invalid_request', message: 'bad' } });
    }
    const h = env.header;
    const high = this.heads.get(device) ?? 0;
    if (h.to <= high) {
      const prior = this.batches.find((b) => b.d === device && b.f === h.f && b.to === h.to);
      if (prior && prior.h === h.h) {
        return this.json(200, { cursor: this.c(prior.cursor), duplicate: true, high });
      }
      const code = prior ? 'fork' : 'seq_overlap';
      return this.json(409, {
        error: { code, message: code, high, highHash: this.hashes.get(device) },
      });
    }
    if (h.f !== high + 1) {
      return this.json(409, {
        error: {
          code: h.f > high + 1 ? 'seq_gap' : 'seq_overlap',
          message: 'seq',
          high,
          highHash: this.hashes.get(device),
        },
      });
    }
    const prevHash = high === 0 ? '0'.repeat(64) : this.hashes.get(device);
    if (prevHash !== undefined && prevHash !== h.p) {
      return this.json(409, { error: { code: 'fork', message: 'fork', high } });
    }
    const cursor = this.batches.length + 1;
    this.batches.push({ cursor, d: device, f: h.f, to: h.to, h: h.h, bytes });
    this.heads.set(device, h.to);
    this.hashes.set(device, h.h);
    return this.json(200, { cursor: this.c(cursor), duplicate: false, high: h.to });
  }

  private pull(
    device: string,
    after: number,
    limit: number,
    own: number | null,
    onlyOwn: boolean,
  ): PullResponse {
    const wanted = (b: Stored) => (b.d === device ? own !== null && b.to > own : !onlyOwn);
    const rows: Stored[] = [];
    let ops = 0;
    for (const b of this.batches.filter((x) => x.cursor > after)) {
      if (rows.length >= this.pageBatches || ops >= limit) break;
      rows.push(b);
      if (wanted(b)) ops += b.to - b.f + 1;
    }
    const last = rows[rows.length - 1];
    const next = last ? last.cursor : after;
    return {
      batches: rows
        .filter(wanted)
        .map((b) => ({ cursor: this.c(b.cursor), device: b.d, data: toB64u(b.bytes) })),
      next: this.c(next),
      more: next < this.batches.length,
      head: this.c(this.batches.length),
    };
  }
}

/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * R2-P2 and R2-P4 through the real Worker and tenant Durable Object: tills say which envelope
 * version they read, a till compresses only once every till on the licence reads that, and pull
 * pages come as binary to a client that asks. Made-up ops only.
 */
import {
  PULL_BINARY_TYPE,
  decodePullBody,
  encodePullBody,
  fromB64u,
  newSyncKey,
  parseEnvelope,
  type HeadsResponse,
  type PullResponse,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { syncRig, type SyncRig } from './test-sync.js';

const headsOf = async (rig: SyncRig, path: string, deviceId: string) =>
  rig.send(await rig.req({ path, deviceId }));

async function versionsHeld(rig: SyncRig): Promise<number[]> {
  const res = await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', deviceId: 'dev-2' }));
  const page = (await res.json()) as PullResponse;
  return page.batches.map((b) => parseEnvelope(fromB64u(b.data))!.header.v);
}

describe('envelope versions (R2-P2)', () => {
  it('each till says what it reads with heads; an app that does not say reads version 1', async () => {
    const rig = syncRig();
    let res = await headsOf(rig, '/v1/sync/heads', 'dev-2');
    expect(((await res.json()) as HeadsResponse).readers).toEqual({ 'dev-2': 1 });
    res = await headsOf(rig, '/v1/sync/heads?rv=2', 'dev-1');
    expect(((await res.json()) as HeadsResponse).readers).toEqual({ 'dev-1': 2, 'dev-2': 1 });
    // Back on an older app: version 1 again.
    res = await headsOf(rig, '/v1/sync/heads', 'dev-1');
    expect(((await res.json()) as HeadsResponse).readers).toEqual({ 'dev-1': 1, 'dev-2': 1 });
    for (const bad of ['0', 'x', '1234', '']) {
      expect((await headsOf(rig, `/v1/sync/heads?rv=${bad}`, 'dev-1')).status).toBe(400);
    }
  });

  it('a till compresses only once every till on the licence reads version 2; both kinds read back', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const pc = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 40);
    // The phone has not said what it reads: the PC writes version 1.
    await pc.push(ops.slice(0, 20));
    expect(await versionsHeld(rig)).toEqual([1]);
    // The phone says it reads 2 (any heads request from this app does).
    const phone = await rig.client('dev-2', key);
    await phone.heads();
    // The PC looks again after its 10 minutes: now version 2.
    rig.clock.now += 10 * 60_000 + 1;
    await pc.push(ops);
    expect(await versionsHeld(rig)).toEqual([1, 2]);
    const got: string[] = [];
    for await (const page of phone.pull(null)) got.push(...page.ops.map((o) => o.id));
    expect(got).toEqual(ops.map((o) => o.id));
  });
  it('a failed reader check is asked once, not retried, and not asked again for a minute (review #160)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    let headsAsked = 0;
    // The relay cannot answer heads (a dropped line); everything else goes through.
    const fetch = async (r: Request): Promise<Response> => {
      if (new URL(r.url).pathname.endsWith('/heads')) {
        headsAsked += 1;
        return new Response('{"error":{"code":"unavailable","message":"x"}}', { status: 503 });
      }
      const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
      const headers = new Headers(r.headers);
      if (body) headers.set('content-length', String(body.length));
      const init: RequestInit = { method: r.method, headers };
      if (body) init.body = body as Uint8Array<ArrayBuffer>;
      return rig.send(new Request(r.url, init));
    };
    const pc = await rig.client('dev-1', key, undefined, { fetch, maxAttempts: 3 });
    const ops = await chain('dev-1', 1, 30);
    await pc.pushOnce(ops.slice(0, 10));
    expect(headsAsked).toBe(1);
    await pc.pushOnce(ops.slice(0, 20));
    expect(headsAsked).toBe(1);
    rig.clock.now += 60_000 + 1;
    await pc.pushOnce(ops);
    expect(headsAsked).toBe(2);
    // Not knowing what the others read, it wrote version 1.
    expect(await versionsHeld(rig)).toEqual([1, 1, 1]);
  });
});

describe('binary pull pages (R2-P4)', () => {
  it('a client that asks gets the same page as binary; others get JSON', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const pc = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 30);
    await pc.push(ops.slice(0, 10));
    await pc.push(ops.slice(0, 20));
    await pc.push(ops);
    const ask = async (binary: boolean) => {
      const req = await rig.req({ path: '/v1/sync/pull?after=0', deviceId: 'dev-2' });
      if (binary) req.headers.set('accept', PULL_BINARY_TYPE);
      return rig.send(req);
    };
    const json = await ask(false);
    expect(json.headers.get('content-type')).toContain('application/json');
    const page = (await json.json()) as PullResponse;
    const bin = await ask(true);
    expect(bin.headers.get('content-type')).toBe(PULL_BINARY_TYPE);
    const decoded = decodePullBody(new Uint8Array(await bin.arrayBuffer()))!;
    const { batches, ...rest } = page;
    expect(decoded.page).toEqual(rest);
    expect(decoded.batches.map((b) => [b.cursor, b.device])).toEqual(
      batches.map((b) => [b.cursor, b.device]),
    );
    decoded.batches.forEach((b, i) => {
      expect(Buffer.compare(b.bytes, fromB64u(batches[i]!.data))).toBe(0);
    });
  });

  it('a binary page that says a batch is another device’s is refused (review #160)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    await (await rig.client('dev-1', key)).push(await chain('dev-1', 1, 5));
    // A relay that relabels the PC's batch as the phone's, in the binary page.
    const fetch = async (r: Request): Promise<Response> => {
      const res = await rig.send(r);
      if (!new URL(r.url).pathname.endsWith('/pull')) return res;
      expect(res.headers.get('content-type')).toBe(PULL_BINARY_TYPE);
      const decoded = decodePullBody(new Uint8Array(await res.arrayBuffer()))!;
      const body = encodePullBody(
        decoded.page as Omit<PullResponse, 'batches'>,
        decoded.batches.map((b) => ({ ...b, device: 'dev-2' })),
      );
      return new Response(body as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: { 'content-type': PULL_BINARY_TYPE },
      });
    };
    const phone = await rig.client('dev-2', key, undefined, { fetch });
    const read = async () => {
      for await (const page of phone.pull(null)) void page;
    };
    await expect(read()).rejects.toThrow(/mislabelled/);
  });
});

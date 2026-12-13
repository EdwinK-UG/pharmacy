import {
  createDeviceProof,
  generateDeviceKeyPair,
  newProofNonce,
  type LicenceBody,
} from '@dawa/licensing';
import {
  SYNC_DEVICE_HEADER,
  SYNC_KID_HEADER,
  SYNC_LICENCE_HEADER,
  SYNC_PROOF_PURPOSE,
  createCloudTransport,
  memoryStateStore,
  syncRequestBinding,
  toB64u,
  type CloudInit,
  type CloudSyncTransport,
  type CloudTransportOptions,
} from '@dawa/sync';
import type { DurableObjectNamespaceLike, Env } from '../env.js';
import { handleRequest } from '../index.js';
import {
  NOW,
  device,
  harness,
  licenceBody,
  signed,
  vendor,
  type Harness,
} from '../test-helpers.js';
import { resetSyncIpLimit } from './routes.js';
import { TenantSync, type SyncDurableObjectState, type SyncSocketLike } from './tenant.js';

/** The kid header a test request carries unless it says otherwise. */
export const DEFAULT_KID = '0123456789abcdef';
/** A made-up ticket secret for tests (64 hex). */
export const TICKET_SECRET = 'ab'.repeat(32);

export const TENANT = 'lic_PILOTONE0001';
export const device2 = generateDeviceKeyPair();
/** A third till, for tests that need one (not in `syncLicence` unless added). */
export const device3 = generateDeviceKeyPair();
/** A fourth till (key handoff tests). */
export const device4 = generateDeviceKeyPair();
export const SECRETS: Record<string, string> = {
  'dev-1': device.secretKeyHex,
  'dev-2': device2.secretKeyHex,
  'dev-3': device3.secretKeyHex,
  'dev-4': device4.secretKeyHex,
};

/** Three tills: dev-1, then dev-2, then dev-3 (made-up pharmacy). */
export function syncLicence3(over: Partial<LicenceBody> = {}): string {
  const two = JSON.parse(syncLicence()) as LicenceBody;
  return syncLicence({
    seats: 3,
    devices: [
      ...two.devices,
      {
        deviceId: 'dev-3',
        pubKey: device3.publicKeyHex,
        fingerprintHash: 'c'.repeat(64),
        activatedAt: '2026-12-03T08:00:00Z',
      },
    ],
    ...over,
  });
}

/** A licence with cloud sync and two tills (made-up pharmacy). */
export function syncLicence(over: Partial<LicenceBody> = {}): string {
  const base = licenceBody();
  return signed({
    features: ['pos', 'cloud-sync'],
    devices: [
      ...base.devices,
      {
        deviceId: 'dev-2',
        pubKey: device2.publicKeyHex,
        fingerprintHash: 'b'.repeat(64),
        // Joined after dev-1 (the older device, ADR-026 removal rules).
        activatedAt: '2026-12-02T08:00:00Z',
      },
    ],
    ...over,
  });
}

export type FakeSocket = SyncSocketLike & {
  sent: Record<string, unknown>[];
  closed: string | null;
};

/** A Map-backed Durable Object state with ordered `list({ prefix, start, limit })`. */
export function fakeSyncState(): SyncDurableObjectState & {
  map: Map<string, unknown>;
  alarm: number | null;
  sockets: FakeSocket[];
} {
  const map = new Map<string, unknown>();
  const sockets: FakeSocket[] = [];
  const txnView = (): SyncDurableObjectState['storage'] => state.storage;
  const state: {
    map: Map<string, unknown>;
    alarm: number | null;
    sockets: FakeSocket[];
    storage: SyncDurableObjectState['storage'];
    acceptWebSocket: (ws: SyncSocketLike) => void;
    getWebSockets: () => SyncSocketLike[];
  } = {
    map,
    alarm: null as number | null,
    sockets,
    storage: {
      get: <T>(k: string) => Promise.resolve(map.get(k) as T | undefined),
      put: <T>(k: string, v: T) => {
        map.set(k, v);
        return Promise.resolve();
      },
      delete: (k: string | string[]) => {
        for (const key of Array.isArray(k) ? k : [k]) map.delete(key);
        return Promise.resolve();
      },
      list: <T>(o: {
        prefix: string;
        start?: string;
        end?: string;
        reverse?: boolean;
        limit?: number;
      }) => {
        const rows = [...map.entries()]
          .filter(
            ([k]) =>
              k.startsWith(o.prefix) &&
              (o.start === undefined || k >= o.start) &&
              (o.end === undefined || k < o.end),
          )
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        if (o.reverse) rows.reverse();
        return Promise.resolve(new Map(rows.slice(0, o.limit ?? Infinity) as [string, T][]));
      },
      setAlarm: (t: number) => {
        state.alarm = t;
        return Promise.resolve();
      },
      getAlarm: () => Promise.resolve(state.alarm),
      /** All or nothing: a throw undoes every write the transaction made. */
      transaction: async <T>(
        fn: (txn: SyncDurableObjectState['storage']) => Promise<T>,
      ): Promise<T> => {
        const undo = new Map<string, { had: boolean; v: unknown }>();
        const remember = (k: string) => {
          if (!undo.has(k)) undo.set(k, { had: map.has(k), v: map.get(k) });
        };
        const base = txnView();
        const txn: SyncDurableObjectState['storage'] = {
          ...base,
          put: (k, v) => {
            remember(k);
            return base.put(k, v);
          },
          delete: (k) => {
            for (const key of Array.isArray(k) ? k : [k]) remember(key);
            return base.delete(k);
          },
        };
        try {
          return await fn(txn);
        } catch (e) {
          for (const [k, { had, v }] of undo) {
            if (had) map.set(k, v);
            else map.delete(k);
          }
          throw e;
        }
      },
    },
    acceptWebSocket: (ws: SyncSocketLike) => void sockets.push(ws as FakeSocket),
    getWebSockets: () => sockets.filter((s) => s.closed === null),
  };
  return state;
}

export function fakeSocket(): FakeSocket {
  let att: unknown = null;
  const s: FakeSocket = {
    sent: [],
    closed: null,
    send: (d: string) => void s.sent.push(JSON.parse(d) as Record<string, unknown>),
    close: (_c?: number, reason?: string) => void (s.closed = reason ?? 'closed'),
    serializeAttachment: (v: unknown) => void (att = v),
    deserializeAttachment: () => att,
  };
  return s;
}

/** `new WebSocketPair()` for tests: [client, server]. */
export function installWebSocketPair(): void {
  (globalThis as Record<string, unknown>).WebSocketPair = function WebSocketPair() {
    return { 0: fakeSocket(), 1: fakeSocket() };
  };
}

export interface SyncNamespace extends DurableObjectNamespaceLike {
  objects: Map<string, TenantSync>;
  states: Map<string, ReturnType<typeof fakeSyncState>>;
  /** Resolves pending long-polls instead of waiting 25 seconds. */
  timers: (() => void)[];
}

export function fakeSyncNamespace(clock: { now: number }, env: () => Env): SyncNamespace {
  const objects = new Map<string, TenantSync>();
  const states = new Map<string, ReturnType<typeof fakeSyncState>>();
  const timers: (() => void)[] = [];
  return {
    objects,
    states,
    timers,
    idFromName: (name) => name,
    get(id) {
      const name = id as string;
      let o = objects.get(name);
      if (!o) {
        const st = fakeSyncState();
        states.set(name, st);
        o = new TenantSync(
          st,
          env(),
          () => clock.now,
          () => new Response(null, { status: 200, headers: { 'x-switched': 'websocket' } }),
        );
        objects.set(name, o);
      }
      const obj = o;
      return { fetch: (r: Request) => obj.fetch(r) };
    },
  };
}

export interface SyncRig {
  h: Harness;
  clock: { now: number };
  ns: SyncNamespace;
  env: Env;
  /** Sends a request through the Worker entry, adding content-length like a real client. */
  send(request: Request): Promise<Response>;
  /** A signed sync request. */
  req(opts: SignedOpts): Promise<Request>;
  /** A cloud transport for `deviceId`, talking to this Worker in-process. */
  client(
    deviceId: 'dev-1' | 'dev-2' | 'dev-3' | 'dev-4',
    syncKey: Uint8Array,
    licence?: string,
    over?: Partial<CloudTransportOptions>,
    /** Extra `init` input (saved removal notices, a callback). */
    init?: Partial<CloudInit>,
  ): Promise<CloudSyncTransport>;
}

export interface SignedOpts {
  method?: string;
  path: string;
  body?: Uint8Array;
  licence?: string | null;
  deviceId?: string;
  secret?: string;
  at?: number;
  nonce?: string;
  /** Sign for a different body or path than the one sent. */
  bindTo?: { path?: string; body?: Uint8Array };
  /** Leave the proof out. */
  noProof?: boolean;
  /** Leave content-length out (a chunked body). */
  chunked?: boolean;
  /** The sync key id header (routes test-licence tenants). */
  kid?: string;
}

export function syncRig(over: Partial<Env> = {}): SyncRig {
  const clock = { now: NOW };
  const h = harness();
  h.deps.now = () => clock.now;
  let env: Env = {};
  const ns = fakeSyncNamespace(clock, () => env);
  resetSyncIpLimit();
  env = {
    LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
    SYNC: ns,
    SYNC_ENABLED: 'true',
    SYNC_TICKET_SECRET: TICKET_SECRET,
    ...over,
  };
  const send = (request: Request) => handleRequest(request, env, h.deps);
  const req = async (o: SignedOpts): Promise<Request> => {
    const method = o.method ?? 'GET';
    const body = o.body;
    const deviceId = o.deviceId ?? 'dev-1';
    const headers: Record<string, string> = {};
    const licence = o.licence === undefined ? syncLicence() : o.licence;
    if (licence !== null) headers[SYNC_LICENCE_HEADER] = toB64u(new TextEncoder().encode(licence));
    if (!o.noProof) {
      const bind = await syncRequestBinding(
        method,
        o.bindTo?.path ?? o.path,
        o.bindTo?.body ?? body ?? new Uint8Array(0),
      );
      headers[SYNC_DEVICE_HEADER] = createDeviceProof({
        deviceId,
        secretKeyHex: o.secret ?? SECRETS[deviceId] ?? device.secretKeyHex,
        licenceId: (JSON.parse(licence ?? '{}') as { licenceId?: string }).licenceId ?? TENANT,
        purpose: SYNC_PROOF_PURPOSE,
        nowMs: o.at ?? clock.now,
        bind,
        nonce: o.nonce ?? newProofNonce(),
      });
    }
    if (body && !o.chunked) headers['content-length'] = String(body.length);
    headers[SYNC_KID_HEADER] = o.kid ?? DEFAULT_KID;
    const init: RequestInit & { duplex?: 'half' } = { method, headers };
    if (body) {
      init.body = o.chunked
        ? new ReadableStream({
            start(c) {
              c.enqueue(body);
              c.close();
            },
          })
        : (body as Uint8Array<ArrayBuffer>);
      if (o.chunked) init.duplex = 'half';
    }
    return new Request(`https://reader.test${o.path}`, init);
  };
  return {
    h,
    clock,
    ns,
    get env() {
      return env;
    },
    send,
    req,
    async client(deviceId, syncKey, licence = syncLicence(), over = {}, extra = {}) {
      const t = createCloudTransport({
        baseUrl: 'https://reader.test',
        state: memoryStateStore(),
        fetch: async (r) => {
          // Add the length a real client sends on the wire.
          const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
          const headers = new Headers(r.headers);
          if (body) headers.set('content-length', String(body.length));
          const init: RequestInit = { method: r.method, headers };
          if (body) init.body = body as Uint8Array<ArrayBuffer>;
          return send(new Request(r.url, init));
        },
        now: () => clock.now,
        // A real (short) pause: the polling loop must not starve the test.
        sleep: () => new Promise((r) => setTimeout(r, 1)),
        autoRetry: false,
        maxAttempts: 1,
        ...over,
      });
      const parsed = JSON.parse(licence) as LicenceBody;
      await t.init({
        syncKey,
        licenceJson: licence,
        licence: parsed,
        deviceId,
        ...extra,
        signer: (purpose, bind) =>
          Promise.resolve(
            createDeviceProof({
              deviceId,
              secretKeyHex: SECRETS[deviceId] ?? '',
              licenceId: parsed.licenceId,
              purpose,
              nowMs: clock.now,
              bind,
            }),
          ),
      });
      return t;
    },
  };
}

/** Runs the relay objects' alarms that are due by the rig's clock, as the platform would. */
export async function runDueAlarms(rig: SyncRig): Promise<void> {
  for (let i = 0; i < 50; i++) {
    let ran = false;
    for (const [name, state] of rig.ns.states) {
      const obj = rig.ns.objects.get(name);
      if (obj && state.alarm !== null && state.alarm <= rig.clock.now) {
        state.alarm = null;
        await obj.alarm();
        ran = true;
      }
    }
    if (!ran) return;
  }
}

/**
 * A till asks to wipe the cloud copy; the rig's clock moves on to when it is due (a day later)
 * and the relay's alarm runs it. Answers the new epoch.
 */
export async function wipeAfterWait(
  rig: SyncRig,
  t: CloudSyncTransport,
  options: { forgetKey?: boolean } = {},
): Promise<{ epoch: string }> {
  const r = await t.wipe(options);
  if (!('pending' in r)) throw new Error('The wipe did not wait');
  rig.clock.now = Math.max(rig.clock.now, r.pending.due);
  await runDueAlarms(rig);
  return { epoch: (await t.heads()).epoch };
}

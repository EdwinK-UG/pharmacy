import {
  LINK_JOIN_HEADER,
  LINK_PROOF_PURPOSE,
  deriveJoinSecret,
  joinHashFor,
  linkCreateBinding,
  newLinkToken,
  newSessionId,
  sealHello,
  sealItem,
  newLinkKey,
  newItemId,
  sha256Hex,
  toB64u,
  type LinkItemHeader,
} from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import type { DurableObjectNamespaceLike, Env } from '../env.js';
import { handleRequest } from '../index.js';
import { NOW, device, harness, signed, vendor, type Harness } from '../test-helpers.js';
import { LinkSession, type DurableObjectStateLike } from './session.js';

/** A Map-backed Durable Object state: enough for the relay (no sockets in these tests). */
export function fakeState(): DurableObjectStateLike & { alarm: number | null } {
  const m = new Map<string, unknown>();
  const state = {
    alarm: null as number | null,
    storage: {
      get: <T>(k: string) => Promise.resolve(m.get(k) as T | undefined),
      put: <T>(k: string, v: T) => {
        m.set(k, v);
        return Promise.resolve();
      },
      delete: (k: string | string[]) => {
        for (const key of Array.isArray(k) ? k : [k]) m.delete(key);
        return Promise.resolve();
      },
      list: <T>(o: { prefix: string }) =>
        Promise.resolve(
          new Map(
            [...m.entries()]
              .filter(([k]) => k.startsWith(o.prefix))
              .sort(([a], [b]) => (a < b ? -1 : 1)) as [string, T][],
          ),
        ),
      deleteAll: () => {
        m.clear();
        return Promise.resolve();
      },
      setAlarm: (t: number) => {
        state.alarm = t;
        return Promise.resolve();
      },
      getAlarm: () => Promise.resolve(state.alarm),
    },
    acceptWebSocket: () => undefined,
    getWebSockets: () => [],
  };
  return state;
}

/** A stand-in for the Durable Object namespace: one LinkSession (with its own storage) per name. */
export function fakeLinks(clock: { now: number }): DurableObjectNamespaceLike & {
  sessions: Map<string, LinkSession>;
  states: Map<string, ReturnType<typeof fakeState>>;
} {
  const sessions = new Map<string, LinkSession>();
  const states = new Map<string, ReturnType<typeof fakeState>>();
  return {
    sessions,
    states,
    idFromName: (name) => name,
    get(id) {
      const name = id as string;
      let s = sessions.get(name);
      if (!s) {
        const st = fakeState();
        states.set(name, st);
        s = new LinkSession(st, {}, () => clock.now);
        sessions.set(name, s);
      }
      const session = s;
      return { fetch: (r: Request) => session.fetch(r) };
    },
  };
}

export const REVIEW_ENV = (links: DurableObjectNamespaceLike): Env => ({
  LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
  LINKS: links,
});

export interface Rig {
  h: Harness;
  clock: { now: number };
  links: ReturnType<typeof fakeLinks>;
  env: Env;
  call(path: string, init?: RequestInit): Promise<Response>;
}

export function rig(over: Partial<Env> = {}): Rig {
  const clock = { now: NOW };
  const h = harness();
  h.deps.now = () => clock.now;
  const links = fakeLinks(clock);
  const env = { ...REVIEW_ENV(links), ...over };
  return {
    h,
    clock,
    links,
    env,
    call: (path, init) => {
      // A real request carries its length on the wire; a constructed one does not.
      const headers = new Headers(init?.headers);
      const body = init?.body;
      if (body !== undefined && body !== null && !headers.has('content-length')) {
        const n =
          typeof body === 'string'
            ? new TextEncoder().encode(body).length
            : (body as Uint8Array).length;
        headers.set('content-length', String(n));
      }
      return handleRequest(
        new Request(`https://reader.test${path}`, { ...init, headers }),
        env,
        h.deps,
      );
    },
  };
}

export interface Pc {
  sessionId: string;
  token: string;
  key: Uint8Array;
}

/** What the PC sends to open a session; `proof` / `licence` can be replaced to test refusals. */
export async function createRequest(
  opts: {
    sessionId?: string;
    token?: string;
    licence?: string | null;
    proof?: string | null;
    hello?: string | null;
    at?: number;
    deviceId?: string;
    nonce?: string;
  } = {},
): Promise<{ req: RequestInit; pc: Pc }> {
  const pc: Pc = {
    sessionId: opts.sessionId ?? newSessionId(),
    token: opts.token ?? newLinkToken(),
    key: newLinkKey(),
  };
  const hello =
    opts.hello ?? toB64u(await sealHello(pc.key, pc.sessionId, { pharmacy: 'Pilot One' }));
  const bodyObj: Record<string, unknown> = {
    sessionId: pc.sessionId,
    pcTokenHash: await sha256Hex(pc.token),
    joinHash: await joinHashFor(pc.key, pc.sessionId),
    hello,
  };
  if (opts.licence !== null) bodyObj['licence'] = opts.licence ?? signed();
  const body = JSON.stringify(bodyObj);
  const proof =
    opts.proof === undefined
      ? createDeviceProof({
          deviceId: opts.deviceId ?? 'dev-1',
          secretKeyHex: device.secretKeyHex,
          licenceId: 'lic_PILOTONE0001',
          purpose: LINK_PROOF_PURPOSE,
          nowMs: opts.at ?? NOW,
          bind: await linkCreateBinding(body),
          ...(opts.nonce ? { nonce: opts.nonce } : {}),
        })
      : opts.proof;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (proof) headers['x-dawa-device'] = proof;
  return { req: { method: 'POST', body, headers }, pc };
}

export async function openSession(r: Rig): Promise<Pc> {
  const { req, pc } = await createRequest();
  const res = await r.call('/v1/link/create', req);
  if (res.status !== 200) throw new Error(`create failed: ${String(res.status)}`);
  return pc;
}

export interface Phone {
  token: string;
}

export async function joinPhone(
  r: Rig,
  pc: Pc,
  token = newLinkToken(),
  /** undefined = the right secret (the phone scanned the QR code); a string = as given; null = none. */
  secret?: string | null,
): Promise<Phone & { res: Response }> {
  const given = secret === undefined ? await deriveJoinSecret(pc.key, pc.sessionId) : secret;
  const res = await r.call(`/v1/link/${pc.sessionId}/join`, {
    method: 'POST',
    headers: { 'x-dawa-link-token': token, ...(given ? { [LINK_JOIN_HEADER]: given } : {}) },
  });
  return { token, res };
}

export async function sendItem(
  r: Rig,
  pc: Pc,
  phone: Phone,
  header?: Partial<LinkItemHeader>,
  photo?: Uint8Array,
  raw?: Uint8Array,
  id = newItemId(),
): Promise<{ id: string; res: Response }> {
  const body =
    raw ??
    (await sealItem(
      pc.key,
      pc.sessionId,
      {
        id,
        kind: photo ? 'invoice' : 'barcode',
        at: 1,
        ...(photo ? {} : { text: '6001234567890' }),
        ...header,
      },
      photo,
    ));
  const res = await r.call(`/v1/link/${pc.sessionId}/items`, {
    method: 'POST',
    headers: { 'x-dawa-link-token': phone.token, 'x-dawa-item': id },
    body: body as unknown as BodyInit,
  });
  return { id, res };
}

export const pcGet = (r: Rig, pc: Pc, path: string, after = 0) =>
  r.call(`/v1/link/${pc.sessionId}/${path}${path === 'items' ? `?after=${String(after)}` : ''}`, {
    headers: { 'x-dawa-link-token': pc.token },
  });

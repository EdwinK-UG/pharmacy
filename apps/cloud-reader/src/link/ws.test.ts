/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  deriveJoinSecret,
  joinHashFor,
  fromB64u,
  newLinkToken,
  openItem,
  sealItem,
  newLinkKey,
  newSessionId,
  newItemId,
  sha256Hex,
} from '@dawa/cloud-reading';
import { describe, expect, it } from 'vitest';
import { LinkSession, type SocketLike } from './session.js';
import { fakeState } from './test-link.js';

function socket(): SocketLike & {
  sent: Record<string, unknown>[];
  closed: string | null;
  att: unknown;
} {
  const s = {
    sent: [] as Record<string, unknown>[],
    closed: null as string | null,
    att: null as unknown,
    send: (d: string) => void s.sent.push(JSON.parse(d) as Record<string, unknown>),
    close: (_c?: number, reason?: string) => void (s.closed = reason ?? 'closed'),
    serializeAttachment: (v: unknown) => void (s.att = v),
    deserializeAttachment: () => s.att,
  };
  return s;
}

const KEY = newLinkKey();
const SID = newSessionId();

async function start() {
  const state = fakeState();
  const sockets: ReturnType<typeof socket>[] = [];
  state.getWebSockets = () => sockets;
  const session = new LinkSession(state, {}, () => 1_000_000);
  const pcToken = newLinkToken();
  const create = await session.fetch(
    new Request('https://x/create', {
      method: 'POST',
      body: JSON.stringify({
        pcTokenHash: await sha256Hex(pcToken),
        joinHash: await joinHashFor(KEY, SID),
        hello: null,
      }),
    }),
  );
  expect(create.status).toBe(200);
  const phoneToken = newLinkToken();
  await session.fetch(
    new Request('https://x/join', {
      method: 'POST',
      headers: {
        'x-dawa-link-token': phoneToken,
        'x-dawa-link-join': await deriveJoinSecret(KEY, SID),
      },
    }),
  );
  return { session, sockets, pcToken, phoneToken };
}

describe('the PC socket', () => {
  it('needs the PC token first, then gets waiting and new items, and acknowledges them', async () => {
    const { session, sockets, pcToken, phoneToken } = await start();
    const key = KEY;
    const sid = SID;
    const send = async (text: string) => {
      const id = newItemId();
      const body = await sealItem(key, sid, { id, kind: 'barcode', at: 1, text });
      await session.fetch(
        new Request('https://x/items', {
          method: 'POST',
          headers: { 'x-dawa-link-token': phoneToken, 'x-dawa-item': id },
          body: body as unknown as BodyInit,
        }),
      );
      return id;
    };
    const first = await send('111');

    const ws = socket();
    ws.att = { authed: false };
    sockets.push(ws);
    // Before authenticating nothing is delivered and other messages close it.
    await session.webSocketMessage(ws, JSON.stringify({ op: 'ack', ids: [first] }));
    expect(ws.closed).toBe('not authenticated');

    const ws2 = socket();
    ws2.att = { authed: false };
    sockets.push(ws2);
    await session.webSocketMessage(ws2, JSON.stringify({ op: 'auth', token: pcToken, after: 0 }));
    expect(ws2.sent.map((m) => m['op'])).toEqual(['ready', 'item']);
    expect(ws2.sent[1]!['id']).toBe(first);
    expect((await openItem(key, sid, fromB64u(ws2.sent[1]!['data'] as string))).header.text).toBe(
      '111',
    );

    // A new item is pushed at once to the authenticated socket only.
    const second = await send('222');
    expect(ws2.sent.at(-1)).toMatchObject({ op: 'item', id: second });
    expect(ws.sent).toEqual([]);

    await session.webSocketMessage(ws2, JSON.stringify({ op: 'ack', ids: [first, second] }));
    expect(ws2.sent.at(-1)).toEqual({ op: 'acked', removed: 2 });
  });

  it('refuses a wrong token and a garbled message', async () => {
    const { session, sockets, phoneToken } = await start();
    for (const token of [newLinkToken(), phoneToken]) {
      const ws = socket();
      ws.att = { authed: false };
      sockets.push(ws);
      await session.webSocketMessage(ws, JSON.stringify({ op: 'auth', token }));
      expect(ws.sent[0]).toMatchObject({ op: 'error', code: 'unauthorized' });
      expect(ws.closed).toBe('unauthorized');
    }
    const bad = socket();
    await session.webSocketMessage(bad, 'not json');
    expect(bad.closed).toBe('bad message');
  });

  it('tells the PC the link is gone when it is disconnected', async () => {
    const { session, sockets, pcToken } = await start();
    const ws = socket();
    ws.att = { authed: false };
    sockets.push(ws);
    await session.webSocketMessage(ws, JSON.stringify({ op: 'auth', token: pcToken }));
    await session.fetch(
      new Request('https://x/disconnect', {
        method: 'POST',
        headers: { 'x-dawa-link-token': pcToken },
      }),
    );
    expect(ws.sent.at(-1)).toEqual({ op: 'gone' });
    expect(ws.closed).toBe('disconnected');
  });
});

describe('sockets that have not authenticated', () => {
  it('cannot push the PC socket out; they are closed first, and if all are the PC the new one is refused', async () => {
    const { session, sockets, pcToken } = await start();
    const pcSocket = socket();
    pcSocket.att = { authed: false, openedAt: 0 };
    sockets.push(pcSocket);
    await session.webSocketMessage(pcSocket, JSON.stringify({ op: 'auth', token: pcToken }));
    const strangers = [1, 2, 3].map(() => {
      const w = socket();
      w.att = { authed: false, openedAt: 1_000_000 };
      sockets.push(w);
      return w;
    });
    // Four sockets are open: a fifth needs room. A stranger is closed, the PC's socket stays.
    expect(session.admitSocket(1_000_001)).toBe(true);
    expect(strangers.filter((w) => w.closed !== null)).toHaveLength(1);
    expect(pcSocket.closed).toBeNull();
    // A socket that never authenticated is closed once its window has passed.
    session.admitSocket(1_000_000 + 11_000);
    expect(strangers.every((w) => w.closed !== null)).toBe(true);
    expect(pcSocket.closed).toBeNull();
  });

  it('refuses a new socket when four authenticated ones fill the room', async () => {
    const { session, sockets } = await start();
    for (let i = 0; i < 4; i++) {
      const w = socket();
      w.att = { authed: true, openedAt: 0 };
      sockets.push(w);
    }
    expect(session.admitSocket(1_000_000)).toBe(false);
    expect(sockets.every((w) => w.closed === null)).toBe(true);
  });
});

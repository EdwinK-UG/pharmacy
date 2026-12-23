import { describe, it, expect, vi } from 'vitest';
import { channelFetch, Inbox, servePeers, type MessageChannelLike } from '@dawa/sync';
import { COUNT_URL, exchange, readTicket, MAX_FILE } from '@dawa/sync/count-link';
import { CountDrop, TICKET_MS } from './count-drop.js';

const endpoint = {
  addrs: ['192.168.10.2:47820'],
  ufrag: 'abcd',
  pwd: 'C'.repeat(24),
  fingerprint: 'F'.repeat(43),
};
const active = () => true;
const signal = new AbortController().signal;

// Real framing and request dispatch, replacing only the physical WebRTC connection.
function setup() {
  const drop = new CountDrop();
  const relay = vi.fn(() => Promise.resolve(new Response('till')));
  let id = 0;
  const clients = new Map<number, Inbox>();
  const hub = servePeers(
    relay,
    () => crypto.randomUUID().replaceAll('-', ''),
    {
      close(peer) {
        clients.delete(peer);
      },
      send(peer, data) {
        clients.get(peer)?.deliver(data);
      },
    },
    undefined,
    { fileDrop: drop, channelState: () => 'unproven' },
  );
  const connect = (): Promise<MessageChannelLike> => {
    const peer = ++id;
    const inbox = new Inbox();
    clients.set(peer, inbox);
    hub.onEvent({ peer, kind: 'connected' });
    return Promise.resolve({
      get open() {
        return clients.has(peer);
      },
      onclose: null,
      get onmessage() {
        return inbox.onmessage;
      },
      set onmessage(f) {
        inbox.onmessage = f;
      },
      send(data) {
        hub.onEvent({ peer, kind: 'message', data });
      },
      close() {
        hub.onEvent({ peer, kind: 'closed' });
        clients.delete(peer);
      },
    });
  };
  return { drop, relay, hub, connect };
}
describe('one-use phone count files on the local network', () => {
  it('passes a multi-frame pack only once and keeps signing and licence fields off the phone', async () => {
    const { drop, connect, relay } = setup();
    const data = 'Test product '.repeat(6000);
    const full = { ...endpoint, licenceId: 'secret1', s: 'secret2', kid: 'secret3' };
    const { qr } = drop.invite(full, { pack: new File([data], 'pack') }, active, vi.fn());
    expect(qr).not.toContain('secret');
    const ticket = readTicket(qr, 'pack');
    if (!ticket) throw new Error('Bad code');
    expect(readTicket(qr, 'count')).toBeNull();
    expect(readTicket(qr.replace('192.168.10.2', '203.0.113.1'), 'pack')).toBeNull();
    expect(await exchange(ticket, null, signal, connect)).toBe(data);
    await expect(exchange(ticket, null, signal, connect)).rejects.toThrow();
    expect(relay).not.toHaveBeenCalled();
  });
  it('requires review validation and refuses a simultaneous replay', async () => {
    const { drop, connect, relay } = setup();
    const data = 'P47 20 '.repeat(8000);
    const review = vi.fn(async (f: File) => (await f.text()) === data);
    const t = readTicket(drop.invite(endpoint, { review }, active, vi.fn()).qr, 'count');
    if (!t) throw new Error('Bad code');
    const replies = await Promise.allSettled([
      exchange(t, data, signal, connect),
      exchange(t, data, signal, connect),
    ]);
    expect(replies.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(review).toHaveBeenCalledOnce();
    expect(relay).not.toHaveBeenCalled();
    const other = readTicket(drop.invite(endpoint, { review }, active, vi.fn()).qr, 'count');
    if (!other) throw new Error('Bad code');
    await expect(exchange(other, 'invalid file', signal, connect)).rejects.toThrow();
    await expect(exchange(other, 'x'.repeat(MAX_FILE + 1), signal, connect)).rejects.toThrow();
  });
  it('rejects closed, locked, revoked or expired invitations', async () => {
    const { drop, connect } = setup();
    const review = vi.fn(async () => true);
    for (const kind of ['closed', 'locked', 'revoked', 'expired']) {
      const offer = drop.invite(endpoint, { review }, () => kind !== 'locked', vi.fn());
      const t = readTicket(offer.qr, 'count');
      if (!t) throw new Error('Bad code');
      if (kind === 'closed') offer.cancel();
      if (kind === 'revoked') drop.cancel();
      if (kind === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + TICKET_MS + 1);
      try {
        await expect(exchange(t, 'count', signal, connect)).rejects.toThrow();
      } finally {
        vi.restoreAllMocks();
      }
    }
    expect(review).not.toHaveBeenCalled();
  });
  it('keeps the first channel role fixed, including after a refused file request', async () => {
    const { connect, relay, hub } = setup();
    const onHead = vi.fn();
    const call = channelFetch(await connect(), { onHead });
    const file = new Request(COUNT_URL, { method: 'POST' });
    const regular = new Request('https://lan-hub.dawatill.invalid/v1/sync/heads');
    expect((await call(file)).status).toBe(403);
    hub.notifyHead('13');
    expect(onHead).not.toHaveBeenCalled();
    expect((await call(regular)).status).toBe(403);
    expect(relay).not.toHaveBeenCalled();
    const till = channelFetch(await connect());
    expect(await (await till(regular)).text()).toBe('till');
    expect((await till(file)).status).toBe(403);
    expect(relay).toHaveBeenCalledOnce();
  });
});

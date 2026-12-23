/** One physically presented ticket. The only possible operation is one count file exchange. */
import { channelFetch, type MessageChannelLike } from './channel.js';
import { connectLocal, validEndpoint, type LocalEndpoint } from './peer-wire.js';

export const COUNT_URL = 'https://lan-hub.dawatill.invalid/v1/sync/count-file';
export const MAX_FILE = 3 * 1024 * 1024;
export type Direction = 'pack' | 'count';
export type Ticket = LocalEndpoint & { key: string; direction: Direction };
const prefix = 'DAWA-COUNT1:';
export function encodeTicket(ticket: Ticket) {
  const { key, direction, addrs, ufrag, pwd, fingerprint } = ticket;
  return prefix + JSON.stringify({ key, direction, addrs, ufrag, pwd, fingerprint });
}
export function readTicket(raw: string, direction: Direction): Ticket | null {
  if (!raw.startsWith(prefix) || raw.length > 900) return null;
  try {
    const t = JSON.parse(raw.slice(prefix.length)) as Ticket;
    if (
      !t ||
      t.direction !== direction ||
      typeof t.key !== 'string' ||
      !/^[a-f0-9]{48}$/.test(t.key) ||
      !Array.isArray(t.addrs) ||
      !t.addrs.every((a) => typeof a === 'string') ||
      typeof t.ufrag !== 'string' ||
      typeof t.pwd !== 'string' ||
      typeof t.fingerprint !== 'string' ||
      !validEndpoint(t)
    )
      return null;
    return t;
  } catch {
    return null;
  }
}
export async function exchange(
  ticket: Ticket,
  file: string | null,
  signal: AbortSignal,
  connect: (r: LocalEndpoint) => Promise<MessageChannelLike> = connectLocal,
) {
  const body = new TextEncoder().encode(file ?? '');
  if ((ticket.direction === 'count') !== body.length > 0 || body.length > MAX_FILE)
    throw new Error('Use the file option for this transfer.');
  signal.throwIfAborted();
  const ch = await connect(ticket);
  const stop = () => ch.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const call = channelFetch(ch);
    const challenge = await call.challenge;
    signal.throwIfAborted();
    const response = await call(
      new Request(COUNT_URL, {
        method: 'POST',
        headers: {
          'x-count-key': ticket.key,
          'x-count-kind': ticket.direction,
          'x-count-session': challenge,
        },
        body,
      }),
    );
    if (!response.ok) throw new Error('Ask for a new code or use the file option.');
    const data = await response.arrayBuffer();
    if (data.byteLength > MAX_FILE || (ticket.direction === 'pack') !== data.byteLength > 0)
      throw new Error('Incomplete transfer. Check the computer.');
    return new TextDecoder().decode(data);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

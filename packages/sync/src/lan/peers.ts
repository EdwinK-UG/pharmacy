/**
 * The hub PC's side of the local network (ADR-027 §1): the desktop shell reports tills connecting,
 * their messages and their leaving; each till gets a channel served by `LanHub`. The same code runs
 * with the Tauri shell (the app) and with the Rust hub on standard input and output (the E2E).
 */
import { serveChannel, type MessageChannelLike } from './channel.js';

export interface PeerEvent {
  kind: 'connected' | 'message' | 'closed';
  peer: number;
  data?: Uint8Array;
}

export interface PeerLink {
  send(peer: number, data: Uint8Array): void;
  close(peer: number): void;
}

export interface PeerServer {
  /** One event from the shell. */
  onEvent(e: PeerEvent): void;
  /** Tells every connected till about a new head (it then syncs at once). */
  notifyHead(cursor: string): void;
  /** Tills connected now. */
  count(): number;
  /** Closes every till's channel (the hub is switched off). */
  closeAll(): void;
}

export function servePeers(
  handle: (request: Request, ctx: { challenge: string }) => Promise<Response>,
  /** A fresh challenge for each till's channel (`LanHub.newChallenge`). */
  newChallenge: () => string,
  link: PeerLink,
  onCount?: (n: number) => void,
): PeerServer {
  const peers = new Map<
    number,
    { ch: MessageChannelLike; notifyHead(c: string): void; open: boolean }
  >();
  const changed = () => onCount?.(peers.size);
  const drop = (peer: number) => {
    const p = peers.get(peer);
    if (!p) return;
    peers.delete(peer);
    p.open = false;
    p.ch.onclose?.();
    changed();
  };
  return {
    onEvent(e) {
      if (e.kind === 'connected') {
        if (peers.has(e.peer)) return;
        const entry = { open: true } as {
          ch: MessageChannelLike;
          notifyHead(c: string): void;
          open: boolean;
        };
        const ch: MessageChannelLike = {
          onmessage: null,
          onclose: null,
          get open() {
            return entry.open;
          },
          send: (data) => link.send(e.peer, data),
          close: () => {
            link.close(e.peer);
            drop(e.peer);
          },
        };
        entry.ch = ch;
        entry.notifyHead = serveChannel(ch, handle, newChallenge()).notifyHead;
        peers.set(e.peer, entry);
        changed();
      } else if (e.kind === 'message') {
        const p = peers.get(e.peer);
        if (p && e.data) p.ch.onmessage?.(e.data);
      } else {
        drop(e.peer);
      }
    },
    notifyHead(cursor) {
      for (const p of peers.values()) p.notifyHead(cursor);
    },
    count: () => peers.size,
    closeAll() {
      for (const peer of [...peers.keys()]) {
        link.close(peer);
        drop(peer);
      }
    },
  };
}

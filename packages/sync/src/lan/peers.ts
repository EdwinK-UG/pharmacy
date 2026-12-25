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
  /**
   * Closes the channels not worth keeping (review SHOULD): refused ones, and ones that made no
   * authenticated request within `proveWithinMs` of opening. Someone holding only the code (no
   * device key) cannot keep a slot. Call it often (the hub PC's event loop does).
   */
  sweep(): void;
}

export interface PeerOptions {
  /** Optional, single request on a fresh connection. Never promote this connection to a till. */
  fileDrop?: { url: string; handle: (request: Request, challenge: string) => Promise<Response> };

  /** The hub's view of a channel (`LanHub.channelState`), by its challenge. */
  channelState?: (challenge: string) => 'proven' | 'refused' | 'unproven';
  /** How long a channel may stay unproven (default 12 s). */
  proveWithinMs?: number;
  now?: () => number;
}

export function servePeers(
  handle: (request: Request, ctx: { challenge: string }) => Promise<Response>,
  /** A fresh challenge for each till's channel (`LanHub.newChallenge`). */
  newChallenge: () => string,
  link: PeerLink,
  onCount?: (n: number) => void,
  opts: PeerOptions = {},
): PeerServer {
  const now = opts.now ?? Date.now;
  const proveWithinMs = opts.proveWithinMs ?? 12_000;
  const peers = new Map<
    number,
    {
      ch: MessageChannelLike;
      notifyHead(c: string): void;
      open: boolean;
      challenge: string;
      openedAt: number;
    }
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
        const entry = { open: true, challenge: newChallenge(), openedAt: now() } as {
          ch: MessageChannelLike;
          notifyHead(c: string): void;
          open: boolean;
          challenge: string;
          openedAt: number;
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
        let mode: 'new' | 'file' | 'till' = 'new';
        const fileDrop = opts.fileDrop;
        const service = serveChannel(
          ch,
          (request, ctx) => {
            if (fileDrop) {
              if (mode === 'file') return Promise.resolve(new Response(null, { status: 403 }));
              if (request.url === fileDrop.url) {
                if (mode !== 'new') return Promise.resolve(new Response(null, { status: 403 }));
                mode = 'file';
                return fileDrop.handle(request, ctx.challenge);
              }
              mode = 'till';
            }
            return handle(request, ctx);
          },
          entry.challenge,
        );
        entry.notifyHead = (cursor) => {
          if (!fileDrop || (mode === 'till' && opts.channelState?.(entry.challenge) === 'proven'))
            service.notifyHead(cursor);
        };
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
    sweep() {
      const state = opts.channelState;
      if (!state) return;
      const t = now();
      for (const [peer, p] of [...peers]) {
        const s = state(p.challenge);
        if (s === 'refused' || (s === 'unproven' && t - p.openedAt > proveWithinMs)) {
          link.close(peer);
          drop(peer);
        }
      }
    },
    closeAll() {
      for (const peer of [...peers.keys()]) {
        link.close(peer);
        drop(peer);
      }
    },
  };
}

import { fromB64u, toB64u } from '@dawa/sync';

/**
 * WebSocket tickets (ADR-026). A browser cannot sign a WebSocket request, so an authenticated
 * `POST ticket` returns a short ticket that the socket presents in its URL. The ticket is an HMAC
 * (Worker secret `SYNC_TICKET_SECRET`) over who it is for, so the Worker checks it BEFORE any
 * Durable Object is woken; the object then makes it single-use. Without the secret there are no
 * tickets and tills poll instead.
 */
export interface TicketClaims {
  /** The Durable Object name it routes to. */
  r: string;
  /** Tenant (licence id). */
  t: string;
  /** Device. */
  d: string;
  /** Expiry (ms). */
  exp: number;
  /** Random, single-use. */
  n: string;
}

/** The secret must be long enough to be one (64 hex characters, i.e. 32 random bytes). */
export function ticketSecret(raw: string | undefined): string | null {
  const s = raw?.trim() ?? '';
  return /^[0-9a-f]{64,}$/i.test(s) ? s : null;
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

export async function signTicket(secret: string, claims: TicketClaims): Promise<string> {
  const body = toB64u(new TextEncoder().encode(JSON.stringify(claims)));
  return `${body}.${toB64u(await hmac(secret, `dawa-sync-ticket-v1.${body}`))}`;
}

/** The claims, if the ticket is well-formed, ours and not expired; else null. */
export async function verifyTicket(
  secret: string,
  ticket: string,
  now: number,
): Promise<TicketClaims | null> {
  if (ticket.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
  const [body, mac] = ticket.split('.') as [string, string];
  const want = toB64u(await hmac(secret, `dawa-sync-ticket-v1.${body}`));
  let diff = want.length ^ mac.length;
  for (let i = 0; i < Math.min(want.length, mac.length); i++) {
    diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  }
  if (diff !== 0) return null;
  let claims: TicketClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromB64u(body))) as TicketClaims;
  } catch {
    return null;
  }
  if (
    typeof claims.r !== 'string' ||
    typeof claims.t !== 'string' ||
    typeof claims.d !== 'string' ||
    typeof claims.n !== 'string' ||
    !/^[0-9a-f]{32}$/.test(claims.n) ||
    typeof claims.exp !== 'number' ||
    claims.exp <= now
  ) {
    return null;
  }
  return claims;
}

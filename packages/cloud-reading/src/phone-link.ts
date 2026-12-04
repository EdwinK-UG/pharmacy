/**
 * Phone link wire contract (ADR-023): the PC shows a QR code, a phone scans it and then sends
 * photos and barcodes to the PC through the cloud reader Worker. Everything the phone sends is
 * encrypted on the phone and decrypted on the PC (AES-256-GCM, WebCrypto) with a key that lives
 * only in the QR code's address fragment, so the Worker relays bytes it cannot read.
 *
 * Types, constants and the crypto envelope only: no secret lives here, because this package ships
 * inside the desktop and web apps.
 */

/** What the PC's device proof signs when it opens a session (so a proof for a read is useless here). */
export const LINK_PROOF_PURPOSE = 'phone-link';

export const LINK_PATHS = {
  create: '/v1/link/create',
  /** `/v1/link/<session>/<op>` */
  prefix: '/v1/link/',
} as const;

/** The header a phone sends on `join`: the secret derived from the key. */
export const LINK_JOIN_HEADER = 'x-dawa-link-join';

/** The operations on one session, after `/v1/link/<session>/`. */
export type LinkOp = 'join' | 'items' | 'status' | 'ack' | 'disconnect' | 'ws';

/** A session lives 12 hours, or until the PC disconnects it. */
export const LINK_SESSION_MS = 12 * 60 * 60 * 1000;
/** An item the PC has not taken is deleted after this long, whatever happens. */
export const LINK_ITEM_TTL_MS = 15 * 60 * 1000;
/** Largest encrypted item the relay takes (a photo after the phone's resize is far smaller). */
export const LINK_MAX_ITEM_BYTES = 8 * 1024 * 1024;
/** One or two phones per session. */
export const LINK_MAX_PHONES = 2;
/** Not yet taken by the PC: at most this many items and bytes wait in one session. */
export const LINK_MAX_PENDING_ITEMS = 40;
export const LINK_MAX_PENDING_BYTES = 32 * 1024 * 1024;
/** Items a session accepts per minute (a barcode burst is fine; a flood is not). */
export const LINK_ITEMS_PER_MINUTE = 120;
/** Sessions a licence may open per hour. */
export const LINK_SESSIONS_PER_HOUR = 12;

export type LinkItemKind = 'barcode' | 'invoice' | 'pack';

/** What the phone puts inside an encrypted item. Photos carry their bytes after the header. */
export interface LinkItemHeader {
  /** Random id chosen by the phone: the PC ignores an id it has already seen. */
  id: string;
  kind: LinkItemKind;
  /** Milliseconds since 1970 on the phone, for display only. */
  at: number;
  /** Barcode text (GS1 control characters kept). */
  text?: string;
  /** Photos: one invoice (the pages of one send share `set`), and the 1-based page number. */
  set?: string;
  page?: number;
  /** Photos: the MIME type of the bytes that follow (always image/jpeg from the phone page). */
  mime?: string;
}

/** What the PC puts inside its greeting to the phone. */
export interface LinkHello {
  /** The pharmacy's trading name, shown on the phone as "Connected to ...". */
  pharmacy: string;
}

// ---- Base64url (no padding) -----------------------------------------------------------------

export function toB64u(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64u(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomB64u(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toB64u(bytes);
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- Identifiers ------------------------------------------------------------------------------

/** 128 random bits, in the address and in every request path. */
export const newSessionId = (): string => randomB64u(16);
/** A secret that proves "I am the PC" (or "I am this phone") to the relay; only its hash is stored. */
export const newLinkToken = (): string => randomB64u(32);
export const newItemId = (): string => randomB64u(12);

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const ITEM_ID_RE = /^[A-Za-z0-9_-]{16}$/;
export const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;

/** What the PC's device proof is bound to when it opens a session: the exact request body. */
export function linkCreateBinding(bodyText: string): Promise<string> {
  return sha256Hex(`dawa-phone-link-create-v1\n${bodyText}`);
}

// ---- The address on the QR code -------------------------------------------------------------

export const LINK_PARAM = 'link';

/** `https://app.dawatill.app/?link=<session>#<key>`: the key never leaves the fragment. */
export function linkAddress(base: string, sessionId: string, key: Uint8Array): string {
  return `${base.replace(/\/+$/, '')}/?${LINK_PARAM}=${sessionId}#${toB64u(key)}`;
}

/** Reads `search` and `hash` of a phone page address; null when it is not a usable link. */
export function parseLinkAddress(
  search: string,
  hash: string,
): { sessionId: string; key: Uint8Array } | null {
  const sessionId = new URLSearchParams(search).get(LINK_PARAM);
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  const k = hash.replace(/^#/, '');
  if (k.length !== 43) return null;
  try {
    const key = fromB64u(k);
    return key.length === 32 ? { sessionId, key } : null;
  } catch {
    return null;
  }
}

// ---- Proof that a phone holds the key -----------------------------------------------------

/**
 * A phone proves it scanned the QR code (so it has the key) by sending a value derived from the key
 * with HKDF-SHA256. The PC gives the relay only the SHA-256 of that value when it opens the session,
 * so the relay can check a join without ever seeing the key. Someone who knows only the session id
 * (it appears in URLs and history) cannot join, take a phone slot or send.
 */
export async function deriveJoinSecret(key: Uint8Array, sessionId: string): Promise<string> {
  const base = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('dawa-link-v1'),
      info: new TextEncoder().encode(`join|${sessionId}`),
    },
    base,
    256,
  );
  return toB64u(new Uint8Array(bits));
}

/** What the PC stores on the relay for a join check: the hash of the derived secret. */
export async function joinHashFor(key: Uint8Array, sessionId: string): Promise<string> {
  return sha256Hex(await deriveJoinSecret(key, sessionId));
}

// ---- The encrypted envelope -----------------------------------------------------------------

/** Envelope = version byte (1) + 12-byte nonce + AES-GCM ciphertext with its 16-byte tag. */
export const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const ENVELOPE_MIN_BYTES = 1 + IV_BYTES + TAG_BYTES;

/** `p` = phone to PC, `c` = PC to phone. The direction is authenticated, so one cannot pose as the other. */
export type LinkDirection = 'p' | 'c';

export function newLinkKey(): Uint8Array {
  const key = new Uint8Array(32);
  crypto.getRandomValues(key);
  return key;
}

function aad(sessionId: string, dir: LinkDirection): Uint8Array {
  return new TextEncoder().encode(`dawa-link-v1|${sessionId}|${dir}`);
}

async function aesKey(
  key: Uint8Array,
  usage: 'encrypt' | 'decrypt',
): Promise<Awaited<ReturnType<typeof crypto.subtle.importKey>>> {
  if (key.length !== 32) throw new Error('The link key must be 32 bytes');
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, [usage]);
}

/** Cheap check the relay can do without the key: right version and room for nonce and tag. */
export function looksLikeEnvelope(bytes: Uint8Array): boolean {
  return bytes.length >= ENVELOPE_MIN_BYTES && bytes[0] === ENVELOPE_VERSION;
}

export async function sealEnvelope(
  key: Uint8Array,
  plain: Uint8Array,
  sessionId: string,
  dir: LinkDirection,
): Promise<Uint8Array> {
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv,
        additionalData: aad(sessionId, dir),
      },
      await aesKey(key, 'encrypt'),
      plain,
    ),
  );
  const out = new Uint8Array(1 + IV_BYTES + ct.length);
  out[0] = ENVELOPE_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + IV_BYTES);
  return out;
}

/** Throws when the envelope is damaged, was made with another key, for another session or direction. */
export async function openEnvelope(
  key: Uint8Array,
  envelope: Uint8Array,
  sessionId: string,
  dir: LinkDirection,
): Promise<Uint8Array> {
  if (!looksLikeEnvelope(envelope)) throw new Error('Not an envelope');
  const iv = envelope.slice(1, 1 + IV_BYTES);
  const ct = envelope.slice(1 + IV_BYTES);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: iv,
          additionalData: aad(sessionId, dir),
        },
        await aesKey(key, 'decrypt'),
        ct,
      ),
    );
  } catch {
    throw new Error('The item could not be decrypted');
  }
}

/** Plain bytes of an item: `u32 header length` + header JSON + payload bytes (the photo). */
export function packItem(
  header: LinkItemHeader,
  payload: Uint8Array = new Uint8Array(),
): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + payload.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(payload, 4 + head.length);
  return out;
}

const KINDS: ReadonlySet<string> = new Set<LinkItemKind>(['barcode', 'invoice', 'pack']);

/** Throws on anything that is not a well-formed item (the PC never trusts a decrypted item blindly). */
export function unpackItem(plain: Uint8Array): { header: LinkItemHeader; payload: Uint8Array } {
  if (plain.length < 4) throw new Error('Item too short');
  const n = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
  if (n === 0 || n > 4096 || 4 + n > plain.length) throw new Error('Item header is damaged');
  const raw = JSON.parse(
    new TextDecoder().decode(plain.slice(4, 4 + n)),
  ) as Partial<LinkItemHeader>;
  if (
    typeof raw.id !== 'string' ||
    !ITEM_ID_RE.test(raw.id) ||
    typeof raw.kind !== 'string' ||
    !KINDS.has(raw.kind) ||
    typeof raw.at !== 'number'
  ) {
    throw new Error('Item header is not valid');
  }
  const payload = plain.slice(4 + n);
  if (raw.kind === 'barcode') {
    if (typeof raw.text !== 'string' || raw.text.length === 0 || raw.text.length > 512) {
      throw new Error('Barcode text is not valid');
    }
  } else if (payload.length === 0) {
    throw new Error('A photo item has no photo');
  }
  const header: LinkItemHeader = { id: raw.id, kind: raw.kind as LinkItemKind, at: raw.at };
  if (typeof raw.text === 'string') header.text = raw.text;
  if (typeof raw.set === 'string') header.set = raw.set.slice(0, 64);
  if (typeof raw.page === 'number' && Number.isInteger(raw.page) && raw.page > 0)
    header.page = raw.page;
  if (typeof raw.mime === 'string') header.mime = raw.mime.slice(0, 40);
  return { header, payload };
}

export async function sealItem(
  key: Uint8Array,
  sessionId: string,
  header: LinkItemHeader,
  payload?: Uint8Array,
): Promise<Uint8Array> {
  return sealEnvelope(key, packItem(header, payload), sessionId, 'p');
}

export async function openItem(
  key: Uint8Array,
  sessionId: string,
  envelope: Uint8Array,
): Promise<{ header: LinkItemHeader; payload: Uint8Array }> {
  return unpackItem(await openEnvelope(key, envelope, sessionId, 'p'));
}

export async function sealHello(
  key: Uint8Array,
  sessionId: string,
  hello: LinkHello,
): Promise<Uint8Array> {
  return sealEnvelope(key, new TextEncoder().encode(JSON.stringify(hello)), sessionId, 'c');
}

export async function openHello(
  key: Uint8Array,
  sessionId: string,
  envelope: Uint8Array,
): Promise<LinkHello> {
  const raw = JSON.parse(
    new TextDecoder().decode(await openEnvelope(key, envelope, sessionId, 'c')),
  ) as Partial<LinkHello>;
  if (typeof raw.pharmacy !== 'string') throw new Error('The greeting is not valid');
  return { pharmacy: raw.pharmacy.slice(0, 120) };
}

// ---- Relay responses ------------------------------------------------------------------------

export type LinkErrorCode =
  | 'invalid_request'
  | 'licence_invalid'
  | 'rate_limited'
  | 'too_large'
  | 'unauthorized'
  | 'not_found'
  /** Disconnected by the PC, or older than 12 hours. */
  | 'gone'
  | 'full'
  | 'server';

export interface LinkError {
  error: { code: LinkErrorCode; message: string };
}

/** What the PC sees of one waiting item (the ciphertext is base64url). */
export interface LinkPcItem {
  seq: number;
  id: string;
  phone: number;
  at: number;
  data: string;
}

export interface LinkPhoneStatus {
  state: 'active';
  expiresAt: number;
  /** Item ids the PC has taken, for this phone only. */
  acked: string[];
  /** The PC's encrypted greeting (base64url), if it sent one. */
  hello: string | null;
}

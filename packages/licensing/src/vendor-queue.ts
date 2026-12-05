import { removeDevice } from './activation.js';
import { fromBase64Url, publicKeyFromSecret, signBytes, toBase64Url, verifyBytes } from './keys.js';
import { verifyLicence, type Licence } from './licence.js';
import { removalCode, verifyRemovalNotice, type RemovalNotice } from './removal-notice.js';
import { TEST_PUBLIC_KEY_HEX } from './test-markers.js';

/**
 * The vendor's queue of owner removals whose seat is not freed yet (ADR-026, part b).
 *
 * The owner removes a device in the app; the relay blocks it at once (a signed notice). The seat
 * frees only when the vendor signs a licence revision without the device, and the vendor key never
 * leaves the vendor's own computer. So the relay keeps a queue of the verified notices whose device
 * the newest licence still lists, and the vendor's CLI (`dawa-licence pending-removals`) reads it
 * with a request signed by the vendor key, checks every entry itself (licence signature, notice
 * signature, who-may-remove rule), and re-signs the licence without the device, with the notice's
 * bound. The relay is trusted for nothing here: it can hide an entry (the owner then reads the
 * removal code to support), never make the vendor sign something no owner asked for.
 */
export const VENDOR_HEADER = 'x-dawa-vendor';
export const VENDOR_REQUEST_PREFIX = 'dawa-vendor-req-v1\n';
/** A vendor request is good this long either side of the relay's clock. */
export const VENDOR_WINDOW_MS = 2 * 60_000;
export const PENDING_REMOVALS_PATH = '/v1/sync/vendor/removals';
/** An entry leaves the queue this long after the relay took the notice (the block stays). */
export const REMOVAL_QUEUE_MS = 30 * 24 * 60 * 60_000;

function vendorBytes(method: string, pathAndQuery: string, at: number, nonce: string): Uint8Array {
  return new TextEncoder().encode(
    `${VENDOR_REQUEST_PREFIX}${method.toUpperCase()}\n${pathAndQuery}\n${String(at)}\n${nonce}`,
  );
}

/** `v1.<ms>.<nonce>.<sig>`: the vendor key's signature over the method, path and time. */
export function signVendorRequest(input: {
  method: string;
  pathAndQuery: string;
  secretKeyHex: string;
  nowMs: number;
  nonce?: string;
}): string {
  const nonce =
    input.nonce ??
    Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  const sig = signBytes(
    input.secretKeyHex,
    vendorBytes(input.method, input.pathAndQuery, input.nowMs, nonce),
  );
  return `v1.${String(input.nowMs)}.${nonce}.${toBase64Url(sig)}`;
}

export type VendorCheck =
  | { ok: true; key: string }
  | { ok: false; reason: 'malformed' | 'stale' | 'bad_signature' };

/**
 * Checks a vendor request header against the vendor keys. The public test key is never a vendor:
 * it is dropped here whatever the caller passes. Reads only (the queue): no nonce store, so a
 * replay within the window reads the same list again and changes nothing.
 */
export function verifyVendorRequest(
  header: string | null,
  input: { method: string; pathAndQuery: string; nowMs: number; keys: readonly string[] },
): VendorCheck {
  const m = header ? /^v1\.(\d{1,15})\.([0-9a-f]{16,64})\.([A-Za-z0-9_-]{86})$/.exec(header) : null;
  if (!m) return { ok: false, reason: 'malformed' };
  const at = Number(m[1]);
  if (Math.abs(input.nowMs - at) > VENDOR_WINDOW_MS) return { ok: false, reason: 'stale' };
  let sig: Uint8Array;
  try {
    sig = fromBase64Url(m[3] as string);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const bytes = vendorBytes(input.method, input.pathAndQuery, at, m[2] as string);
  for (const key of input.keys) {
    if (key === TEST_PUBLIC_KEY_HEX) continue;
    if (verifyBytes(key, bytes, sig)) return { ok: true, key };
  }
  return { ok: false, reason: 'bad_signature' };
}

/** What the relay answers on `GET vendor/removals`: per pharmacy, its newest licence and entries. */
export interface PendingRemovalsResponse {
  tenants: Array<{
    tenant: string;
    /** The newest licence the relay holds (verified by the CLI, never trusted as is). */
    licence: string | null;
    pending: Array<{ deviceId: string; pubKey: string; notice: unknown; removedAt: number }>;
  }>;
}

/** One entry the vendor's CLI checked itself. */
export interface PendingRemoval {
  code: string;
  licenceId: string;
  tradingName: string;
  deviceId: string;
  pubKey: string;
  reason: RemovalNotice['reason'];
  by: string;
  removedAt: number;
  notice: RemovalNotice;
  licence: Licence;
}

export interface SkippedRemoval {
  tenant: string;
  deviceId?: string;
  why: string;
}

type Fetch = (request: Request) => Promise<Response>;

function relayUrl(relay: string, path: string): string {
  const u = new URL(relay);
  if (u.protocol !== 'https:') throw new Error('--relay must be an https:// address');
  return new URL(path, u).toString();
}

/**
 * Reads the queue and checks every entry against the vendor key: the licence must verify with it
 * (never the test key), and the notice must verify against that licence and name a device it still
 * lists with that key. Anything else is skipped and said why: the relay is not trusted for it.
 */
export async function fetchPendingRemovals(input: {
  relay: string;
  secretKeyHex: string;
  nowMs: number;
  fetch?: Fetch;
}): Promise<{ removals: PendingRemoval[]; skipped: SkippedRemoval[] }> {
  const pub = publicKeyFromSecret(input.secretKeyHex);
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  const res = await doFetch(
    new Request(relayUrl(input.relay, PENDING_REMOVALS_PATH), {
      method: 'GET',
      headers: {
        [VENDOR_HEADER]: signVendorRequest({
          method: 'GET',
          pathAndQuery: PENDING_REMOVALS_PATH,
          secretKeyHex: input.secretKeyHex,
          nowMs: input.nowMs,
        }),
      },
    }),
  );
  if (!res.ok) {
    throw new Error(
      res.status === 401
        ? 'The relay did not accept the vendor key (is this computer’s clock right?).'
        : `The relay could not list the removals (HTTP ${String(res.status)}).`,
    );
  }
  const body = (await res.json()) as PendingRemovalsResponse;
  const removals: PendingRemoval[] = [];
  const skipped: SkippedRemoval[] = [];
  for (const t of Array.isArray(body.tenants) ? body.tenants : []) {
    const v = t.licence === null ? null : verifyLicence(t.licence, [pub]);
    if (!v?.ok) {
      skipped.push({ tenant: String(t.tenant), why: 'its licence does not verify with this key' });
      continue;
    }
    const licence = v.licence;
    if (licence.licenceId !== t.tenant) {
      skipped.push({ tenant: String(t.tenant), why: 'the licence is for another pharmacy' });
      continue;
    }
    for (const p of Array.isArray(t.pending) ? t.pending : []) {
      const n = verifyRemovalNotice(p.notice, licence);
      if (!n.ok) {
        skipped.push({ tenant: t.tenant, deviceId: String(p.deviceId), why: `notice ${n.reason}` });
        continue;
      }
      if (!(input.nowMs - p.removedAt < REMOVAL_QUEUE_MS)) {
        skipped.push({ tenant: t.tenant, deviceId: n.notice.deviceId, why: 'older than 30 days' });
        continue;
      }
      removals.push({
        code: removalCode(n.notice),
        licenceId: licence.licenceId,
        tradingName: licence.tenant.tradingName,
        deviceId: n.notice.deviceId,
        pubKey: n.notice.pubKey,
        reason: n.notice.reason,
        by: n.notice.by,
        removedAt: p.removedAt,
        notice: n.notice,
        licence,
      });
    }
  }
  return { removals, skipped };
}

/**
 * Re-signs the pharmacy's licence without the removed device, bounded at the owner's notice
 * (`lastSeq`/`lastHash`: the relay has refused that key since, so its head cannot have moved), and
 * hands it to the relay (`POST revision`). Returns the new licence only once the relay took it.
 * The bound is never moved: a relay that answers another head is refused (a lower one would make
 * the tills drop ops they already hold), and nothing is signed again.
 */
export async function issuePendingRemoval(input: {
  relay: string;
  secretKeyHex: string;
  removal: PendingRemoval;
  nowMs: number;
  fetch?: Fetch;
}): Promise<Licence> {
  const { removal } = input;
  const next = removeDevice(removal.licence, removal.deviceId, input.secretKeyHex, input.nowMs, {
    lastSeq: removal.notice.lastSeq,
    lastHash: removal.notice.lastHash,
  });
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  const res = await doFetch(
    new Request(relayUrl(input.relay, '/v1/sync/revision'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(next),
    }),
  );
  if (res.ok) return next;
  const err = (
    (await res.json().catch(() => null)) as { error?: { code?: unknown; seq?: unknown } } | null
  )?.error;
  if (res.status === 409 && (err?.code === 'stale_revision' || err?.code === 'revision_conflict')) {
    throw new Error(
      `The relay took a newer licence for ${removal.licenceId} meanwhile. Nothing was written: run this again.`,
    );
  }
  if (res.status === 409 && err?.code === 'removal_bound') {
    throw new Error(
      `The relay holds a different last change of ${removal.deviceId} than the owner's removal (seq ${String(err.seq)} against ${String(removal.notice.lastSeq)}). Nothing was written. Do not use remove-device for it without the owner: contact them first.`,
    );
  }
  throw new Error(
    `The relay refused the revision (HTTP ${String(res.status)}). Nothing was written.`,
  );
}

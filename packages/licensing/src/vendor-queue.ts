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
 * with a request signed by the vendor key and checks every entry itself (licence signature, notice
 * signature, who-may-remove rule, age). It re-signs only the vendor's OWN last licence of that
 * pharmacy, and only when the relay holds exactly that licence: the relay is trusted for nothing.
 * It can hide an entry (the owner then reads the removal code to support), never make the vendor
 * sign a licence other than the one the vendor last issued.
 */
export const VENDOR_HEADER = 'x-dawa-vendor';
export const VENDOR_REQUEST_PREFIX = 'dawa-vendor-req-v2\n';
/** A vendor request is good this long either side of the relay's clock. */
export const VENDOR_WINDOW_MS = 2 * 60_000;
export const PENDING_REMOVALS_PATH = '/v1/sync/vendor/removals';
/** An entry leaves the queue this long after the notice was signed or taken (the block stays). */
export const REMOVAL_QUEUE_MS = 30 * 24 * 60 * 60_000;
/** The relay answers at most this many pharmacies a page (`next` for the rest). */
export const PENDING_REMOVALS_PAGE = 25;

function vendorBytes(
  method: string,
  host: string,
  pathAndQuery: string,
  at: number,
  nonce: string,
): Uint8Array {
  return new TextEncoder().encode(
    `${VENDOR_REQUEST_PREFIX}${method.toUpperCase()}\n${host.toLowerCase()}\n${pathAndQuery}\n${String(at)}\n${nonce}`,
  );
}

/**
 * `v1.<ms>.<nonce>.<sig>`: the vendor key's signature over the method, the relay's host (so a
 * header made for staging does not work on production), the path and the time.
 */
export function signVendorRequest(input: {
  method: string;
  host: string;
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
    vendorBytes(input.method, input.host, input.pathAndQuery, input.nowMs, nonce),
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
  input: {
    method: string;
    host: string;
    pathAndQuery: string;
    nowMs: number;
    keys: readonly string[];
  },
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
  const bytes = vendorBytes(input.method, input.host, input.pathAndQuery, at, m[2] as string);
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
  /** More pharmacies: ask again with `?after=<next>`. */
  next?: string;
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
  /** When the removal was made: the earlier of the signed notice time and the relay's. */
  removedAt: number;
  notice: RemovalNotice;
  /** The licence the RELAY holds (shown, compared; never signed from). */
  relayLicence: Licence;
}

export interface SkippedRemoval {
  tenant: string;
  deviceId?: string;
  why: string;
}

type Fetch = (request: Request) => Promise<Response>;

function relayUrl(relay: string, path: string): URL {
  const u = new URL(relay);
  if (u.protocol !== 'https:') throw new Error('--relay must be an https:// address');
  return new URL(path, u);
}

/** At most this many pages are read (25 pharmacies each). */
const MAX_PAGES = 200;

/**
 * Reads the queue, page by page, and checks every entry against the vendor key: the licence must
 * verify with it (never the test key), and the notice must verify against that licence (signed by
 * a listed device, allowed to remove that one, not from before the device was added back) and be
 * less than 30 days old by its own signed time. Anything else is skipped and said why.
 */
export async function fetchPendingRemovals(input: {
  relay: string;
  secretKeyHex: string;
  nowMs: number;
  fetch?: Fetch;
}): Promise<{ removals: PendingRemoval[]; skipped: SkippedRemoval[] }> {
  const pub = publicKeyFromSecret(input.secretKeyHex);
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  const removals: PendingRemoval[] = [];
  const skipped: SkippedRemoval[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = relayUrl(
      input.relay,
      after === null
        ? PENDING_REMOVALS_PATH
        : `${PENDING_REMOVALS_PATH}?after=${encodeURIComponent(after)}`,
    );
    const res = await doFetch(
      new Request(url.toString(), {
        method: 'GET',
        headers: {
          [VENDOR_HEADER]: signVendorRequest({
            method: 'GET',
            host: url.host,
            pathAndQuery: url.pathname + url.search,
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
    for (const t of Array.isArray(body.tenants) ? body.tenants : []) {
      checkTenant(t, pub, input.nowMs, removals, skipped);
    }
    if (typeof body.next !== 'string' || body.next === '' || body.next === after) break;
    after = body.next;
  }
  return { removals, skipped };
}

function checkTenant(
  t: PendingRemovalsResponse['tenants'][number],
  pub: string,
  nowMs: number,
  removals: PendingRemoval[],
  skipped: SkippedRemoval[],
): void {
  const v = t.licence === null ? null : verifyLicence(t.licence, [pub]);
  if (!v?.ok) {
    skipped.push({ tenant: String(t.tenant), why: 'its licence does not verify with this key' });
    return;
  }
  const licence = v.licence;
  if (licence.licenceId !== t.tenant) {
    skipped.push({ tenant: String(t.tenant), why: 'the licence is for another pharmacy' });
    return;
  }
  for (const p of Array.isArray(t.pending) ? t.pending : []) {
    const n = verifyRemovalNotice(p.notice, licence);
    if (!n.ok) {
      skipped.push({ tenant: t.tenant, deviceId: String(p.deviceId), why: `notice ${n.reason}` });
      continue;
    }
    // The signed time counts (the relay's own is not signed): the earlier of the two.
    const signedAt = Date.parse(n.notice.at);
    const removedAt = Number.isFinite(p.removedAt) ? Math.min(signedAt, p.removedAt) : signedAt;
    if (!(nowMs - removedAt < REMOVAL_QUEUE_MS)) {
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
      removedAt,
      notice: n.notice,
      relayLicence: licence,
    });
  }
}

/** Why the vendor's own licence and the relay's differ: nothing is signed. */
export class LicenceBaseError extends Error {
  constructor(
    readonly kind: 'other_pharmacy' | 'relay_older' | 'relay_newer' | 'relay_different',
    message: string,
  ) {
    super(message);
    this.name = 'LicenceBaseError';
  }
}

/**
 * The vendor signs a new revision only on top of its own last licence of the pharmacy, and only
 * when the relay holds exactly that one (same revision, same signature): otherwise a renewal or an
 * activation the relay has not seen would be lost, or an older revision a relay served would come
 * back with a new number (#123 review M1).
 */
export function checkLicenceBase(own: Licence, relay: Licence): void {
  if (own.licenceId !== relay.licenceId) {
    throw new LicenceBaseError(
      'other_pharmacy',
      `--licence is for ${own.licenceId}, but this removal is for ${relay.licenceId}.`,
    );
  }
  if (relay.revision < own.revision) {
    throw new LicenceBaseError(
      'relay_older',
      `The relay holds revision ${String(relay.revision)} of ${own.licenceId}; your file is revision ${String(own.revision)}. Have the owner install your newest file (or post it to the relay) first, then run this again. Nothing was signed.`,
    );
  }
  if (relay.revision > own.revision) {
    throw new LicenceBaseError(
      'relay_newer',
      `The relay holds revision ${String(relay.revision)} of ${own.licenceId}, newer than your file (revision ${String(own.revision)}). Find the newest licence you issued for this pharmacy and pass that with --licence. Nothing was signed.`,
    );
  }
  if (relay.sig !== own.sig) {
    throw new LicenceBaseError(
      'relay_different',
      `The relay holds a different licence with revision ${String(own.revision)} of ${own.licenceId} than your file. Find out which one is right before you sign anything. Nothing was signed.`,
    );
  }
}

/**
 * Re-signs the vendor's own last licence (`own`, from the vendor's file, verified by the caller)
 * without the removed device, bounded at the owner's notice (`lastSeq`/`lastHash`: the relay has
 * refused that key since, so its head cannot have moved), and hands it to the relay
 * (`POST revision`). Refused unless the relay holds exactly `own` and the notice verifies against
 * it. Returns the new licence only once the relay took it. The bound is never moved.
 */
export async function issuePendingRemoval(input: {
  relay: string;
  secretKeyHex: string;
  removal: PendingRemoval;
  own: Licence;
  nowMs: number;
  fetch?: Fetch;
}): Promise<Licence> {
  const { removal, own } = input;
  checkLicenceBase(own, removal.relayLicence);
  const n = verifyRemovalNotice(removal.notice, own);
  if (!n.ok) {
    throw new Error(
      `The owner's removal does not hold under your licence (${n.reason}). Nothing was signed.`,
    );
  }
  const next = removeDevice(own, n.notice.deviceId, input.secretKeyHex, input.nowMs, {
    lastSeq: n.notice.reason === 'pharmacy_started_over' ? 0 : n.notice.lastSeq,
    lastHash: n.notice.reason === 'pharmacy_started_over' ? '' : n.notice.lastHash,
  });
  const doFetch = input.fetch ?? ((r: Request) => fetch(r));
  const res = await doFetch(
    new Request(relayUrl(input.relay, '/v1/sync/revision').toString(), {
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

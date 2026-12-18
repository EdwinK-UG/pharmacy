import { canonicalJson } from '../canonical.js';
import { sha256HexSync } from '../hash-chain.js';
import type { Status } from './schema.js';

/** Ignore approval metadata at every item boundary, including nested regimens. */
function withoutStatus(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutStatus);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'status')
      .map(([key, child]) => [key, withoutStatus(child)]),
  );
}

export function contentHash(item: { status: Status }): string {
  return sha256HexSync(canonicalJson(withoutStatus(item)));
}

export function isApproved(item: { status: Status }): boolean {
  const status = item.status;
  return Boolean(
    status.state === 'approved' &&
    status.approvedBy &&
    status.approvedAt &&
    status.contentHash === contentHash(item),
  );
}

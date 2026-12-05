/**
 * The hub's QR code on this device (ADR-027 §2): a link opened by the camera, or scanned in the
 * app, names the pharmacy's hub PC. It is signed by the hub PC's device key; a device takes it only
 * when the licence lists that PC (not removed) and the pharmacy and sync key are its own. The hub
 * record is kept in this device's own storage, never in the ledger (a restored device scans again).
 */
import type { Licence, RemovalNotice } from '@dawa/licensing';
import { checkLanLink, parseLanLink, validLanRecord, type LanHubRecord } from '@dawa/sync';

const PENDING = 'dawa.lan.pending';
const recordKey = (licenceId: string) => `dawa.lan.hub.${licenceId}`;
const HUB_ON = 'dawa.lan.hubOn';
const PER_ADDRESS = 'dawa.lan.tillsPerAddress';
const changed = new Set<() => void>();

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function notify(): void {
  for (const f of changed) f();
}

/** Calls `f` when the stored hub, or the hub switch, changes. */
export function onLanSettingsChanged(f: () => void): () => void {
  changed.add(f);
  return () => changed.delete(f);
}

/**
 * At start-up: a `?lan#…` link is taken out of the address bar and history before anything else,
 * and kept until sync starts (which checks it against the licence and the sync key).
 */
export function consumeLanLink(loc: Location, history: History): void {
  if (!new URLSearchParams(loc.search).has('lan')) return;
  const record = parseLanLink(loc.href);
  history.replaceState(null, '', loc.pathname);
  if (record) storage()?.setItem(PENDING, JSON.stringify(record));
}

/** A link scanned in the app (the same checks). False when it is not a hub's code. */
export function acceptScannedLanLink(text: string): boolean {
  const record = parseLanLink(text.trim());
  if (!record) return false;
  storage()?.setItem(PENDING, JSON.stringify(record));
  notify();
  return true;
}

/** A stored record, checked again (so a hand-edited value cannot get through), or null. */
function read(key: string): LanHubRecord | null {
  const raw = storage()?.getItem(key);
  if (!raw) return null;
  try {
    return validLanRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export type HubAdoption = { record: LanHubRecord } | { refused: string } | null;

/**
 * The hub this device uses: a pending code is adopted when it checks out (signed by a listed,
 * not removed computer of this pharmacy, under this sync key) and is not older than the kept one;
 * otherwise it is refused with a reason to show. The kept record is checked again every time, so
 * a removed hub PC's code stops working. `notices` are this device's GLOBAL removal notices only.
 */
export async function hubFor(input: {
  licence: Pick<Licence, 'licenceId' | 'devices' | 'removed'>;
  kid: string;
  ownDeviceId: string;
  notices: readonly Pick<RemovalNotice, 'deviceId' | 'pubKey'>[];
  /**
   * Key ids this device moved away from by following the pharmacy's key handoff (ADR-026). A hub's
   * code signed under one of them still names that hub (its identity survives the key change, and
   * the hub serves under the new key): it is kept, not "pair again" (#128 review N14).
   */
  retiredKids?: readonly string[];
}): Promise<HubAdoption> {
  const s = storage();
  const check = (r: LanHubRecord) =>
    checkLanLink(r, {
      ...input,
      kid: r.kid !== input.kid && (input.retiredKids ?? []).includes(r.kid) ? r.kid : input.kid,
    });
  const key = recordKey(input.licence.licenceId);
  const kept = read(key);
  const pending = read(PENDING);
  if (pending) {
    s?.removeItem(PENDING);
    const verdict = await check(pending);
    if (!verdict.ok) return { refused: verdict.reason };
    if (pending.hubDeviceId === input.ownDeviceId) {
      return { refused: 'That is this computer’s own code.' };
    }
    // Of two codes of one hub, the newest wins (its addresses changed); another hub replaces it.
    if (!kept || kept.hubDeviceId !== pending.hubDeviceId || pending.t >= kept.t) {
      s?.setItem(key, JSON.stringify(pending));
      return { record: pending };
    }
  }
  if (!kept) return null;
  const verdict = await check(kept);
  if (!verdict.ok) {
    // The hub PC was removed (or the key changed and this device did not follow): forget it.
    s?.removeItem(key);
    return { refused: verdict.reason };
  }
  return { record: kept };
}

export function forgetHub(licenceId: string): void {
  storage()?.removeItem(recordKey(licenceId));
  notify();
}

/** Whether this computer (the desktop app) is the pharmacy's hub. */
export function hubSwitchOn(): boolean {
  return storage()?.getItem(HUB_ON) === '1';
}

export function setHubSwitch(on: boolean): void {
  if (on) storage()?.setItem(HUB_ON, '1');
  else storage()?.removeItem(HUB_ON);
  notify();
}

/**
 * How many tills may share one address on the hub (default 2). More only where tills sit behind
 * a router of their own on the shop's Wi-Fi (a double NAT: RUNBOOK §16, the local network).
 */
export function tillsPerAddress(): number {
  const n = Number(storage()?.getItem(PER_ADDRESS) ?? '2');
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : 2;
}

export function setTillsPerAddress(n: number): void {
  storage()?.setItem(PER_ADDRESS, String(Math.max(1, Math.min(16, Math.floor(n)))));
  notify();
}

/**
 * The hub's QR code on this device (ADR-027 §2): a link opened by the camera, or scanned in the
 * app, names the pharmacy's hub PC. It is kept in this device's own storage (never the ledger), and
 * only for the pharmacy and sync key it names: a code of another pharmacy is refused.
 */
import { parseLanLink, type LanHubRecord } from '@dawa/sync';

const PENDING = 'dawa.lan.pending';
const recordKey = (licenceId: string) => `dawa.lan.hub.${licenceId}`;
const HUB_ON = 'dawa.lan.hubOn';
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

function read(key: string): LanHubRecord | null {
  const raw = storage()?.getItem(key);
  if (!raw) return null;
  try {
    // Stored by this app after parsing; parse again so a hand-edited value cannot get through.
    const r = JSON.parse(raw) as LanHubRecord;
    const again = parseLanLink(
      `https://x.invalid/?lan#${new URLSearchParams({
        v: '1',
        l: r.licenceId,
        k: r.kid,
        h: r.hubDeviceId,
        a: r.addrs.join(','),
        u: r.ufrag,
        p: r.pwd,
        f: r.fingerprint,
      }).toString()}`,
    );
    return again;
  } catch {
    return null;
  }
}

export type HubAdoption = { record: LanHubRecord } | { refused: string } | null;

/**
 * The hub this device uses for `licenceId` under key id `kid`: a pending code is adopted if it is
 * this pharmacy's and key's, refused (with a reason to show) otherwise.
 */
export function hubFor(licenceId: string, kid: string, ownDeviceId: string): HubAdoption {
  const s = storage();
  const pending = read(PENDING);
  if (pending) {
    s?.removeItem(PENDING);
    if (pending.licenceId !== licenceId) return { refused: 'That code is for another pharmacy.' };
    if (pending.kid !== kid) {
      return { refused: 'That code is for another sync key. Pair this device again first.' };
    }
    if (pending.hubDeviceId === ownDeviceId)
      return { refused: 'That is this computer’s own code.' };
    s?.setItem(recordKey(licenceId), JSON.stringify(pending));
    return { record: pending };
  }
  const kept = read(recordKey(licenceId));
  return kept && kept.kid === kid ? { record: kept } : null;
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

import { isAndroidShell } from '../android-shell.js';
import { flushDeviceSecrets } from '../sync/device-secrets.js';
import {
  mayStartOverPharmacy,
  claimsTestLicence,
  signPharmacyReset,
  signPharmacyHistoryReset,
  signRemovalNotice,
  verifyLicence,
  type Licence,
} from '@dawa/licensing';
import {
  asOpRelay,
  createCloudTransport,
  deriveSyncKeys,
  memoryStateStore,
  SyncEngine,
  SyncHttpError,
} from '@dawa/sync';
import { getAppLedger, getTauriInvoke, trustedLicenceKeys } from '../db/client.js';
import { getDeviceKeys } from '../licence/device.js';
import { relayBaseUrl } from '../phone-link/relay-url.js';
import { fetchNewerLicence, signerFor } from '../sync/cloud-relay.js';
import { fromB64url, loadSyncSecret, newSyncKey, saveSyncSecret } from '../sync/sync-key.js';
import { seedLicence, type SharedStartOver, type StartOverNote } from './journal.js';

async function resetTransport(
  licenceJson: string,
  licence: Licence,
  deviceId: string,
  key: string,
) {
  const transport = createCloudTransport({
    baseUrl: relayBaseUrl(),
    fetch: (request) => fetch(request),
    state: memoryStateStore(),
  });
  await transport.init({
    syncKey: fromB64url(key),
    licenceJson,
    licence,
    deviceId,
    signer: signerFor(deviceId, licence.licenceId),
  });
  return transport;
}

export async function prepareSharedStartOver(
  licence: Licence,
  licenceJson: string,
  deviceId: string,
): Promise<SharedStartOver> {
  const current = loadSyncSecret(licence.licenceId);
  if (!current || !navigator.onLine) {
    throw new Error('Connect this device to the internet and sync before starting over.');
  }
  if (!mayStartOverPharmacy(licence, deviceId)) {
    throw new Error('Start over on the pharmacy’s first registered device.');
  }
  const relay = await resetTransport(licenceJson, licence, deviceId, current.key);
  const nextKey = newSyncKey();
  const oldKid = (await deriveSyncKeys(fromB64url(current.key), licence.licenceId)).kid;
  const newKid = (await deriveSyncKeys(fromB64url(nextKey), licence.licenceId)).kid;
  const { secretKeyHex } = getDeviceKeys();
  const heads = await relay.heads();
  const at = new Date(relay.relayNow()).toISOString();
  const notices = [];
  for (const target of licence.devices) {
    if (target.deviceId === deviceId) continue;
    const status = await relay.removalStatus(target.deviceId);
    if (status.state === 'removed') continue;
    const reason = 'pharmacy_started_over' as const;
    const lastSeq = heads.devices[target.deviceId] ?? 0;
    const lastHash = lastSeq > 0 ? heads.hashes[target.deviceId] : '';
    if (lastHash === undefined)
      throw new Error('The relay could not confirm the device’s last sync.');
    notices.push(
      signRemovalNotice(
        {
          v: 1,
          reason,
          licenceId: licence.licenceId,
          by: deviceId,
          at,
          deviceId: target.deviceId,
          pubKey: target.pubKey,
          lastSeq,
          lastHash,
        },
        secretKeyHex,
      ),
    );
  }
  const reset = signPharmacyReset(
    {
      v: 1,
      id: crypto.randomUUID(),
      licenceId: licence.licenceId,
      by: deviceId,
      oldKid,
      newKid,
      at,
      notices,
    },
    secretKeyHex,
  );
  const history = signPharmacyHistoryReset(
    {
      id: reset.id,
      by: deviceId,
      licenceId: licence.licenceId,
      at,
      oldKid,
    },
    secretKeyHex,
  );
  if (__DAWA_TEST_MODE__ && claimsTestLicence(licence)) {
    const { issueTestLicenceWithoutDevice } = await import('@dawa/licensing/test-issuer');
    const revised = licence.devices
      .filter((d) => d.deviceId !== deviceId)
      .reduce(
        (current, d) =>
          issueTestLicenceWithoutDevice(
            current,
            d.deviceId,
            { lastSeq: 0, lastHash: '' },
            Date.parse(at),
          ),
        licence,
      );
    return {
      reset,
      previousKey: current.key,
      nextKey,
      history,
      licenceAfterReset: JSON.stringify(revised),
    };
  }
  return { reset, previousKey: current.key, nextKey, history };
}

async function licenceFor(licenceJson: string) {
  const result = verifyLicence(licenceJson, await trustedLicenceKeys(getTauriInvoke()), {
    allowTestLicence: __DAWA_TEST_MODE__,
  });
  if (!result.ok) throw new Error('The start-over licence could not be checked.');
  return result.licence;
}

export class ResetDeclined extends Error {}

export function throwResetFailure(err: unknown): never {
  if (err instanceof SyncHttpError) {
    if (err.code === 'reset_expired') {
      throw new ResetDeclined("Nothing was erased. Start over again when you're online.", {
        cause: err,
      });
    }
    if (err.code === 'removal_bound' || err.code === 'removal_refused') {
      throw new ResetDeclined(err.message, { cause: err });
    }
  }
  throw err;
}

export async function resetCloudCopy(note: StartOverNote): Promise<string | undefined> {
  const shared = note.shared;
  if (!shared?.previousKey) throw new Error('The previous sync key could not be read.');
  const key = shared.previousKey;
  const reset = shared.reset;
  async function send(licenceJson: string) {
    const transport = await resetTransport(
      licenceJson,
      await licenceFor(licenceJson),
      reset.by,
      key,
    );
    await transport.resetPharmacy(reset);
  }
  try {
    try {
      await send(note.licence.licenceJson);
      return undefined;
    } catch (err) {
      if (!(err instanceof SyncHttpError) || err.status !== 401) throw err;
      // A vendor may already have freed the old seats after an acknowledged or lost reply.
      // Authenticate with the newer licence and send the exact same signed request.
      const newer = await fetchNewerLicence({
        deviceId: shared.reset.by,
        licenceId: shared.reset.licenceId,
        syncKey: key,
        currentLicence: note.licence.licenceJson,
      });
      if (!newer) throw err;
      await send(newer);
      return newer;
    }
  } catch (err) {
    // The relay only returns these after refusing the transaction. An ambiguous network error
    // keeps the note and retries the exact signed request.
    throwResetFailure(err);
  }
}

export async function publishNewLedger(note: StartOverNote): Promise<void> {
  const shared = note.shared;
  if (!shared) throw new Error('The replacement sync key could not be read.');
  const { licenceJson } = seedLicence(note);
  const licence = await licenceFor(licenceJson);
  const { db, bus, deviceId } = await getAppLedger();
  if (deviceId !== shared.reset.by)
    throw new Error('This start-over request belongs to another device.');
  const transport = await resetTransport(licenceJson, licence, deviceId, shared.nextKey);
  const engine = new SyncEngine(db, bus, deviceId, asOpRelay(transport));
  const report = await engine.syncOnce();
  if (report.blocked || (await engine.pendingCount()) > 0) {
    throw new Error(
      report.blocked?.message ?? 'The new ledger has not finished syncing. Try again.',
    );
  }
  if (
    !saveSyncSecret({
      key: shared.nextKey,
      licenceId: licence.licenceId,
      historyReset: shared.history,
    })
  ) {
    throw new Error('The new sync key could not be saved. Try again.');
  }
  if (isAndroidShell()) await flushDeviceSecrets();
}

export async function sharedResetDevices() {
  const { bus, deviceId } = await getAppLedger();
  const readout = await bus.readLicence();
  if (!readout?.licence) return [];
  const licence = readout.licence;
  const others = licence.devices.filter((device) => device.deviceId !== deviceId);
  const unknown = others.map((device) => ({ deviceId: device.deviceId, at: null, pending: null }));
  const current = loadSyncSecret(licence.licenceId);
  if (!current) return unknown;
  const row = await (await getAppLedger()).db
    .selectFrom('licence_state')
    .select('raw_json')
    .where('id', '=', 'current')
    .executeTakeFirst();
  if (!row) return unknown;
  try {
    const relay = await resetTransport(row.raw_json, licence, deviceId, current.key);
    const [heads, beacons] = await Promise.all([relay.heads(), relay.readBeacons()]);
    return others.map((device) => {
      const beacon = beacons.find((report) => report.deviceId === device.deviceId);
      const own = beacon?.devices[device.deviceId];
      const relayed = heads.devices[device.deviceId] ?? 0;
      return {
        deviceId: device.deviceId,
        at: beacon?.at ?? null,
        pending: own && own.seq > relayed ? own.seq - relayed : null,
      };
    });
  } catch {
    return unknown;
  }
}

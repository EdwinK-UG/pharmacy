import {
  LicenceBlockedError,
  LicenceInstallError,
  PermissionDeniedError,
  type LicenceReadout,
} from '@dawa/core';
import {
  ActivationError,
  claimsTestLicence,
  decodeLicenceInput,
  EULA_VERSION,
  eulaTextHash,
  evaluateLicence,
  type LicenceStatus,
} from '@dawa/licensing';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { LicenceContext, type LicenceContextValue } from './context.js';
import { getCurrentUser } from '../auth/session.js';
import { getAppLedger, getTauriInvoke } from '../db/client.js';
import { isTauriRuntime } from '../pwa.js';
import {
  getDevicePublicKey,
  getFingerprintHash,
  joinProofFor,
  makeActivationRequestCode,
  sameComputerAsLicence,
} from './device.js';
import { keepLicenceStatus } from './same-status.js';
import { getLicenceStatus, setLicenceStatus } from './store.js';
import { pendingJoin } from '../sync/sync-key.js';

function licenceIdOf(json: string): string | null {
  try {
    return (JSON.parse(json) as { licenceId?: string }).licenceId ?? null;
  } catch {
    return null;
  }
}

const POLL_MS = 60_000;
/** Whoever installs the first licence is not a user yet (first-run order: licence, EULA, owner). */
const BOOTSTRAP_ACTOR = 'usr-bootstrap';

/**
 * Who is acting on a licence op. Once ANY user exists the bootstrap identity is refused by the
 * core, so a pharmacy that loses its licence (or restores on a new PC) must sign in as someone
 * allowed to install it: never fall back to the bootstrap actor then.
 */
async function licenceActor(): Promise<string> {
  const signedIn = getCurrentUser();
  if (signedIn) return signedIn.id;
  const { db } = await getAppLedger();
  const anyUser = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
  if (anyUser) throw new Error('Sign in as the owner first: only the owner can install a licence.');
  return BOOTSTRAP_ACTOR;
}

/** Per page load: a failed automatic install is retried a few times, never in a loop. */
let testInstallAttempts = 0;

/**
 * TEST BUILDS ONLY (ADR-016): when there is no usable licence, sign the built-in test licence for
 * THIS device and install it, so selling works at once with no activation step. The issuer module
 * is imported only behind `__DAWA_TEST_MODE__`, so a production bundle never contains it. A real
 * licence is never replaced: a test build trusts only the test key, so anything else is already
 * `invalid` here. Returns true when a licence was installed.
 */
async function installTestLicenceIfNeeded(
  handle: Awaited<ReturnType<typeof getAppLedger>>,
  readout: LicenceReadout,
): Promise<boolean> {
  if (!__DAWA_TEST_MODE__) return false;
  // A device joining a pharmacy waits for that pharmacy's licence (the PC adds it to the test
  // licence and the cloud hands it over): a test licence of its own would list only itself, and
  // the two devices would refuse each other's changes.
  if (pendingJoin()) return false;
  const s = readout.status.state;
  if (s !== 'unlicensed' && s !== 'unactivated' && s !== 'invalid') return false;
  if (testInstallAttempts >= 3) return false;
  testInstallAttempts += 1;
  try {
    const { issueTestLicenceForDevice, DEMO_PHARMACY } =
      await import('@dawa/licensing/test-issuer');
    const previous = readout.licence && claimsTestLicence(readout.licence) ? readout.licence : null;
    const licence = issueTestLicenceForDevice(
      {
        deviceId: handle.deviceId,
        pubKey: getDevicePublicKey(),
        fingerprintHash: getFingerprintHash(),
      },
      Date.now(),
      previous,
      // The public demo's licence names "Demo Pharmacy, Kampala" (same test key and markers).
      __DAWA_DEMO__ ? DEMO_PHARMACY : undefined,
    );
    await handle.bus.dispatch(
      {
        type: 'licence.installed',
        payload: { licenceJson: JSON.stringify(licence), installedAt: new Date().toISOString() },
      },
      {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: handle.deviceId,
        actorUserId: await licenceActor(),
      },
    );
    return true;
  } catch (err) {
    // E.g. users exist and nobody is signed in: the normal recovery screen takes over.
    console.warn('[dawa] could not install the built-in test licence:', err);
    return false;
  }
}

function friendly(err: unknown): Error {
  if (
    err instanceof LicenceInstallError ||
    err instanceof ActivationError ||
    err instanceof LicenceBlockedError ||
    err instanceof PermissionDeniedError
  ) {
    return new Error(err.message);
  }
  if (err instanceof Error && err.name === 'ZodError') {
    return new Error('That does not look like a licence. Paste the whole licence file or code.');
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Loads the licence as the core sees it (verified again from the stored file every time) and keeps
 * it fresh. On the desktop, the Rust shell verifies the same file against the keys compiled into
 * the binary as a second, independent check: if it refuses a licence the web layer accepted, the
 * status is downgraded to "invalid".
 */
export function LicenceProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<LicenceStatus | null>(null);
  const [eulaAccepted, setEulaAccepted] = useState(false);
  const [hasUsers, setHasUsers] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [clockBehindMs, setClockBehindMs] = useState(0);
  const [otherComputer, setOtherComputer] = useState(false);
  const [licenceIdForRequest, setLicenceIdForRequest] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const handle = await getAppLedger();
      const now = Date.now();
      let readout: LicenceReadout | null = await handle.bus.readLicence(now);
      if (!readout) throw new Error('Licence enforcement is not active on this build');
      if (await installTestLicenceIfNeeded(handle, readout)) {
        readout = await handle.bus.readLicence(Date.now());
        if (!readout) throw new Error('Licence enforcement is not active on this build');
      }
      let next = readout.status;

      const stored = await handle.db
        .selectFrom('licence_state')
        .select('raw_json')
        .where('id', '=', 'current')
        .executeTakeFirst();
      const invoke = isTauriRuntime() ? getTauriInvoke() : null;
      if (stored && invoke && next.identity) {
        try {
          const rust = await invoke<{ ok: boolean; trustEmbedded: boolean; reason: string | null }>(
            'licence_verify',
            { raw: stored.raw_json },
          );
          if (rust.trustEmbedded && !rust.ok) {
            next = evaluateLicence({
              verification: {
                ok: false,
                reason: 'bad_signature',
                detail: 'The desktop shell does not accept this licence',
              },
              nowMs: now,
            });
          }
        } catch {
          // No Rust check available (older shell): the core's verdict stands.
        }
      }

      const users = await handle.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
      // The same object when nothing changed: the minute's check re-renders nothing (R3-P9).
      const kept = keepLicenceStatus(getLicenceStatus(), next);
      setStatus(kept);
      if (kept !== getLicenceStatus()) setLicenceStatus(kept);
      setEulaAccepted(readout.eulaAccepted);
      setHasUsers(users !== undefined);
      setDeviceId(handle.deviceId);
      setClockBehindMs(handle.bus.clockBehindMs(now));
      // Checked at every refresh (start-up, each minute, back to the window): a warning only, the
      // device key is what the licence binds.
      const listed = readout.licence?.devices.find((d) => d.deviceId === handle.deviceId);
      setOtherComputer(
        next.canSell &&
          listed !== undefined &&
          sameComputerAsLicence(listed.fingerprintHash) === false,
      );
      setLicenceIdForRequest(readout.licence?.licenceId ?? null);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [refresh]);

  const install = useCallback(
    async (input: string) => {
      try {
        const licenceJson = decodeLicenceInput(input);
        // A device joining a pharmacy (ADR-025 §6) takes only that pharmacy's licence.
        const join = pendingJoin();
        if (join && licenceIdOf(licenceJson) !== join.licenceId) {
          throw new Error(
            `This licence is for another pharmacy than the one this device is joining${join.pharmacy ? ` (${join.pharmacy})` : ''}. Paste the licence DawaTill sent for this device, or choose "Use this device on its own".`,
          );
        }
        const { bus, deviceId: dev } = await getAppLedger();
        await bus.dispatch(
          {
            type: 'licence.installed',
            payload: { licenceJson, installedAt: new Date().toISOString() },
          },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId: dev,
            actorUserId: await licenceActor(),
          },
        );
      } catch (err) {
        throw friendly(err);
      }
      setRequestSeq((n) => n + 1);
      await refresh();
    },
    [refresh],
  );

  const acceptEula = useCallback(
    async (acceptedByName: string) => {
      try {
        const { bus, deviceId: dev } = await getAppLedger();
        const current = await bus.readLicence();
        await bus.dispatch(
          {
            type: 'eula.accepted',
            payload: {
              eulaVersion: EULA_VERSION,
              textHash: eulaTextHash(),
              licenceId: current?.licence?.licenceId ?? null,
              acceptedByName: acceptedByName.trim(),
              acceptedAt: new Date().toISOString(),
            },
          },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId: dev,
            actorUserId: await licenceActor(),
          },
        );
      } catch (err) {
        throw friendly(err);
      }
      await refresh();
    },
    [refresh],
  );

  // A fresh nonce after every install; stable while the screen is open. A device that scanned the
  // pharmacy's code proves it in the request (#88), so the vendor can check it with the relay.
  const [requestCode, setRequestCode] = useState('');
  useEffect(() => {
    if (!deviceId) {
      setRequestCode('');
      return;
    }
    let live = true;
    const join = pendingJoin();
    const licenceId = licenceIdForRequest ?? join?.licenceId ?? null;
    void (async () => {
      let joinProof: string | undefined;
      if (join?.pairing && licenceId === join.licenceId) {
        joinProof = await joinProofFor(join.pairing, join.licenceId, deviceId).catch(
          () => undefined,
        );
      }
      if (live)
        setRequestCode(makeActivationRequestCode(deviceId, licenceId, requestSeq, joinProof));
    })();
    return () => {
      live = false;
    };
  }, [deviceId, licenceIdForRequest, requestSeq]);

  const value = useMemo<LicenceContextValue>(
    () => ({
      status,
      eulaAccepted,
      hasUsers,
      deviceId,
      clockBehindMs,
      otherComputer,
      requestCode,
      loadError,
      refresh,
      install,
      acceptEula,
    }),
    [
      status,
      eulaAccepted,
      hasUsers,
      deviceId,
      clockBehindMs,
      otherComputer,
      requestCode,
      loadError,
      refresh,
      install,
      acceptEula,
    ],
  );

  // E2E builds only: simulate someone editing the stored licence file on disk.
  useEffect(() => {
    if (!__DAWA_ENABLE_SPIKES__) return;
    const win = window as unknown as {
      __DAWA_TEST_TAMPER_LICENCE__?: () => Promise<void>;
      __DAWA_TEST_DELETE_LICENCE__?: () => Promise<void>;
    };
    win.__DAWA_TEST_TAMPER_LICENCE__ = async () => {
      const { db } = await getAppLedger();
      // A table write, not a command: this models someone with access to the database file.
      const row = await db
        .selectFrom('licence_state')
        .select('raw_json')
        .where('id', '=', 'current')
        .executeTakeFirstOrThrow();
      const edited = JSON.parse(row.raw_json) as { tenant: { legalName: string } };
      edited.tenant.legalName = 'RESOLD COPY LIMITED';
      await db
        .updateTable('licence_state')
        .set({ raw_json: JSON.stringify(edited) })
        .where('id', '=', 'current')
        .execute();
      await refresh();
    };
    win.__DAWA_TEST_DELETE_LICENCE__ = async () => {
      const { db } = await getAppLedger();
      await db.deleteFrom('licence_state').execute();
      await refresh();
    };
  }, [refresh]);

  return <LicenceContext.Provider value={value}>{children}</LicenceContext.Provider>;
}

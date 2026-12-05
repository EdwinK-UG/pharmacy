import { readCloudReadingConsent } from '@dawa/core';
import type { CloudPrescriptionResponse } from '@dawa/cloud-reading';
import {
  readPrescriptionInCloud,
  type CloudClientOptions,
  type CloudIdentity,
} from './cloud-client.js';

/**
 * Reads a prescription photo online **for a patient**, with the consent check bound to the ledger
 * (ADR-024 section 9): by default the patient's cloud-reading consent is read from the app's own
 * database, immediately before the photos are sent and again when the answer is back. Callers cannot
 * pass their own check; `deps.readConsent` exists only so tests can run without a database (a lint
 * rule keeps the bare `readPrescriptionInCloud` out of the screens).
 */
export function readPrescriptionForPatient(
  photos: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  patient: { id: string; actorUserId: string | undefined },
  deps: { readConsent?: (patientId: string) => Promise<boolean> } & CloudClientOptions = {},
): Promise<CloudPrescriptionResponse> {
  const { readConsent, ...opts } = deps;
  const consentGranted =
    readConsent ??
    (async (patientId: string): Promise<boolean> => {
      // Loaded here, so the reading module itself does not pull the database in until it is used.
      const { getAppLedger } = await import('../db/client.js');
      const { db } = await getAppLedger();
      return readCloudReadingConsent(db, patient.actorUserId, patientId);
    });
  return readPrescriptionInCloud(
    photos,
    sessionId,
    identity,
    { patientId: patient.id, consentGranted },
    opts,
  );
}

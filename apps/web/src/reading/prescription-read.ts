import { readCloudReadingConsent } from '@dawa/core';
import type { CloudPrescriptionResponse } from '@dawa/cloud-reading';
import {
  readPrescriptionInCloud,
  type CloudClientOptions,
  type CloudIdentity,
} from './cloud-client.js';

/**
 * Reads a prescription photo online **for a patient**, with the consent check bound to the ledger
 * (ADR-024 section 9): the patient's cloud-reading consent is read from the app's own database,
 * immediately before the photos are sent and again when the answer is back. There is no way to pass
 * a different check: the only parameters besides the photos are the licence identity, the patient,
 * and the transport options of `readPrescriptionInCloud` (address, timeout, fetch), none of which
 * can answer for the patient. Tests exercise this with mocks of the ledger and of `fetch`, and call
 * `readPrescriptionInCloud` directly (inside this folder) for the gate itself.
 */
export function readPrescriptionForPatient(
  photos: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  patient: { id: string; actorUserId: string | undefined },
  transport: CloudClientOptions = {},
): Promise<CloudPrescriptionResponse> {
  return readPrescriptionInCloud(
    photos,
    sessionId,
    identity,
    {
      patientId: patient.id,
      consentGranted: async (patientId: string): Promise<boolean> => {
        // Loaded here, so the reading module itself does not pull the database in until it is used.
        const { getAppLedger } = await import('../db/client.js');
        const { db } = await getAppLedger();
        return readCloudReadingConsent(db, patient.actorUserId, patientId);
      },
    },
    transport,
  );
}

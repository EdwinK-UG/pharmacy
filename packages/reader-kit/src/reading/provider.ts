import type { ReadingMode } from '@dawa/core';
import type { CloudIdentity } from './cloud-client.js';

/**
 * App-supplied bridge for licence/device identity and effective reading mode (ADR-036 §1.1).
 * `apps/web` implements this from DawaTill's SQLite ledger; `apps/invoice-reader` implements
 * it from local IndexedDB.
 */
export interface ReaderIdentityProvider {
  loadCloudIdentity(): Promise<CloudIdentity | null>;
  currentReadingMode(): Promise<ReadingMode>;
}

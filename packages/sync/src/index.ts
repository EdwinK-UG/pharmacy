export interface SyncOpEnvelope {
  id: string;
  hlc: string;
  type: string;
  payload: unknown;
}

/**
 * An op together with everything its hash chain needs (PLAN §3.4 `Op`). Transports that carry
 * ops between devices or to a backup (`gdrive`) require this form so the receiver can verify the
 * per-device chain; the bare envelope is enough for transports that do not (`local`).
 */
export interface ChainedSyncOp extends SyncOpEnvelope {
  tenantId: string;
  branchId: string;
  deviceId: string;
  seq: number;
  actorUserId: string;
  approverUserId?: string | null;
  schemaVersion: number;
  prevHash: string;
  hash: string;
}

export function isChainedSyncOp(op: SyncOpEnvelope): op is ChainedSyncOp {
  const o = op as Partial<ChainedSyncOp>;
  return (
    typeof o.deviceId === 'string' &&
    typeof o.seq === 'number' &&
    typeof o.prevHash === 'string' &&
    typeof o.hash === 'string' &&
    typeof o.tenantId === 'string' &&
    typeof o.branchId === 'string' &&
    typeof o.actorUserId === 'string' &&
    typeof o.schemaVersion === 'number'
  );
}

/** Pluggable sync transport interface (PLAN §3.4). */
export interface SyncTransport {
  readonly kind: 'local' | 'file' | 'gdrive' | 'lan-hub' | 'cloud';
  push(ops: SyncOpEnvelope[]): Promise<{ acceptedUpTo: string }>;
  pull(cursor: string | null): AsyncIterable<{ ops: SyncOpEnvelope[]; cursor: string }>;
  putBlob?(key: string, data: Uint8Array): Promise<void>;
  getBlob?(key: string): Promise<Uint8Array>;
}

export * from './cloud/protocol.js';
export {
  SyncCryptoError,
  SYNC_KEY_BYTES,
  deriveSyncKeys,
  deviceKeysFrom,
  newSyncKey,
  open as openEnvelope,
  openBatch,
  openBlob,
  sealBatch,
  sealBlob,
  sealSegment,
  scrubbedOffsets,
  type Attestation,
  type BatchPlaintext,
  type DeviceKeyLookup,
  type DeviceProofSigner,
  type OpenedBlob,
  type ScrubbedCheck,
  type SyncCryptoErrorCode,
  type SyncKeys,
} from './cloud/crypto.js';
export {
  CloudSyncTransport,
  POLL_IDLE_MS,
  relayIdOf,
  SyncBatchError,
  asOpRelay,
  SyncHttpError,
  createCloudTransport,
  fetchLicenceForDevice,
  memoryStateStore,
  type CloudInit,
  type CloudTransportOptions,
  type CloudOpRelay,
  type PullOptions,
  type PullPage,
  type PushResult,
  type Beacon,
  type HeadFinding,
  type RelayPushResult,
  type SyncStateStore,
  type WebSocketLike,
} from './cloud/transport.js';

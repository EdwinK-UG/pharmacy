import type { SyncBlock } from './engine.js';
import type { RelayPushResult } from './cloud/transport.js';
export {
  COMPACTION_LOCK,
  CompactionRunningError,
  SpoolFullError,
  memoryPartSpool,
  opfsOrMemorySpool,
  opfsPartSpool,
  singleFlight,
  sweepOpfsSpool,
  type PartSpool,
} from './cloud/spool.js';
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

/**
 * A relay: a store-and-forward service every device of a pharmacy pushes its own chain to and
 * pulls everyone's ops from, in one total order (ADR-025). The cloud Durable Object and the LAN
 * hub implement it. The order is the order ops were accepted, which keeps causality: a device
 * pushes an op only after it pulled whatever that op depends on.
 */
export interface OpRelay {
  readonly kind: SyncTransport['kind'];
  /**
   * Which log this is (the cloud transport's 32-hex id from origin, licence and key id; a hub's
   * id): a cursor is a position in one log, so this device's position is kept per relay id.
   */
  readonly relayId: string;
  /**
   * Ops per page to ask for while catching up (a join, or the page before said `more`), when the
   * relay says where each batch ends (`parts`) so a big page is applied in small steps (R2-P3).
   * Left out: always the engine's `pageSize`.
   */
  readonly catchUpPageSize?: number;
  /**
   * Appends this device's ops (consecutive seqs of its own chain). `acceptedSeq` is the highest
   * seq of this device the relay now holds; it may take fewer than sent (a size cap). Branch on
   * `conflict` only: `fork` when the relay holds a different op at a position sent, `gap` when it
   * holds less of the chain than the first op sent continues (it lost data): send again from
   * `acceptedSeq + 1`.
   */
  push(deviceId: string, ops: readonly ChainedSyncOp[]): Promise<RelayPushResult>;
  /**
   * Other devices' ops after `cursor` (null: from the start), about `limit`, in relay order. The
   * caller's own ops are left out, except those after `includeOwnAfterSeq` when it is given (a
   * reinstalled or restored device getting its own chain back). Cursors are opaque. `reset`: the
   * cursor belonged to an older log (the relay was compacted or rebuilt), so this page starts
   * again from the beginning; ingesting it again is harmless.
   */
  pull(
    cursor: string | null,
    limit: number,
    options?: { includeOwnAfterSeq?: number; deferredHistory?: Set<string> },
  ): Promise<RelayPullResult>;
}

export interface RelayPullResult {
  ops: ChainedSyncOp[];
  cursor: string;
  more: boolean;
  reset?: true;
  /** Apply the entire verified page with its cursor, or keep it all for the next pull. */
  atomic?: true;
  historyIssue?: SyncBlock;
  /** Earliest position to keep while proceeding past an incomplete history in this round. */
  checkpoint?: string;
  /**
   * Where each of the page's batches ends, in order: once its `ops` (the next ones in `ops`) are
   * applied, the position may move to its `cursor` (R2-P3). Lets a big page be applied a batch or
   * so at a time. A relay that leaves it out is applied whole.
   */
  parts?: Array<{ cursor: string; ops: number }>;
}

export {
  HISTORY_DOWNLOAD_KEY,
  MAX_AHEAD_MS,
  SyncEngine,
  SyncRoundTimeoutError,
  summariseRemoteOps,
  type HistoryDownload,
  type RemoteOpsSummary,
  type SyncBlock,
  type SyncBlockReason,
  type SyncEngineOptions,
  type ProxiedPushReport,
  type SyncPosition,
  type SyncReport,
} from './engine.js';
export { MemoryRelay } from './memory-relay.js';

export * from './cloud/protocol.js';
export {
  BatchTooLargeError,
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
  sealFitting,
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
  ClockSkewError,
  CompactionTooSlowError,
  RekeyRefusedError,
  POLL_IDLE_MS,
  POLL_QUIET_AFTER_MS,
  POLL_QUIET_MS,
  relayIdOf,
  SyncBatchError,
  LanDeviceRefusedError,
  asOpRelay,
  SyncHttpError,
  createCloudTransport,
  checkPairingClaim,
  fetchLicenceForDevice,
  KEY_REMOVALS_STATE,
  MAX_INHERITED_REMOVALS,
  memoryStateStore,
  type CloudInit,
  type CloudTransportOptions,
  type CloudOpRelay,
  type PullOptions,
  type PullPage,
  type PairingStatus,
  type PushResult,
  type Beacon,
  type HeadFinding,
  type RelayPushResult,
  type SyncStateStore,
  type WebSocketLike,
} from './cloud/transport.js';
export {
  MAX_RELAY_CLOCK_OFFSET_MS,
  MAX_REKEY_BYTES,
  MAX_REKEY_CHAIN,
  REKEY_MAX_AGE_MS,
  REKEY_MAX_AHEAD_MS,
  REKEY_PURPOSE,
  buildRekey,
  openRekey,
  rekeyRecipients,
  verifyRekey,
  verifyRekeyChain,
  type KeyAgreement,
  type RekeyChainCheck,
  type RekeyBody,
  type RekeyCheck,
  type RekeyMessage,
  type RekeyRecipient,
  type RekeyRefusal,
  type RemovedCheck,
} from './cloud/rekey.js';
export {
  LAN_HUB_LIMITS,
  LAN_NOTICES_PATH,
  LAN_PROOF_PURPOSE,
  LanHub,
  lanBaseUrl,
  lanRequestBinding,
  memoryHubStore,
  memoryMarks,
  type LanHubLimits,
  type LanHubMarks,
  type LanHubOptions,
  type LanHubStore,
} from './lan/hub.js';
export {
  ChannelClosedError,
  Inbox,
  FRAME_DATA,
  MAX_IN_FLIGHT,
  MAX_ANSWER_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_REQUEST_BYTES,
  channelFetch,
  channelPair,
  serveChannel,
  type ChannelClient,
  type MessageChannelLike,
} from './lan/channel.js';
export {
  LAN_LINK_PURPOSE,
  checkLanLink,
  connectHub,
  hubAnswerSdp,
  lanFetch,
  lanLink,
  parseLanLink,
  validLanRecord,
  signLanLink,
  type LanConnection,
  type LanHubRecord,
  type PeerConnectionCtor,
} from './lan/webrtc.js';
export {
  createLanTransport,
  headsAgainstLedger,
  LAN_ENGINE_OPTIONS,
  lanOpRelay,
  newerServedLicence,
  LanRemovalNotTakenError,
  lanRelayId,
  presentNotices,
  type HeadMismatch,
  type LanTransportInput,
} from './lan/transport.js';
export { servePeers, type PeerEvent, type PeerLink, type PeerServer } from './lan/peers.js';
export { bufferedHubStore, memoryKvBackend, type KvBackend } from './lan/kv-store.js';
export { LAN_PROXY_PREFIX, type CloudProxyOptions } from './lan/proxy.js';
export { NotProxiedError, lanProxyFetch } from './lan/proxy-client.js';
export {
  ERASE_COMPACTION_KEY,
  ERASE_COMPACT_ATTEMPTS_PER_DAY,
  ERASE_COMPACT_DEBOUNCE_MS,
  ERASE_COMPACT_FALLBACK_MS,
  ERASE_COMPACT_RETRY_MS,
  erasureCompacted,
  erasureCompactionDue,
  erasureCompactionFailed,
  erasureCompactionStarted,
  compactWithLedgerScrub,
  ledgerScrub,
  newestErasure,
  rekeyWithLedgerScrub,
  type ErasureCompactionContext,
} from './erasure-compaction.js';

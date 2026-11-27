export { canonicalJson } from './canonical.js';
export { CommandBus, type CommandContext, type LedgerCommand } from './command-bus.js';
export {
  checkBatchSellable,
  SafetyBlockError,
  selectFefoBatches,
  toKampalaIsoDate,
  type BatchCandidate,
  type BatchStatus,
  type FefoAllocation,
  type FefoSelectionResult,
  type UnsellableBatchReason,
} from './fefo.js';
export {
  computeOpHash,
  GENESIS_HASH,
  sha256Hex,
  verifyHashChain,
  type ChainedOp,
  type DeviceChainHead,
  type HashChainError,
  type OpHashInput,
} from './hash-chain.js';
export { compareHlc, formatHlc, HlcClock, parseHlc, type ParsedHlc } from './hlc.js';
export {
  addUgx,
  formatUgx,
  mulUgx,
  percentBpsUgx,
  roundUgx,
  subUgx,
  sumUgx,
  ugx,
  ZERO_UGX,
  type Ugx,
  type UgxRoundingStep,
} from './money.js';
export {
  BatchReceivedPayloadSchema,
  BatchStatusChangedPayloadSchema,
  BatchStatusSchema,
  MovementTypeSchema,
  OP_PAYLOAD_SCHEMAS,
  PaymentMethodSchema,
  ProductUpsertedPayloadSchema,
  SaleCompletedPayloadSchema,
  SaleLinePayloadSchema,
  SalePaymentPayloadSchema,
  SaleRefundedPayloadSchema,
  StockMovedPayloadSchema,
  validateOpPayload,
  type LedgerOpPayloadMap,
  type LedgerOpType,
  type Op,
} from './ops.js';
export {
  applyOpToProjections,
  rebuildProjections,
  verifyLedgerIntegrity,
  type LedgerIntegrityReport,
} from './projections.js';
export { generateUlid, isValidUlid, ulidTimestamp } from './ulid.js';
export {
  assertUnitSplittable,
  baseQty,
  composeMixedUnits,
  costPerBaseUnitUgx,
  decomposeBaseUnits,
  positiveBaseQty,
  toBaseUnits,
  ZERO_BASE_QTY,
  type BaseQty,
  type ProductUnitLevel,
} from './units.js';

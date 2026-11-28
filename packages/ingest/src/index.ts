export { buildConsentedCaptureBundle } from './capture-kit.js';
export { clusterTokensIntoRows, reconstructInvoiceFromPositionedTokens } from './layout.js';
export {
  matchInvoiceLine,
  type LearnedSupplierAlias,
  type MatchableProduct,
  type ProductMatchCandidate,
  type ProductMatchResult,
} from './matcher.js';
export {
  batchNoKey,
  batchNosEqual,
  normalizeBatchNo,
  normalizeDescriptionKey,
  normalizeExpiry,
  normalizeInvoiceDate,
  normalizePack,
  normalizeStrength,
  normalizeUgx,
  type NormalizedPack,
} from './normalizers.js';
export {
  evaluateOcrTokenRecall,
  SYNTHETIC_UGANDA_INVOICE,
  type SyntheticInvoiceFixture,
  type SyntheticInvoiceLine,
} from './synthetic-invoice.js';
export {
  extractInvoiceFromTableRows,
  inferColumnMapping,
  parseCsvText,
  parseXlsxBuffer,
} from './tabular.js';
export type {
  CellConfidence,
  CellFieldName,
  CsvColumnMap,
  DataCaptureBundle,
  DraftInvoice,
  DraftInvoiceLine,
  ExtractionTier,
  Extractor,
  ImageOrPdf,
  PositionedTextToken,
} from './types.js';
export {
  suggestSellingPriceUgx,
  validateDraftGrn,
  type GrnValidationIssue,
  type GrnValidationResult,
  type ValidationCode,
  type ValidationSeverity,
} from './validator.js';

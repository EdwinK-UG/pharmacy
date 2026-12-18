export {
  createOcrClient,
  OCR_WORKER_FAILED,
  ocrClient,
  type OcrWorkerLike,
  type OcrWorkerRequest,
  type OcrWorkerResponse,
} from './ocr/ocr-client.js';
export {
  getLastAllowance,
  getSessionChoice,
  resetReadingChoice,
  setLastAllowance,
  setSessionChoice,
  statusLabel,
  useReadingChoiceState,
} from './reading/choice.js';
export {
  cloudReaderBaseUrl,
  configureCloudReader,
  readInvoiceInCloud,
  readPackInCloud,
  readPrescriptionInCloud,
  resetCloudReaderConfig,
  type CloudClientOptions,
  type CloudIdentity,
  type CloudReaderConfig,
  type PrescriptionReadGate,
} from './reading/cloud-client.js';
export {
  effectiveReadingMode,
  getDeviceCloudProvider,
  getDeviceReadingOverride,
  markReadingNoticeSeen,
  READING_DEVICE_KEY,
  READING_NOTICE_KEY,
  READING_PROVIDER_KEY,
  readingNoticeSeen,
  setDeviceCloudProvider,
  setDeviceReadingOverride,
} from './reading/mode.js';
export {
  CloudReadError,
  fallbackMessage,
  readWithPolicy,
  type CloudFailure,
  type ReadOutcome,
  type ReadPlan,
  type ReadPrompts,
} from './reading/policy.js';
export type { ReaderIdentityProvider } from './reading/provider.js';
export { resizeToJpeg } from './reading/resize.js';
export { newReadSessionId } from './reading/session-id.js';
export {
  extractInvoiceFromImageFile,
  rereadPhotoPages,
  type PhotoExtraction,
  type PhotoExtractionOptions,
} from './receiving/ocr-extractor.js';
export {
  READER_FLAGS_STORAGE_KEY,
  resolveOcrMaxSide,
  resolveReaderFlags,
} from './receiving/reader-flags.js';

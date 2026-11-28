/**
 * The two PP-OCRv6 tiny ONNX models (Apache-2.0) and their pinned SHA-256 sums (ADR-004).
 * Shared by `prepare-ocr-assets.mjs` (build time download) and `mirror-ocr-models.mjs` (the
 * one-off upload to a GitHub Release). Changing a sum here means changing the model: review it.
 */
export const RELEASE_TAG = 'ocr-models-v1';
export const DEFAULT_RELEASE_REPO = 'EdwinK-UG/pharmacy';
const CDN_BASE =
  'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0';

export const PINNED_MODELS = [
  {
    filename: 'PP-OCRv6_tiny_det_onnx_infer.tar',
    cdnUrl: `${CDN_BASE}/PP-OCRv6_tiny_det_onnx_infer.tar`,
    sha256: 'ff6ab415b0a6e0c488550f2fb5d5046f1719848df220b2dc21b56402a65bc05d',
  },
  {
    filename: 'PP-OCRv6_tiny_rec_onnx_infer.tar',
    cdnUrl: `${CDN_BASE}/PP-OCRv6_tiny_rec_onnx_infer.tar`,
    sha256: '1e13b22717b1edd89d4cde4fda272b6c17d5b505c97c2baea99da1a3a2d54b29',
  },
];

import { evaluateOcrTokenRecall, SYNTHETIC_UGANDA_INVOICE } from '@dawa/ingest';
import { PaddleOCR } from '@paddleocr/paddleocr-js';

let ocrInstance: Awaited<ReturnType<typeof PaddleOCR.create>> | null = null;

export interface OcrInitResult {
  initMs: number;
  backend: string;
  detModel: string;
  recModel: string;
}

export interface OcrPredictResult {
  predictMs: number;
  itemCount: number;
  recognizedTexts: string[];
  foundTokens: string[];
  missingTokens: string[];
  recall: number;
}

/**
 * Renders the synthetic Ugandan wholesale pharmacy invoice onto a high-contrast PNG Blob.
 */
export async function renderSyntheticInvoiceBlob(): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 1100;
  canvas.height = 680;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#111111';

  const inv = SYNTHETIC_UGANDA_INVOICE;
  ctx.font = 'bold 28px monospace';
  ctx.fillText(inv.supplierName, 40, 56);

  ctx.font = '20px monospace';
  ctx.fillText(`INVOICE NO: ${inv.invoiceNo}`, 40, 96);
  ctx.fillText(`DATE: ${inv.invoiceDate}`, 620, 96);

  // Header divider
  ctx.fillRect(40, 120, 1020, 2);
  ctx.font = 'bold 18px monospace';
  ctx.fillText('ITEM DESCRIPTION', 40, 152);
  ctx.fillText('PACK', 390, 152);
  ctx.fillText('BATCH', 485, 152);
  ctx.fillText('EXPIRY', 610, 152);
  ctx.fillText('QTY', 735, 152);
  ctx.fillText('COST', 810, 152);
  ctx.fillText('AMOUNT', 930, 152);
  ctx.fillRect(40, 166, 1020, 2);

  ctx.font = '18px monospace';
  let y = 212;
  for (const line of inv.lines) {
    ctx.fillText(line.description, 40, y);
    ctx.fillText(line.pack, 390, y);
    ctx.fillText(line.batchNo, 485, y);
    ctx.fillText(line.expiry, 610, y);
    ctx.fillText(String(line.qty), 735, y);
    ctx.fillText(line.unitCostUgx.toLocaleString('en-US'), 810, y);
    ctx.fillText(line.amountUgx.toLocaleString('en-US'), 930, y);
    y += 64;
  }

  ctx.fillRect(40, y - 18, 1020, 2);
  ctx.font = 'bold 22px monospace';
  ctx.fillText(`TOTAL UGX: ${inv.totalUgx.toLocaleString('en-US')}`, 720, y + 26);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) reject(new Error('Failed to encode synthetic invoice PNG'));
      else resolve(blob);
    }, 'image/png');
  });
}

export const LOCAL_OCR_ASSETS = {
  detModel: 'PP-OCRv6_tiny_det',
  recModel: 'PP-OCRv6_tiny_rec',
  detUrl: '/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar',
  recUrl: '/ocr-models/PP-OCRv6_tiny_rec_onnx_infer.tar',
  wasmPaths: '/ort/',
} as const;

export async function initPaddleOcrSpike(options?: {
  detUrl?: string;
  recUrl?: string;
  wasmPaths?: string;
}): Promise<OcrInitResult> {
  const detModel = LOCAL_OCR_ASSETS.detModel;
  const recModel = LOCAL_OCR_ASSETS.recModel;
  const t0 = performance.now();

  ocrInstance = await PaddleOCR.create({
    textDetectionModelName: detModel,
    textRecognitionModelName: recModel,
    textDetectionModelAsset: { url: options?.detUrl ?? LOCAL_OCR_ASSETS.detUrl },
    textRecognitionModelAsset: { url: options?.recUrl ?? LOCAL_OCR_ASSETS.recUrl },
    ortOptions: {
      backend: 'wasm',
      wasmPaths: options?.wasmPaths ?? LOCAL_OCR_ASSETS.wasmPaths,
    },
  });

  const initMs = performance.now() - t0;
  return {
    initMs,
    backend: 'wasm',
    detModel,
    recModel,
  };
}

export async function runPaddleOcrPredictSpike(): Promise<OcrPredictResult> {
  if (!ocrInstance) {
    throw new Error('PaddleOCR not initialized — call initPaddleOcrSpike() first');
  }
  const blob = await renderSyntheticInvoiceBlob();
  const t0 = performance.now();
  const results = await ocrInstance.predict(blob);
  const predictMs = performance.now() - t0;

  const first = results[0];
  const recognizedTexts = first ? first.items.map((item) => item.text) : [];
  const evalRes = evaluateOcrTokenRecall(
    recognizedTexts,
    SYNTHETIC_UGANDA_INVOICE.expectedKeyTokens,
  );

  return {
    predictMs,
    itemCount: recognizedTexts.length,
    recognizedTexts,
    foundTokens: evalRes.found,
    missingTokens: evalRes.missing,
    recall: evalRes.recall,
  };
}

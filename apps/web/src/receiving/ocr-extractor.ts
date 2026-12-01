import {
  reconstructInvoiceFromPositionedTokens,
  type CellConfidence,
  type DraftInvoice,
  type PositionedTextToken,
} from '@dawa/ingest';

interface PaddleOcrBoxItem {
  text?: string;
  confidence?: number;
  score?: number;
  poly?: Array<[number, number] | number[]>;
  box?: Array<[number, number] | number[]>;
}

let cachedOcr: {
  predict: (input: Blob) => Promise<Array<{ items: PaddleOcrBoxItem[] }>>;
} | null = null;

/**
 * T1 On-Device PaddleOCR Photo Assistant (PLAN §5.2, ADR-004):
 * Lazy-loads PP-OCRv6_tiny ONNX models from our own local origin (/ocr-models/, /ort/)
 * with zero third-party network calls, and reconstructs draft invoice lines + cell confidences.
 */
export async function extractInvoiceFromImageFile(
  file: File,
): Promise<DraftInvoice & { confidences: CellConfidence[] }> {
  if (!cachedOcr) {
    const { PaddleOCR } = await import('@paddleocr/paddleocr-js');
    cachedOcr = (await PaddleOCR.create({
      textDetectionModelName: 'PP-OCRv6_tiny_det',
      textRecognitionModelName: 'PP-OCRv6_tiny_rec',
      textDetectionModelAsset: { url: '/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar' },
      textRecognitionModelAsset: { url: '/ocr-models/PP-OCRv6_tiny_rec_onnx_infer.tar' },
      ortOptions: {
        backend: 'wasm',
        wasmPaths: '/ort/',
      },
    })) as unknown as NonNullable<typeof cachedOcr>;
  }

  const results = await cachedOcr.predict(file);
  const items = results[0]?.items ?? [];

  const tokens: PositionedTextToken[] = [];
  for (const item of items) {
    const text = (item.text ?? '').trim();
    if (!text) continue;
    const pts = item.poly ?? item.box ?? [];
    let minX = 0;
    let maxX = 40;
    let minY = 0;
    let maxY = 14;
    if (pts.length > 0) {
      const xs = pts.map((p) => p[0] ?? 0);
      const ys = pts.map((p) => p[1] ?? 0);
      minX = Math.min(...xs);
      maxX = Math.max(...xs);
      minY = Math.min(...ys);
      maxY = Math.max(...ys);
    }
    tokens.push({
      text,
      x: minX,
      y: minY,
      width: Math.max(10, maxX - minX),
      height: Math.max(10, maxY - minY),
      confidence: item.confidence ?? item.score ?? 0.85,
    });
  }

  return reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR');
}

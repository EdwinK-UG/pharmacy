import {
  reconstructInvoiceFromPositionedTokens,
  type CellConfidence,
  type DraftInvoice,
  type PositionedTextToken,
} from '@dawa/ingest';

/**
 * T0 Digital PDF Extractor (PLAN §5.2): reads the embedded text layer with (x, y) coordinates
 * using locally bundled pdfjs-dist (zero external network calls) and reconstructs the invoice table.
 */
export async function extractInvoiceFromPdfFile(
  file: File,
): Promise<DraftInvoice & { confidences: CellConfidence[] }> {
  const [pdfjs, workerUrlMod] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrlMod.default;

  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;

  const allTokens: PositionedTextToken[] = [];
  let yOffset = 0;

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();

    for (const item of textContent.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const tx = item.transform;
      const x = typeof tx[4] === 'number' ? tx[4] : 0;
      const pdfY = typeof tx[5] === 'number' ? tx[5] : 0;
      const y = yOffset + (viewport.height - pdfY);
      allTokens.push({
        text: item.str.trim(),
        x,
        y,
        width: typeof item.width === 'number' ? item.width : 40,
        height: typeof item.height === 'number' && item.height > 0 ? item.height : 12,
        confidence: 1,
      });
    }
    yOffset += viewport.height + 40;
  }

  return reconstructInvoiceFromPositionedTokens(allTokens, 'T0_PDF');
}

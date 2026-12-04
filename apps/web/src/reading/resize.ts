import { CloudReadError } from './policy.js';

/**
 * Scales a photo to a JPEG with the given long edge before upload (about 1280 px for packs, 1600
 * px for invoices): a phone photo is 3-8 MB, which is too much to send on mobile data. Never
 * enlarges. Throws `CloudReadError('bad_image')` for a file the browser cannot decode.
 */
export async function resizeToJpeg(blob: Blob, longEdge: number, quality = 0.85): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new CloudReadError('bad_image', 'The picture could not be opened');
  }
  try {
    const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new CloudReadError('bad_image', 'The picture could not be drawn');
      ctx.drawImage(bitmap, 0, 0, w, h);
      return await canvas.convertToBlob({ type: 'image/jpeg', quality });
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new CloudReadError('bad_image', 'The picture could not be drawn');
    ctx.drawImage(bitmap, 0, 0, w, h);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new CloudReadError('bad_image', 'No picture produced'))),
        'image/jpeg',
        quality,
      );
    });
  } finally {
    bitmap.close();
  }
}

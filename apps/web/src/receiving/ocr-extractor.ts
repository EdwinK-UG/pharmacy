import { extractInvoiceFromImageFile as readPhoto } from '@dawa/reader-kit';
import { oldPhoneProblem } from '../ui/old-phone.js';

export {
  rereadPhotoPages,
  type PhotoExtraction,
  type PhotoExtractionOptions,
} from '@dawa/reader-kit';

export const extractInvoiceFromImageFile: typeof readPhoto = async (...photo) => {
  const problem = oldPhoneProblem(
    'read a photo of an invoice offline',
    'use the PDF of the invoice, or type the lines',
  );
  if (problem) throw new Error(problem);
  return readPhoto(...photo);
};

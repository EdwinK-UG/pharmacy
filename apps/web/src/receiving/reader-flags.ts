import {
  DEFAULT_READER_FLAGS,
  parseOcrMaxSide,
  parseReaderFlags,
  type ReaderFlags,
} from '@dawa/ingest';

export const READER_FLAGS_STORAGE_KEY = 'dawa.reader.flags';

/**
 * Which reader improvements are on. The defaults are `DEFAULT_READER_FLAGS`; a technician can
 * override them for this browser with `localStorage['dawa.reader.flags']`, for example `all`,
 * `none` or `+blue-ink,+deskew` (see docs/READER_EVAL.md), without a new build.
 */
export function resolveReaderFlags(): ReaderFlags {
  try {
    const raw = globalThis.localStorage?.getItem(READER_FLAGS_STORAGE_KEY);
    return raw ? parseReaderFlags(raw) : { ...DEFAULT_READER_FLAGS };
  } catch {
    return { ...DEFAULT_READER_FLAGS };
  }
}

/**
 * The OCR picture size override from the same setting (`ocr-max-side=3000`), or undefined for the
 * built-in default (2200 px). A pilot PC whose dense invoices read better larger can set it
 * without a release.
 */
export function resolveOcrMaxSide(): number | undefined {
  try {
    return parseOcrMaxSide(globalThis.localStorage?.getItem(READER_FLAGS_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

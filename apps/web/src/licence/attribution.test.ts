import { describe, expect, it } from 'vitest';
import type { LicenceStatus } from '@dawa/licensing';
import { receiptOptionsFor } from '../print/documents.js';
import { DEFAULT_PRINT_SETTINGS } from '../print/print-settings.js';
import { attributionVisible } from './store.js';

const status = (showAttribution: boolean) => ({ showAttribution }) as LicenceStatus;

describe('"Powered by DawaTill" (Q14)', () => {
  it('shows by default, with no licence, and when the licence says true', () => {
    expect(attributionVisible(null, false)).toBe(true);
    expect(attributionVisible(status(true), false)).toBe(true);
  });
  it('is hidden only by a licence that says false, and never in a test or demo build', () => {
    expect(attributionVisible(status(false), false)).toBe(false);
    expect(attributionVisible(status(false), true)).toBe(true);
  });
  it('the receipt option follows the same decision', () => {
    expect(receiptOptionsFor(DEFAULT_PRINT_SETTINGS, false)).toMatchObject({ poweredBy: false });
    expect(receiptOptionsFor(DEFAULT_PRINT_SETTINGS)).not.toHaveProperty('poweredBy');
  });
});

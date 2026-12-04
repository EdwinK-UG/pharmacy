import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExpiryBanner } from './ExpiryBanner.js';
import type { ExpiryBannerHandle } from './useExpiryBanner.js';

const render = (expiry: ExpiryBannerHandle, compact: boolean) =>
  renderToStaticMarkup(
    <ExpiryBanner expiry={expiry} compact={compact} onReview={() => undefined} />,
  );
const noop = () => Promise.resolve();

describe('the Sell banner slot at start-up', () => {
  it('holds its height on Sell until the first read has finished', () => {
    const html = render({ state: null, error: null, refresh: noop }, true);
    expect(html).toContain('expiry-banner-slot');
  });

  it('takes no room on other screens while loading', () => {
    expect(render({ state: null, error: null, refresh: noop }, false)).toBe('');
  });

  it('gives the room back once the first read says there is nothing to show', () => {
    const empty = {
      asOfDateIso: '2026-12-04',
      batches: [],
      counts: { expired: 0, urgent: 0, soon: 0, watch: 0 },
      pending: { expired: 0, urgent: 0, soon: 0, watch: 0 },
      topPending: null,
    };
    expect(render({ state: empty, error: null, refresh: noop }, true)).toBe('');
  });

  it('does not hold the room if the read failed', () => {
    expect(render({ state: null, error: 'boom', refresh: noop }, true)).toBe('');
  });
});

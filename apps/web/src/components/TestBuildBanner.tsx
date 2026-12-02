import { TEST_STAMP } from '@dawa/licensing';
import { DemoBanner } from './DemoBanner.js';

/**
 * The persistent TEST BUILD strip of staging and preview builds (ADR-016). It is rendered ONLY when
 * `__DAWA_TEST_MODE__` is true, so a production page never contains it. It is a slim, sticky strip
 * in the normal page flow (it prints, so a screenshot or a printed screen is also marked), it stays
 * on every screen including sign-in and activation, and nothing on the page can hide it.
 * Receipts, labels, invoices, reports and exports carry their own TEST stamp (test-build.ts).
 */
export function TestBuildBanner() {
  if (!__DAWA_TEST_MODE__) return null;
  // The public demo has its own, calmer strip (DemoBanner); staging and previews keep this red one.
  if (__DAWA_DEMO__) return <DemoBanner />;
  return (
    <div
      role="status"
      data-testid="test-build-banner"
      data-env={__DAWA_BUILD_ENV__}
      className="ds-test-strip"
    >
      <span>TEST BUILD</span>
      <span aria-hidden="true">&middot;</span>
      <span>{TEST_STAMP}</span>
      <span aria-hidden="true" className="ds-hide-phone">
        &middot;
      </span>
      <span className="ds-test-note ds-hide-tablet">Practice data only</span>
      {__DAWA_BUILD_LABEL__ && (
        <span
          data-testid="test-build-label"
          className="ds-test-note ds-hide-tablet font-mono opacity-80"
        >
          {__DAWA_BUILD_LABEL__}
        </span>
      )}
    </div>
  );
}

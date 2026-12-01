import { TEST_STAMP } from '@dawa/licensing';

/**
 * The persistent "TEST BUILD" banner of staging and preview builds (ADR-016). It is rendered ONLY
 * when `__DAWA_TEST_MODE__` is true, so a production page never contains it. It is part of the
 * normal page flow and prints, so a screenshot or a printed screen is also marked.
 */
export function TestBuildBanner() {
  if (!__DAWA_TEST_MODE__) return null;
  return (
    <div
      role="status"
      data-testid="test-build-banner"
      data-env={__DAWA_BUILD_ENV__}
      className="sticky top-0 z-50 flex flex-wrap items-center justify-center gap-x-3 bg-red-700 px-4 py-1.5 text-center text-xs font-semibold tracking-wide text-white"
    >
      <span>TEST BUILD</span>
      <span aria-hidden="true">&middot;</span>
      <span>{TEST_STAMP}</span>
      <span aria-hidden="true">&middot;</span>
      <span className="font-normal opacity-90">
        Practice data only. Do not use for real customers.
      </span>
      {__DAWA_BUILD_LABEL__ && (
        <span data-testid="test-build-label" className="font-mono font-normal opacity-80">
          {__DAWA_BUILD_LABEL__}
        </span>
      )}
    </div>
  );
}

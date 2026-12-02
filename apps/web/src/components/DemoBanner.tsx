import { DEMO_STAMP } from '@dawa/licensing';
import { requestDemoReset } from '../demo/reset.js';

/**
 * The strip of the public DEMO build (S2): calm, but on every screen, sign-in and activation
 * included, and nothing on the page can hide it. Rendered only when `__DAWA_DEMO__` is true.
 * Receipts, labels, invoices, reports and exports carry the DEMO stamp (test-build.ts).
 */
export function DemoBanner() {
  if (!__DAWA_DEMO__) return null;
  return (
    <div
      role="status"
      data-testid="demo-banner"
      data-env={__DAWA_BUILD_ENV__}
      className="ds-test-strip ds-demo-strip"
    >
      <span>DEMO</span>
      <span aria-hidden="true">&middot;</span>
      <span>Sample data, not for real use</span>
      <span className="ds-test-note ds-hide-tablet">{DEMO_STAMP}</span>
      <button
        type="button"
        data-testid="demo-reset"
        className="ds-demo-reset"
        onClick={() => {
          if (
            window.confirm(
              'Reset the demo? Everything you entered here is erased and the sample data starts again. Your data never leaves this browser.',
            )
          ) {
            requestDemoReset();
          }
        }}
      >
        Reset demo
      </button>
    </div>
  );
}

import { Component, type ReactNode } from 'react';

/**
 * Catches a screen that could not load (PERF1). Screens other than Sell are fetched the first time
 * they are opened; if that fetch fails (the cache was cleared, an antivirus blocked a file, a new
 * version landed mid-session) React would unmount the whole page. This shows a plain message instead,
 * with a way back to Sell and one to reload. It also catches an error thrown while the screen draws,
 * so one broken screen never blanks the till.
 */
export class ScreenBoundary extends Component<
  { children: ReactNode; onBack: () => void },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        role="alert"
        data-testid="screen-failed"
        className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"
      >
        <p className="font-semibold">This screen could not open.</p>
        <p>Your sales and stock are safe. Go back to Sell, or reload the page and try again.</p>
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded-lg border border-red-300 bg-white px-3 py-1.5 font-medium"
            onClick={() => {
              this.setState({ failed: false });
              this.props.onBack();
            }}
          >
            Back to Sell
          </button>
          <button
            type="button"
            className="rounded-lg border border-red-300 bg-white px-3 py-1.5 font-medium"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

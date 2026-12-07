/** The screens of "Set up as a new device" (fresh-start.ts) shown at start, before the app. */
import { Button } from '../ui/components.js';
import { setAwaitingJoin } from './fresh-start.js';

/**
 * The wiped device waits for the pharmacy's code. Scanning it with the camera opens DawaTill with
 * the join, and the usual join goes on. Nothing has been opened yet, so choosing "Use this device on
 * its own" simply starts a normal first run.
 */
export function AwaitJoin() {
  return (
    <div className="ds-fullscreen" data-testid="await-join-screen">
      <div className="ds-card mx-auto max-w-md space-y-3 p-6 text-sm text-fg-2">
        <h2 className="text-lg font-semibold text-fg-1">Scan the pharmacy&rsquo;s code</h2>
        <p>
          This device is cleared. On another device of the pharmacy, open{' '}
          <strong>Devices &amp; sync</strong> and press{' '}
          <strong>Add a phone or another computer</strong>, then scan the code with this
          device&rsquo;s camera.
        </p>
        <Button
          variant="ghost"
          data-testid="await-join-alone"
          onClick={() => {
            setAwaitingJoin(false);
            window.location.reload();
          }}
        >
          Use this device on its own
        </Button>
      </div>
    </div>
  );
}

/** The wipe could not finish (a file still held): nothing opens; the next start tries again. */
export function FreshStartStuck() {
  return (
    <div className="ds-fullscreen">
      <div className="ds-card mx-auto max-w-md space-y-3 p-6 text-sm text-fg-2">
        <h2 className="text-lg font-semibold text-fg-1">
          Setting up as a new device did not finish
        </h2>
        <p data-testid="fresh-start-stuck">
          Another DawaTill window or tab still has its data open. Close it, then try again.
        </p>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </div>
    </div>
  );
}

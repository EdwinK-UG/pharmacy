import { consumeLanLink } from './sync/lan/lan-link.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { lazy, Suspense } from 'react';
import { applyBrandTokens } from './brand/apply.js';
import { hostProblem } from './demo/host-guard.js';
import { runPendingDemoReset } from './demo/reset.js';
import { perfMark } from './perf-marks.js';
import { isTauriRuntime } from './pwa.js';
import { installStaleVersionRecovery } from './stale-version.js';
import { startOverPending } from './start-over/journal.js';
import { initAppearance } from './ui/appearance.js';
import { isPhoneCountMode, swapToCountManifest } from './phone-count/mode.js';
import { isPhoneLinkMode, swapToLinkManifest } from './phone-link/mode.js';
import {
  awaitingJoin,
  freshStartPending,
  nativeInvoke,
  runPendingFreshStart,
  setAwaitingJoin,
} from './sync/fresh-start.js';
import { isAndroidShell } from './android-shell.js';
import { getSecret, loadDeviceSecrets, flushDeviceSecrets } from './sync/device-secrets.js';
import {
  acceptJoinLink,
  joinLinkIncomplete,
  parseJoin,
  pendingJoin,
  eraseAndJoinPending,
  requestEraseAndJoin,
  setPendingJoin,
  takeEraseAndJoin,
  takeJoinLink,
} from './sync/sync-key.js';
import './index.css';

const PhoneCountApp = lazy(() =>
  import('./phone-count/PhoneCountApp.js').then((m) => ({ default: m.PhoneCountApp })),
);

const PhoneLinkApp = lazy(() =>
  import('./phone-link/PhoneLinkApp.js').then((m) => ({ default: m.PhoneLinkApp })),
);

perfMark('main');
// Before any lazily loaded code: a till still on an older version moves onto the new one (or says why not).
installStaleVersionRecovery();
applyBrandTokens(__DAWA_BRAND__);
// Theme and "Reduce effects" are set on <html> before the first render, so there is no flash.
initAppearance();
if (__DAWA_TEST_MODE__) document.documentElement.setAttribute('data-test-build', '');

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

/**
 * Start-up. First the host guard (a demo build never runs on the real addresses, a real build never
 * on the demo address). Then, in the demo, a "Reset demo" the visitor asked for is carried out BEFORE
 * anything opens the database. Only then does the app start.
 */
const blocked = hostProblem(__DAWA_DEMO__, window.location.hostname, isTauriRuntime());
if (blocked) {
  createRoot(rootEl).render(
    <main
      style={{
        maxWidth: '36rem',
        margin: '4rem auto',
        padding: '0 16px',
        fontFamily: 'sans-serif',
      }}
    >
      <h1>This page cannot run here</h1>
      <p data-testid="host-blocked">{blocked}</p>
    </main>,
  );
} else if (isPhoneCountMode(window.location.search)) {
  swapToCountManifest(document);
  // Counting-only mode (P1d). It is rendered INSTEAD of the app: no licence screen, no ledger, no
  // till. It has no code path to a sale, a receipt or a price. See phone-count/mode.ts.
  createRoot(rootEl).render(
    <StrictMode>
      <Suspense fallback={null}>
        <PhoneCountApp />
      </Suspense>
    </StrictMode>,
  );
} else if (isPhoneLinkMode(window.location.search)) {
  swapToLinkManifest(document);
  // Phone link mode (ADR-023). Rendered INSTEAD of the app: no licence screen, no ledger, no till.
  // The phone is only a camera and scanner for the PC that showed the QR code.
  createRoot(rootEl).render(
    <StrictMode>
      <Suspense fallback={null}>
        <PhoneLinkApp />
      </Suspense>
    </StrictMode>,
  );
} else {
  // A join code scanned on THIS start, kept aside in case a "Set up as a new device" wipe runs
  // below: the wipe clears local storage, and the join must survive it (and only this one: a join
  // left from before the wipe is not carried over).
  const scannedJoin = parseJoin(window.location.search, window.location.hash);
  // A join link whose secret part was lost on the way (some QR readers and browsers drop the `#...`
  // part): say so, before anything opens, rather than start as a device of its own.
  const incompleteJoin = joinLinkIncomplete(window.location.search, window.location.hash);
  if (incompleteJoin) window.history.replaceState(null, '', window.location.pathname || '/');
  // Opened from an "add a device" QR code (ADR-025 §6): take it out of the address bar before
  // anything else runs. It is kept below, once this device's keys are loaded.
  takeJoinLink(window.location, window.history);
  // Opened from the hub PC's QR code (ADR-027): keep where the hub is, out of the address bar.
  consumeLanLink(window.location, window.history);
  const start = async () => {
    // This device's keys, from the computer's credential store on the desktop, before anything
    // uses them (sync/device-secrets.ts).
    if ((await loadDeviceSecrets(nativeInvoke())) === 'unreadable') {
      const { KeysUnreadable } = await import('./sync/FreshStartScreens.js');
      createRoot(rootEl).render(<KeysUnreadable />);
      return;
    }
    if (isAndroidShell()) {
      document.documentElement.classList.add('android-shell');
      window.addEventListener(
        'dawa-store-failed',
        () => {
          // No further operations with a device identity that did not reach disk.
          const notice = document.createElement('dialog');
          notice.className = 'm-auto max-w-sm rounded-xl p-6';
          notice.textContent =
            'Android could not save the latest key change. Unlock the phone and reopen DawaTill before continuing.';
          const retry = document.createElement('button');
          retry.className = 'block mt-4 font-semibold';
          retry.textContent = 'Reopen DawaTill';
          retry.onclick = () => window.location.reload();
          notice.append(retry);
          notice.oncancel = (event) => event.preventDefault();
          document.body.append(notice);
          notice.showModal();
        },
        { once: true },
      );
    }
    // Checked against the pharmacy whose key this device already holds, now that it is loaded.
    if (scannedJoin) acceptJoinLink(scannedJoin);
    // This computer's own id, part of its fingerprint for the licence (licence/device.ts).
    const invoke = nativeInvoke();
    if (invoke) {
      const { loadMachineId } = await import('./licence/device.js');
      await loadMachineId(invoke);
    }
    if (startOverPending()) {
      const { runPendingStartOver, ResetDeclined } = await import('./start-over/start-over.js');
      try {
        await runPendingStartOver();
        window.location.reload();
      } catch (err) {
        const { StartOverStuck } = await import('./start-over/StartOverView.js');
        createRoot(rootEl).render(
          <StartOverStuck
            message={err instanceof Error ? err.message : String(err)}
            declined={err instanceof ResetDeclined && !startOverPending()}
          />,
        );
      }
      return;
    }
    void import('./start-over/start-over.js')
      .then(({ cleanStartOverOnStartup }) => cleanStartOverOnStartup())
      .catch((err: unknown) => console.warn('[dawa] start-over snapshot cleanup:', err));
    if (incompleteJoin) {
      const { IncompleteJoinLink } = await import('./sync/JoinLinkScreens.js');
      createRoot(rootEl).render(
        <StrictMode>
          <IncompleteJoinLink />
        </StrictMode>,
      );
      return;
    }
    // "Set up as a new device" (a removed or retired device, ADR-026): wipe everything this device
    // holds BEFORE anything opens the database. If it cannot finish, the note stays and NOTHING
    // opens: a database opened now could be a new empty one beside the old device's key, half of
    // each. This screen says what to do, and the next start tries again.
    if (freshStartPending()) {
      const { result, stuck } = await runPendingFreshStart();
      if (result === 'stuck') {
        console.warn('[dawa] set-up as a new device could not remove:', stuck);
        const { FreshStartStuck } = await import('./sync/FreshStartScreens.js');
        createRoot(rootEl).render(<FreshStartStuck />);
        return;
      }
      if (result === 'done') {
        // The wipe removed the profile marker. Reestablish it before creating a new identity.
        if (isAndroidShell() && (await loadDeviceSecrets(nativeInvoke())) !== 'ok') {
          const { KeysUnreadable } = await import('./sync/FreshStartScreens.js');
          createRoot(rootEl).render(<KeysUnreadable />);
          return;
        }
        if (scannedJoin) setPendingJoin(scannedJoin);
        // A browser joins by scanning the code (it opens the app with the join); the desktop app
        // has no such way in, so it goes to the usual first run.
        else if (!isTauriRuntime()) setAwaitingJoin(true);
      }
    }
    // A standalone first ledger seeds its own catalogue and cannot be joined later.
    // Existing phones (including phase 1 installs) resume their original ledger.
    if (
      isAndroidShell() &&
      !pendingJoin() &&
      (awaitingJoin() ||
        (!getSecret('dawa.device.key.v1') && !localStorage.getItem('dawa.deviceId')))
    ) {
      const { PhoneWelcome } = await import('./sync/PhoneJoin.js');
      createRoot(rootEl).render(<PhoneWelcome />);
      return;
    }
    // Wiped, and waiting for the pharmacy's code: nothing opens until it is scanned (a device that
    // started on its own could not join), unless the person chooses to use it on its own.
    if (awaitingJoin()) {
      if (pendingJoin()) {
        setAwaitingJoin(false);
      } else {
        const { AwaitJoin } = await import('./sync/FreshStartScreens.js');
        createRoot(rootEl).render(
          <StrictMode>
            <AwaitJoin />
          </StrictMode>,
        );
        return;
      }
    }
    // "Erase this device and join" (ADR-025 §6): carried out before anything opens the database,
    // then the same join goes on as on a new device.
    if (eraseAndJoinPending()) {
      const join = takeEraseAndJoin();
      const { wipeBrowserData } = await import('./demo/reset.js');
      const stuck = await wipeBrowserData();
      if (join) {
        if (stuck.length > 0) requestEraseAndJoin(join);
        else setPendingJoin(join);
      }
    }
    if (isAndroidShell()) {
      // Establish the phone identity before licence setup or the first sync.
      const { getDeviceKeys } = await import('./licence/device.js');
      getDeviceKeys();
      try {
        await flushDeviceSecrets();
      } catch {
        return; // The secure-storage failure dialog already offers a restart.
      }
    }
    // Open the database (its worker loads the SQLite WASM and the file on its own thread) while this
    // thread is still loading and compiling the app's code, instead of after it (PERF1). A demo
    // build must not: it may have to erase its data first (`runPendingDemoReset`). `getAppLedger` is
    // one shared promise, so the app's own first call simply joins this one; if it fails, the app's
    // call tries again and shows the error.
    // (Not on the E2E spike page, which opens its own database files and must not meet this one.)
    const spikePage = __DAWA_ENABLE_SPIKES__ && window.location.search.includes('spike=1');
    if (!__DAWA_DEMO__ && !spikePage) {
      void import('./db/client.js').then((m) => m.getAppLedger()).catch(() => undefined);
    }
    const { App } = await import('./App.js');
    perfMark('app-loaded');
    createRoot(rootEl).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  };
  if (__DAWA_DEMO__) {
    // A failed reset must not leave the demo blank: start anyway (the note stays for next time).
    runPendingDemoReset().then(start, start);
  } else {
    void start();
  }
}

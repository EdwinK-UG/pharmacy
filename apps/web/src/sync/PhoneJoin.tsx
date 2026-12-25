import { useEffect, useState } from 'react';
import { type Licence, claimsTestLicence } from '@dawa/licensing';
import { getCurrentUser } from '../auth/session.js';
import { startOverShared, startOverLedgerShared } from '../start-over/start-over.js';
import { TestBuildBanner } from '../components/TestBuildBanner.js';
import { Button, Input } from '../ui/components.js';
import { CameraScanner } from '../ui/CameraScanner.js';
import { flushDeviceSecrets } from './device-secrets.js';
import { handlePhoneBack } from '../android-shell.js';
import { loadSyncSecret, type JoinRequest } from './sync-key.js';
import {
  confirmWipeNatively,
  confirmsFreshStart,
  forgetNativeWipeConfirm,
  nativeInvoke,
  requestFreshStart,
  setAwaitingJoin,
} from './fresh-start.js';
import { discardPendingHubLink, hasPendingHubLink } from './lan/lan-link.js';
import { keepPhoneJoin, readPhoneCode } from './phone-join.js';

// Before catalogue seeding or automatic TEST activation. Choosing a standalone
// phone creates its identity, so the choice persists even across process death.
export function PhoneWelcome() {
  useEffect(() => {
    const back = (event: Event) => handlePhoneBack(event, null);
    window.addEventListener('dawa-back', back);
    return () => window.removeEventListener('dawa-back', back);
  }, []);
  return (
    <>
      <TestBuildBanner />
      <main className="ds-fullscreen">
        <div
          className="ds-card mx-auto w-full max-w-md space-y-4 p-5 text-sm text-fg-2"
          data-testid="phone-welcome"
        >
          <h1 className="text-xl font-bold text-fg-1">Connect to your pharmacy</h1>
          <PhoneJoin />
        </div>
      </main>
    </>
  );
}

export function PhoneJoin({ current }: { current?: Licence }) {
  const [pendingHub, setPendingHub] = useState(hasPendingHubLink);
  const [scan, setScan] = useState(false);
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [choice, setChoice] = useState<JoinRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const [reset, setReset] = useState(false);
  const standalone =
    __DAWA_TEST_MODE__ &&
    current &&
    claimsTestLicence(current) &&
    current.devices.length === 1 &&
    !current.removed?.length &&
    !startOverShared();
  function inspect(value: string) {
    setText('');
    setPaste(false);
    setScan(false);
    setError('');
    try {
      const code = readPhoneCode(value, __DAWA_TEST_MODE__);
      if (current) {
        if (standalone) setReset(true);
        else
          setError(
            current.licenceId === code.licenceId &&
              loadSyncSecret(current.licenceId, true)?.key === code.key
              ? 'This phone already belongs to that pharmacy. Use Sync now.'
              : 'This phone has its own sync history. Use a fresh device to join, or contact support before clearing any data. Nothing was changed.',
          );
        return;
      }
      setChoice(code);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Try scanning again.');
    }
  }
  async function start(join: JoinRequest | null) {
    setBusy(true);
    try {
      if (join) await keepPhoneJoin(join);
      else {
        const { getDeviceKeys } = await import('../licence/device.js');
        getDeviceKeys();
        await flushDeviceSecrets();
      }
      setAwaitingJoin(false);
      window.location.reload();
    } catch {
      setError('Could not save the setup securely. Unlock the phone and reopen DawaTill.');
      setBusy(false);
    }
  }
  async function resetTestPhone() {
    const invoke = nativeInvoke();
    const owner = getCurrentUser();
    if (!standalone || !confirmsFreshStart(typed) || !invoke || owner?.role !== 'owner') return;
    const mayClear = async () =>
      !(await startOverLedgerShared()) && !startOverShared() && getCurrentUser() === owner;
    setBusy(true);
    try {
      if (!(await mayClear())) throw new Error();
      if (!(await confirmWipeNatively(invoke, 'fresh_start'))) return;
      if (!(await mayClear())) throw new Error();
      requestFreshStart();
      window.location.reload();
    } catch {
      await forgetNativeWipeConfirm(invoke);
      setError('Could not prepare this phone. Reopen DawaTill.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3 text-sm text-fg-2">
      {current && pendingHub && !loadSyncSecret() && (
        <div className="space-y-2">
          <p>
            A local network code was scanned before pairing. Discard this unused code, then scan the
            pharmacy join code.
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              discardPendingHubLink();
              setPendingHub(false);
              setError('');
            }}
          >
            Discard unused network code
          </Button>
        </div>
      )}
      {reset && standalone ? (
        <>
          <h3 className="font-semibold text-fg-1">This phone has its own practice data</h3>
          <p>
            To join, erase all DawaTill data on this phone, including sales and backups kept in the
            app. This cannot be undone. The desktop will be unchanged. Save anything you need first.
          </p>
          <p>
            Type RESET to clear this test phone. After it restarts, scan the desktop code again.
          </p>
          <Input
            data-testid="phone-reset-word"
            aria-label="Type RESET"
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <Button
            variant="danger"
            disabled={busy || !confirmsFreshStart(typed)}
            onClick={() => void resetTestPhone()}
          >
            Erase this test phone
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setTyped('');
              setReset(false);
            }}
          >
            Keep my data
          </Button>
        </>
      ) : choice ? (
        <>
          <h2 className="font-semibold text-fg-1">Join {choice.pharmacy || 'this pharmacy'}?</h2>
          <p>
            Check the pharmacy name and desktop ID{' '}
            <strong className="break-all">{choice.fromDevice}</strong> on the computer. Keep its
            code open until this phone is added.
          </p>
          <Button
            disabled={busy}
            data-testid="phone-confirm-join"
            onClick={() => void start(choice)}
          >
            Join pharmacy
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setChoice(null)}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <p>
            On the {__DAWA_TEST_MODE__ ? 'TEST desktop' : 'desktop'}, open{' '}
            <strong>Devices &amp; sync</strong> and choose{' '}
            <strong>Add a phone or another computer</strong>. Keep both devices online and leave the
            code open.
          </p>
          {standalone && (
            <p>
              This phone has its own practice data. Scanning will explain how to start fresh. It
              won’t erase anything.
            </p>
          )}
          {current && !standalone && (
            <p>
              For a Wi-Fi hub, use the scanner under <strong>Local network</strong> instead.
            </p>
          )}
          <Button
            className="w-full"
            disabled={busy}
            data-testid="phone-scan"
            onClick={() => {
              setError('');
              setScan(true);
              setText('');
              setPaste(false);
            }}
          >
            Scan join code
          </Button>
          <Button
            variant="secondary"
            className="w-full"
            disabled={busy}
            data-testid="phone-paste"
            onClick={() => {
              setText('');
              setPaste(!paste);
              setError('');
            }}
          >
            {paste ? 'Cancel' : 'Paste join link'}
          </Button>
          {paste && (
            <>
              <p>
                On the desktop choose <strong>Cannot scan? Show the link</strong>. Keep the link
                private.
              </p>
              <Input
                aria-label="Join link"
                data-testid="phone-link"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <Button
                disabled={busy || !text.trim()}
                data-testid="phone-check"
                onClick={() => inspect(text)}
              >
                Check link
              </Button>
            </>
          )}
          {!current && !paste && (
            <Button
              variant="ghost"
              className="w-full"
              data-testid="phone-alone"
              disabled={busy}
              onClick={() => void start(null)}
            >
              Use this phone on its own
            </Button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {scan && (
        <CameraScanner
          title="Scan join code"
          onClose={() => setScan(false)}
          onDetected={inspect}
          untilThen="use Paste join link"
        />
      )}
    </div>
  );
}

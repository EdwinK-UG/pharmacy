import { EULA_DRAFT_MARKER, EULA_TEXT, EULA_VERSION } from '@dawa/licensing';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { OwnerConfirm } from '../auth/OwnerConfirm.js';
import { openExternalUrl } from '../backup/openExternal.js';
import { RestoreWizard } from '../backup/RestoreWizard.js';
import { downloadAllData } from './export-data.js';
import { useLicence } from './context.js';
import { activationRequestUrl } from './request-link.js';
import { isAndroidShell } from '../android-shell.js';
import { flushDeviceSecrets } from '../sync/device-secrets.js';
import { setAwaitingJoin } from '../sync/fresh-start.js';
import { pendingJoin, setPendingJoin } from '../sync/sync-key.js';
import { JoinRefusalBanner } from '../sync/JoinRefusal.js';

/**
 * The product's own name (or logo) for screens shown before any licence exists. It never shows the
 * pharmacy identity: with no verified licence that is the "Unlicensed copy" placeholder, which is
 * kept for printed documents only (licence/store.ts).
 */
function ProductMark({ subtitle }: { subtitle?: string }) {
  const brand = __DAWA_BRAND__;
  return (
    <div className="text-teal-800">
      {brand.logo ? (
        <img data-testid="brand-logo" src={brand.logo} alt={brand.appName} className="h-9 w-auto" />
      ) : (
        <h1
          data-testid="brand-wordmark"
          className="truncate text-lg font-bold tracking-tight sm:text-xl"
        >
          {brand.appName}
        </h1>
      )}
      {subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}
    </div>
  );
}

/** Request code, licence paste box and export: shared by the first-run gate and the Licence page. */
export function LicenceInstallForm({ compact = false }: { compact?: boolean }) {
  const { requestCode, install, status } = useLicence();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openNote, setOpenNote] = useState<string | null>(null);

  function onSendRequest() {
    setOpenNote(null);
    openExternalUrl(activationRequestUrl(requestCode)).catch(() =>
      setOpenNote(
        'We could not open your browser. Press "Copy code", then open dawatill.app/activate on any device with internet.',
      ),
    );
  }

  async function onInstall() {
    setBusy(true);
    setError(null);
    try {
      await install(text);
      setText('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section>
        <h3 className="text-sm font-semibold text-slate-800">1. Send us your activation request</h3>
        <p className="mt-0.5 text-xs text-slate-500">
          Press <strong>Send activation request</strong>: your web browser opens a short form with
          this code already filled in. No internet on this computer? Copy the code and send it to
          your supplier by WhatsApp, SMS or a phone call instead. They reply with your licence.
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="send-activation-request"
            onClick={onSendRequest}
            // The code is built a moment after the screen opens (it may carry the join proof).
            disabled={!requestCode}
            className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          >
            Send activation request
          </button>
          <button
            type="button"
            data-testid="copy-activation-code"
            disabled={!requestCode}
            onClick={() => {
              void navigator.clipboard?.writeText(requestCode).then(() => setCopied(true));
            }}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            {copied ? 'Copied' : 'Copy code'}
          </button>
        </div>
        {openNote && (
          <p data-testid="send-request-note" role="status" className="mt-1 text-xs text-amber-800">
            {openNote}
          </p>
        )}
        <textarea
          readOnly
          data-testid="activation-request-code"
          aria-label="Activation request code"
          value={requestCode}
          rows={compact ? 3 : 4}
          onFocus={(e) => e.currentTarget.select()}
          className="mt-2 w-full rounded-lg border border-slate-300 bg-slate-50 p-2 font-mono text-[11px] break-all"
        />
      </section>
      <section>
        <h3 className="text-sm font-semibold text-slate-800">
          2. Paste the licence you receive{status?.state === 'read_only' ? ' (renewal)' : ''}
        </h3>
        <textarea
          data-testid="licence-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={compact ? 3 : 5}
          placeholder="Licence file text, or the DAWA-LIC-… code"
          className="mt-2 w-full rounded-lg border border-slate-300 p-2 font-mono text-[11px]"
        />
        {error && (
          <p
            role="alert"
            data-testid="licence-error"
            className="mt-1 rounded bg-red-50 px-2 py-1 text-xs text-red-700"
          >
            {error}
          </p>
        )}
        <button
          type="button"
          data-testid="licence-install"
          disabled={busy || text.trim() === ''}
          onClick={() => void onInstall()}
          className="mt-2 rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Checking…' : 'Install licence'}
        </button>
      </section>
    </div>
  );
}

export function ExportDataButton({ className = '' }: { className?: string }) {
  const [note, setNote] = useState<string | null>(null);
  return (
    <span className={className}>
      <button
        type="button"
        data-testid="export-data"
        onClick={() => {
          setNote(null);
          downloadAllData()
            .then((r) =>
              setNote(
                `Saved ${r.fileName} (${String(r.opCount)} records)${r.savedTo ? ` to ${r.savedTo}` : ''}`,
              ),
            )
            .catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)));
        }}
        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50"
      >
        Export all my data
      </button>
      {note && (
        <span data-testid="export-note" className="ml-2 text-xs text-slate-600">
          {note}
        </span>
      )}
    </span>
  );
}

function EulaStep() {
  const { acceptEula, status } = useLicence();
  const [agree, setAgree] = useState(false);
  const [name, setName] = useState(__DAWA_DEMO__ ? 'Demo Visitor' : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-700">
        Licensed to <strong>{status?.identity?.legalName}</strong>. Please read and accept the
        licence agreement to continue.
      </p>
      <pre
        data-testid="eula-text"
        className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-300 bg-slate-50 p-3 text-xs"
      >
        {EULA_TEXT}
      </pre>
      <p className="text-xs font-semibold text-amber-700">
        {EULA_DRAFT_MARKER} (agreement version {EULA_VERSION})
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="eula-agree"
          checked={agree}
          onChange={(e) => setAgree(e.target.checked)}
        />
        I have read and accept the licence agreement on behalf of {status?.identity?.legalName}.
      </label>
      <label className="block text-sm">
        Your name
        <input
          data-testid="eula-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
        />
      </label>
      {error && (
        <p role="alert" className="rounded bg-red-50 px-2 py-1 text-xs text-red-700">
          {error}
        </p>
      )}
      <button
        type="button"
        data-testid="eula-accept"
        disabled={!agree || name.trim() === '' || busy}
        onClick={() => {
          setBusy(true);
          acceptEula(name)
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false));
        }}
        className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
      >
        Accept and continue
      </button>
    </div>
  );
}

/** A device opened from "Add a phone or another computer" on the PC (ADR-025 §6). */
function JoinBanner({
  pharmacy,
  licenceId,
  onCancel,
}: {
  pharmacy: string;
  licenceId: string;
  onCancel: () => void;
}) {
  const { install, deviceId } = useLicence();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const checking = useRef(false);
  const phone = isAndroidShell();
  // The code works once and for 10 minutes: this device claims it as soon as it is opened, so a
  // photo of the same code is of no use to anyone else (#88). The vendor may add it later.
  useEffect(() => {
    void getLicence(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the banner appears
  }, [deviceId]);
  async function getLicence(quiet = false) {
    if (!deviceId || (phone && checking.current)) return;
    checking.current = true;
    if (phone || !quiet) setBusy(true);
    setNote(null);
    try {
      const join = pendingJoin();
      if (!join?.pairing) {
        setNote(
          'The code this device was added with cannot fetch the licence (the other computer was offline). Paste the licence below when DawaTill sends it.',
        );
        return;
      }
      const { fetchJoinLicence } = await import('../sync/cloud-relay.js');
      const text = await fetchJoinLicence({
        licenceId,
        deviceId,
        pairingToken: join.pairing,
        syncKey: join.key,
      });
      if (phone) {
        const active = pendingJoin();
        if (
          !active ||
          active.licenceId !== licenceId ||
          active.pairing !== join.pairing ||
          active.key !== join.key
        )
          return;
      }
      if (!text) {
        if (!quiet) {
          setNote(
            'Not ready yet: DawaTill has not added this device, or the code has expired (it lasts 10 minutes until this device first uses it). Try again in a few minutes, show a new code on the other computer, or paste the licence below.',
          );
        }
        return;
      }
      await install(text);
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      setNote(
        code === 'pairing_used'
          ? 'This code was already used by another device. Show a new code on the other computer and scan that one. If you did not scan it before, tell the owner: someone may have photographed it.'
          : e instanceof Error
            ? `Could not get the licence: ${e.message}`
            : 'Could not get the licence. Check the internet and try again.',
      );
    } finally {
      checking.current = false;
      setBusy(false);
    }
  }
  return (
    <div data-testid="join-banner" className="space-y-2">
      <h2 className="text-lg font-semibold">Add this device to {pharmacy || 'your pharmacy'}</h2>
      <p className="text-sm text-slate-700">
        {phone && __DAWA_TEST_MODE__ ? (
          <>
            Leave the code open on the desktop. Once it shows the phone was added, tap{' '}
            <strong>Get my licence</strong>. After the download, select your name and use your
            password to set a PIN on this phone.
          </>
        ) : (
          <>
            Send the activation request below: DawaTill adds this device to your licence (one seat).
            Then press <strong>Get my licence</strong> (or paste the licence they send). This device
            then downloads the pharmacy&rsquo;s products, stock, sales and users, and everyone signs
            in with their usual PIN.
          </>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="join-get-licence"
          disabled={busy}
          onClick={() => void getLicence()}
          className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Checking…' : 'Get my licence'}
        </button>
        <button
          type="button"
          data-testid="cancel-join-activation"
          disabled={phone && busy}
          onClick={() => {
            if (!phone || !checking.current) onCancel();
          }}
          className="text-xs text-slate-500 underline"
        >
          {isAndroidShell()
            ? 'Cancel and return to setup'
            : 'Not joining? Use this device on its own'}
        </button>
      </div>
      {note && (
        <p role="status" data-testid="join-get-licence-note" className="text-xs text-amber-800">
          {note}
        </p>
      )}
    </div>
  );
}

/**
 * Shown before first-run setup and whenever the licence is missing or this device is not
 * activated. Data export is on this screen too: it works in every licence state.
 */
export function ActivationScreen({
  step,
  onOpenInvoiceReader,
}: {
  step: 'licence' | 'eula';
  /**
   * Desktop app, brand-new copy only (LicenceGate): opens the free Invoice Reader, the one screen
   * available before activation. It reads supplier invoices on this computer and touches nothing
   * of the pharmacy.
   */
  onOpenInvoiceReader?: () => void;
}) {
  const { status } = useLicence();
  const [restoring, setRestoring] = useState(false);
  const [join, setJoinState] = useState(() => pendingJoin());
  const setJoin = (j: null) => {
    if (isAndroidShell()) {
      setAwaitingJoin(true);
      setPendingJoin(null);
      void flushDeviceSecrets().then(
        () => window.location.reload(),
        () => {
          /* secure storage dialog */
        },
      );
      return;
    }
    setPendingJoin(j);
    setJoinState(j);
  };
  if (restoring) {
    // A new computer for an existing pharmacy: the backup brings the whole ledger, including the
    // licence record, users and settings. The licence is then re-activated for THIS computer on
    // the recovery screen, after the owner has set their sign-in (ADR-011 §5).
    return (
      <div className="ds-fullscreen text-fg-1">
        <div
          data-testid="restore-screen"
          className="ds-glass w-full max-w-xl space-y-4 p-6"
          data-level="3"
        >
          <ProductMark />
          <RestoreWizard mode="fresh" onCancel={() => setRestoring(false)} />
        </div>
      </div>
    );
  }
  return (
    <div className="ds-fullscreen text-fg-1">
      <div
        data-testid="activation-screen"
        className="ds-glass w-full max-w-xl space-y-4 p-6"
        data-level="3"
      >
        <ProductMark />
        <JoinRefusalBanner />
        {step === 'licence' ? (
          <>
            {join ? (
              <JoinBanner
                pharmacy={join.pharmacy}
                licenceId={join.licenceId}
                onCancel={() => setJoin(null)}
              />
            ) : (
              <h2 className="text-lg font-semibold">This computer is not activated yet</h2>
            )}
            {status && !join && (
              <p
                data-testid="licence-state-message"
                className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"
              >
                {status.message}
              </p>
            )}
            {!(isAndroidShell() && __DAWA_TEST_MODE__ && join) && <LicenceInstallForm />}
            {onOpenInvoiceReader && !(isAndroidShell() && join) && (
              <div
                data-testid="free-reader-offer"
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3"
              >
                <p className="text-sm text-slate-700">
                  Not activated yet? You can still read supplier invoice photos for free and save a
                  file for your pharmacy system. It reads on this computer only.
                </p>
                <button
                  type="button"
                  data-testid="free-reader-open"
                  onClick={onOpenInvoiceReader}
                  className="mt-2 text-sm font-medium text-teal-700 underline"
                >
                  Open the free Invoice Reader
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <h2 className="text-lg font-semibold">Licence agreement</h2>
            <EulaStep />
          </>
        )}
        <div className="border-t border-slate-100 pt-3">
          <ExportDataButton />
          <p className="mt-1 text-xs text-slate-500">
            Your data is yours: export works whatever the state of your licence.
          </p>
        </div>
        {!(join && isAndroidShell()) && (
          <div className="border-t border-slate-100 pt-3">
            <button
              type="button"
              data-testid="restore-from-backup-open"
              onClick={() => setRestoring(true)}
              className="text-sm font-medium text-teal-700 underline"
            >
              Already use this software? Restore from a backup
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * For a pharmacy that already has users but no usable licence (licence row lost, a restored
 * backup or a reset profile gave this PC a new device key). Rendered inside `AuthProvider`, so the
 * person signs in first: only the owner can install a licence or export the data.
 */
export function RecoveryScreen() {
  const { status } = useLicence();
  const auth = useAuth();
  return (
    <div className="ds-fullscreen text-fg-1">
      <div
        data-testid="recovery-screen"
        className="ds-glass w-full max-w-xl space-y-4 p-6"
        data-level="3"
      >
        <ProductMark subtitle={`Signed in as ${auth.user?.displayName ?? ''}`} />
        <h2 className="text-lg font-semibold">Licence needed</h2>
        {status && (
          <p
            data-testid="licence-state-message"
            className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"
          >
            {status.message}
          </p>
        )}
        {auth.can('settings.manage') ? (
          <OwnerConfirm permission="settings.manage" what="the licence and data export">
            <LicenceInstallForm />
          </OwnerConfirm>
        ) : (
          <p data-testid="recovery-owner-only" className="text-sm text-slate-700">
            Only the owner can install a licence. Ask the owner to sign in (Switch user).
          </p>
        )}
        <div className="flex items-center gap-3 border-t border-slate-100 pt-3">
          {auth.can('data.export') && (
            <OwnerConfirm
              permission="data.export"
              what="the data export"
              hiddenUntilConfirmed={auth.can('settings.manage')}
            >
              <ExportDataButton />
            </OwnerConfirm>
          )}
          <button
            type="button"
            data-testid="recovery-switch-user"
            onClick={auth.switchUser}
            className="text-sm text-teal-700 underline"
          >
            Switch user
          </button>
        </div>
      </div>
    </div>
  );
}

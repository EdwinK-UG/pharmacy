import { EULA_VERSION } from '@dawa/licensing';
import { useAuth } from '../auth/context.js';
import { OwnerConfirm } from '../auth/OwnerConfirm.js';
import { ExportDataButton, LicenceInstallForm } from './ActivationScreen.js';
import { isAndroidShell } from '../android-shell.js';
import { isTauriRuntime } from '../pwa.js';
import { UpdatePanel } from '../updates/UpdatePanel.js';
import { useLicence } from './context.js';

function Row({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-slate-100 py-1.5 text-sm">
      <dt className="text-slate-500">{label}</dt>
      <dd data-testid={testId} className="text-right font-medium text-slate-900">
        {value}
      </dd>
    </div>
  );
}

/** The Licence page: who the copy is licensed to, its state, devices, renewal and data export. */
export function LicencePanel() {
  const { status, eulaAccepted, deviceId, acceptEula } = useLicence();
  const auth = useAuth();
  if (!status) return null;
  const id = status.identity;
  return (
    <section
      data-testid="licence-panel"
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
    >
      <div>
        <h2 className="text-base font-semibold">Licence</h2>
        <p
          data-testid="licence-status-message"
          data-state={status.state}
          className={`mt-1 rounded-lg px-3 py-2 text-sm ${
            status.canSell ? 'bg-teal-50 text-teal-900' : 'bg-red-50 text-red-800'
          }`}
        >
          {status.message}
        </p>
      </div>
      <dl>
        <Row label="Licensed to" value={id?.legalName ?? '—'} testId="licence-legal-name" />
        <Row label="Premises licence no." value={id?.premisesLicenceNo ?? '—'} />
        <Row label="Address" value={id?.address ?? '—'} />
        <Row label="TIN" value={id ? (id.tin ?? 'Not provided') : '—'} />
        <Row label="Licence type" value={status.type ?? '—'} />
        <Row label="Licence ID" value={status.licenceId ?? '—'} testId="licence-id" />
        <Row label="Seats" value={status.seats === null ? '—' : String(status.seats)} />
        <Row label="This device" value={deviceId ?? '—'} />
        {status.type === 'perpetual' && (
          <Row label="Updates until" value={status.maintenanceUntil ?? 'No end date'} />
        )}
        {status.type === 'subscription' && (
          <>
            <Row label="Paid up to" value={status.validUntil ?? '—'} />
            <Row label="Selling continues until" value={status.graceEndsOn ?? '—'} />
          </>
        )}
        <Row
          label="Agreement"
          value={eulaAccepted ? `Accepted (${EULA_VERSION})` : 'Not accepted'}
        />
      </dl>
      {__DAWA_BUILD_LICENCE_ID__ &&
        status.licenceId &&
        __DAWA_BUILD_LICENCE_ID__ !== status.licenceId && (
          <p
            data-testid="licence-build-mismatch"
            className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900"
          >
            This installer was built for licence {__DAWA_BUILD_LICENCE_ID__}, but licence{' '}
            {status.licenceId} is installed.
          </p>
        )}
      {!eulaAccepted && status.canSell && (
        <button
          type="button"
          onClick={() => {
            const name = auth.user?.displayName;
            if (name) void acceptEula(name);
          }}
          className="rounded-lg bg-amber-500 px-3 py-1.5 text-sm font-semibold text-slate-950"
        >
          Accept the licence agreement as {auth.user?.displayName ?? 'the signed-in owner'}
        </button>
      )}
      <OwnerConfirm
        permission={['settings.manage', 'data.export']}
        what="licence renewal and the data export"
      >
        <div className="border-t border-slate-100 pt-4">
          <h3 className="mb-2 text-sm font-semibold">
            Renew, re-issue or activate another computer
          </h3>
          {auth.can('settings.manage') ? (
            <LicenceInstallForm compact />
          ) : (
            <p className="text-sm text-slate-500">Only the owner can install a licence.</p>
          )}
        </div>
        {auth.can('data.export') && (
          <div className="border-t border-slate-100 pt-4">
            <ExportDataButton />
          </div>
        )}
      </OwnerConfirm>
      {isTauriRuntime() && !isAndroidShell() && auth.can('backup.manage') && <UpdatePanel />}
    </section>
  );
}

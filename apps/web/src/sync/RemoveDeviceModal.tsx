/**
 * The owner removes a device, or retires this one (ADR-026). Owner only, with the owner PIN; the
 * cloud blocks the device as soon as it takes the signed notice, and the removal is on the record
 * (`sync.device_removed`). The vendor's licence revision, which frees the seat, follows.
 */
import type { Licence, RemovalNotice, DeviceRemovalReason } from '@dawa/licensing';
import { useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { useLicence } from '../licence/context.js';
import { Banner, Button, Input, Modal } from '../ui/components.js';
import {
  REMOVAL_GRACE_MS,
  REMOVAL_REASON_TEXT,
  removalOutcomeText,
  retireDeviceWithApproval,
  removeDeviceFlow,
  seatCodeText,
  canChangeSyncKey,
} from './remove-device.js';
import {
  confirmsFreshStart,
  confirmWipeNatively,
  forgetNativeWipeConfirm,
  FRESH_START_PHRASE,
  nativeInvoke,
  requestFreshStart,
} from './fresh-start.js';
import { getSyncService } from './service.js';
import { loadSyncSecret, restartSync } from './sync-key.js';

type OwnerReason = DeviceRemovalReason;

function removedOp(notice: RemovalNotice) {
  if (notice.reason === 'pharmacy_started_over') {
    throw new Error('A pharmacy reset does not add a removal record to the old ledger.');
  }
  return {
    type: 'sync.device_removed' as const,
    payload: {
      deviceId: notice.deviceId,
      pubKey: notice.pubKey,
      reason: notice.reason,
      lastSeq: notice.lastSeq,
      removedAt: notice.at,
    },
  };
}

function when(ms: number | null): string {
  return ms
    ? new Date(ms).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' })
    : 'never (no changes received)';
}

/** The owner PIN, checked here; the command layer checks the owner role again. */
function usePinCheck() {
  const auth = useAuth();
  return async (pin: string): Promise<string | null> => {
    if (auth.user?.role !== 'owner') return 'Only the owner can do this. Sign in as the owner.';
    const res = await auth.service.verifyPin(auth.user.id, pin);
    if (res.ok) return null;
    return res.reason === 'locked' ? 'Too many wrong PINs. Wait a moment.' : 'Wrong PIN.';
  };
}

/** TEST builds: re-sign the test licence without the device, in place of the vendor (ADR-016). */
async function testBuildFollowUp(
  licence: Licence,
  notice: RemovalNotice,
  install: ((json: string) => Promise<void>) | undefined,
): Promise<void> {
  if (!__DAWA_TEST_MODE__) return;
  const secret = loadSyncSecret(licence.licenceId);
  if (!secret) return;
  const { removeTestDevice } = await import('./test-join.js');
  const { postLicenceRevision } = await import('./cloud-relay.js');
  const outcome = await removeTestDevice({
    current: licence,
    notice,
    nowMs: Date.now(),
    ...(install ? { install } : {}),
    post: (json) =>
      postLicenceRevision({ licenceJson: json, licenceId: licence.licenceId, syncKey: secret.key }),
  });
  if (outcome !== 'not-test' && install) restartSync();
}

/** Changes the sync key; the words for the owner either way. */
async function changeKeyNote(service: NonNullable<ReturnType<typeof getSyncService>>) {
  try {
    await service.changeSyncKey();
    return ' The sync key was changed.';
  } catch (e) {
    return ` The sync key was not changed (${e instanceof Error ? e.message : String(e)}). Change it from Devices & sync.`;
  }
}

/**
 * Devices & sync → Change the sync key (owner PIN): after a failed change, or a contested pairing
 * code. The other devices take the new key by themselves (ADR-026, key handoff).
 */
export function ChangeKeyModal({ onClose }: { onClose: () => void }) {
  const checkPin = usePinCheck();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const change = async () => {
    setBusy(true);
    setError(null);
    try {
      const bad = await checkPin(pin);
      if (bad) {
        setPin('');
        setError(bad);
        return;
      }
      const service = getSyncService();
      if (!service) throw new Error('Sync is not running on this device. Connect and try again.');
      await service.changeSyncKey();
      setDone('The sync key was changed. The other devices take it by themselves.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal label="Change the sync key" size="sm" data-testid="change-key-panel">
      <form
        className="space-y-4 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void change();
        }}
      >
        <h3 className="text-base font-semibold text-fg-1">Change the sync key</h3>
        {done ? (
          <Banner tone="brand" data-testid="change-key-done">
            {done}
          </Banner>
        ) : (
          <>
            <p className="text-fg-2">
              Removed devices can no longer read the pharmacy&rsquo;s changes. Other devices keep
              working. Enter your owner PIN.
            </p>
            <PinField pin={pin} setPin={setPin} />
          </>
        )}
        {error && (
          <Banner tone="expired" data-testid="change-key-error">
            {error}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          {!done && (
            <Button
              type="submit"
              variant="primary"
              data-testid="change-key-confirm"
              disabled={busy || pin.length < 4}
            >
              {busy ? 'Changing…' : 'Change the sync key'}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            {done ? 'Close' : 'Cancel'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PinField({ pin, setPin }: { pin: string; setPin: (p: string) => void }) {
  return (
    <input
      data-testid="remove-device-pin"
      type="password"
      inputMode="numeric"
      maxLength={6}
      placeholder="Owner PIN"
      autoComplete="off"
      value={pin}
      onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
      className="ds-input font-mono"
    />
  );
}

export function RemoveDeviceModal({
  licence,
  target,
  onClose,
  wait = false,
}: {
  licence: Licence;
  target: { deviceId: string; pubKey: string; lastSeenMs: number | null };
  onClose: () => void;
  /** The device was added before this one: only a request, removed after 24 hours (ADR-026). */
  wait?: boolean;
}) {
  const auth = useAuth();
  const { install } = useLicence();
  const checkPin = usePinCheck();
  const [reason, setReason] = useState<OwnerReason | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [seatCode, setSeatCode] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const remove = async () => {
    if (!reason) return;
    setBusy(true);
    setError(null);
    try {
      const bad = await checkPin(pin);
      if (bad) {
        setPin('');
        setError(bad);
        return;
      }
      const { bus } = await getAppLedger();
      const ctx = await auth.context();
      const service = getSyncService();
      if (!service) throw new Error('Sync is not running on this device. Connect and try again.');
      // Allowed in the command layer (owner only) before the cloud is asked.
      await bus.assertMayDispatch(
        removedOp({
          v: 1,
          licenceId: licence.licenceId,
          deviceId: target.deviceId,
          pubKey: target.pubKey,
          lastSeq: 0,
          lastHash: '',
          reason,
          by: '-',
          at: new Date().toISOString(),
          sig: '-',
        }),
        ctx,
      );
      if (wait) {
        const r = await service.requestRemoval(target, reason);
        if (r.state === 'removed') {
          setDone('It is already removed.');
          return;
        }
        const after = new Date(r.until).toISOString();
        await bus.dispatch(
          {
            type: 'sync.device_removed',
            payload: {
              deviceId: target.deviceId,
              pubKey: target.pubKey,
              // The reason the cloud holds (a repeated request keeps the first one).
              reason: r.reason,
              lastSeq: 0,
              removedAt: after,
              stage: 'requested',
            },
          },
          ctx,
        );
        setDone(
          r.seen
            ? `It will be removed after ${when(r.until)} unless it is cancelled. To remove it now, use a device added before it.`
            : `It will be removed 24 hours after it has been online and seen this, or after ${when(r.until)} if it stays offline, unless it is cancelled. To remove it now, use a device added before it.`,
        );
        return;
      }
      if (reason !== 'lost') {
        // Kept until the outcome is seen: the removal is recorded by this device's sync even if
        // this dialog is closed during the wait.
        await service.rememberRemovalAsk({
          deviceId: target.deviceId,
          pubKey: target.pubKey,
          reason,
          ctx: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            deviceId: ctx.deviceId,
            actorUserId: ctx.actorUserId,
          },
          until: Date.now() + REMOVAL_GRACE_MS + 60 * 60_000,
        });
      }
      // Sync first, then remove (the owner's rule): see `removeDeviceFlow`.
      const { notice, outcome } = await removeDeviceFlow({
        api: {
          syncNow: () => service.run(),
          askToSend: (t, r, until) => service.askToSend(t, r, until),
          removalStatus: (id) => service.removalStatus(id),
          removeNow: (t, r) => service.removeDevice(t, r),
        },
        target,
        reason,
        now: Date.now,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        onProgress: setProgress,
      });
      setProgress(null);
      let note = '';
      if (reason === 'lost') {
        try {
          await bus.dispatch(removedOp({ ...notice, reason }), ctx);
        } catch (e) {
          note = ` (It is removed, but the record of it could not be written here: ${e instanceof Error ? e.message : String(e)})`;
        }
      } else {
        // Recorded by sync from the kept ask (the owner's reason, the notice's bound).
        await service.run();
      }
      await testBuildFollowUp(licence, notice, install);
      // The removed device still holds the sync key, even one that sent everything and retired
      // itself (a replaced device is sold or handed on): change it every time (#128 review S5).
      // The other devices take the new key by themselves (ADR-026, part c).
      if (canChangeSyncKey(licence)) {
        setProgress('Changing the sync key…');
        note += await changeKeyNote(service);
        setProgress(null);
      }
      setDone(`${removalOutcomeText(outcome)}${note}`);
      if (!__DAWA_TEST_MODE__) setSeatCode(seatCodeText(notice));
    } catch (e) {
      setProgress(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label="Remove this device" size="sm" data-testid="remove-device-panel">
      <div className="space-y-4 text-sm">
        <h3 className="text-base font-semibold text-fg-1">
          Remove <span className="font-mono">{target.deviceId}</span>
        </h3>
        {done ? (
          <Banner tone="brand" data-testid="remove-device-done">
            {done}
            {seatCode && (
              <span className="mt-1 block font-medium" data-testid="remove-device-code">
                {seatCode}
              </span>
            )}
          </Banner>
        ) : !confirming ? (
          <>
            {wait && (
              <Banner tone="low" data-testid="remove-device-wait">
                It was added before this device, so it is removed only 24 hours after it has seen
                this request (a week if it stays offline), unless it is cancelled. To remove it at
                once, use a device added before it.
              </Banner>
            )}
            <p className="text-fg-2">Why are you removing it?</p>
            <div className="flex flex-col gap-2">
              {(Object.keys(REMOVAL_REASON_TEXT) as OwnerReason[]).map((r) => (
                <label key={r} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="remove-reason"
                    data-testid={`remove-reason-${r}`}
                    checked={reason === r}
                    onChange={() => setReason(r)}
                  />
                  {REMOVAL_REASON_TEXT[r].label}
                </label>
              ))}
            </div>
            {reason && (
              <Banner tone={reason === 'replaced' ? 'brand' : 'low'} data-testid="remove-effect">
                {REMOVAL_REASON_TEXT[reason].effect}
              </Banner>
            )}
          </>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void remove();
            }}
          >
            <p className="text-fg-2">
              Enter your owner PIN to remove <span className="font-mono">{target.deviceId}</span>.
              Its last change reached this device {when(target.lastSeenMs)}.
            </p>
            <PinField pin={pin} setPin={setPin} />
            <Button
              type="submit"
              variant="primary"
              data-testid="remove-device-confirm"
              disabled={busy || pin.length < 4}
            >
              {busy ? 'Removing…' : 'Remove this device'}
            </Button>
          </form>
        )}
        {progress && (
          <Banner tone="low" data-testid="remove-device-progress">
            {progress} Keep this open.
          </Banner>
        )}
        {error && (
          <Banner tone="expired" data-testid="remove-device-error">
            {error}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          {!done && !confirming && reason && (
            <Button
              variant="primary"
              data-testid="remove-device-next"
              onClick={() => setConfirming(true)}
            >
              {reason === 'replaced' ? 'Remove it from here' : 'Continue'}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} data-testid="remove-device-close">
            {done ? 'Close' : 'Cancel'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function RetireDeviceModal({
  licence,
  deviceId,
  onClose,
  leave = false,
  pending = 0,
}: {
  licence: Licence;
  deviceId: string;
  onClose: () => void;
  leave?: boolean;
  pending?: number;
}) {
  const auth = useAuth();
  const checkPin = usePinCheck();
  const [pin, setPin] = useState('');
  const [typed, setTyped] = useState('');
  const allowed = auth.user?.role === 'owner' && auth.can('settings.manage');
  const title = leave ? 'Leave this pharmacy and erase this device' : 'Retire this device';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const self = licence.devices.find((d) => d.deviceId === deviceId);

  const retire = async () => {
    if (!self || (leave && !confirmsFreshStart(typed))) return;
    // On the desktop the computer's own window asks before anything is sent; a no changes nothing.
    if (leave && !(await confirmWipeNatively(nativeInvoke(), 'fresh_start'))) return;
    setBusy(true);
    setError(null);
    let erasing = false;
    try {
      const service = getSyncService();
      if (!service) throw new Error('Sync is not running on this device. Connect and try again.');
      await retireDeviceWithApproval({
        allowed,
        device: self,
        checkPin: () => checkPin(pin),
        write: async (command) => {
          const { bus } = await getAppLedger();
          await bus.dispatch(command, await auth.context());
        },
        retire: async () => {
          const notice = await service.retire();
          await testBuildFollowUp(licence, notice, undefined);
          if (leave) {
            erasing = true;
            requestFreshStart();
            window.location.reload();
          }
        },
      });
    } catch (e) {
      setPin('');
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      // The yes was for leaving now: when that did not go through, it may not erase later.
      if (leave && !erasing) await forgetNativeWipeConfirm(nativeInvoke());
      setBusy(false);
    }
  };

  if (!allowed) return null;
  return (
    <Modal label={title} size="sm" data-testid="retire-device-panel">
      <form
        className="space-y-4 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void retire();
        }}
      >
        <h3 className="text-base font-semibold text-fg-1">{title}</h3>
        <p className="text-fg-2">
          Use this when you replace this device. It sends everything it has to the other devices
          first, so nothing is lost. Then it stops: it can no longer sync or sell, and DawaTill
          frees its seat.
        </p>
        <p className="text-fg-2">Enter your owner PIN to retire it.</p>
        <PinField pin={pin} setPin={setPin} />
        {leave && (
          <>
            <p>Unsent changes on this device: {pending}. They must sync before it can be erased.</p>
            <label className="block">
              Type {FRESH_START_PHRASE} to confirm
              <Input
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                disabled={busy}
              />
            </label>
          </>
        )}
        {error && (
          <Banner tone="expired" data-testid="retire-device-error">
            {error}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="submit"
            variant="primary"
            data-testid="retire-device-confirm"
            disabled={busy || pin.length < 4 || !self || (leave && !confirmsFreshStart(typed))}
          >
            {busy ? 'Sending everything…' : leave ? 'Leave and erase' : 'Retire this device'}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

import {
  AttemptLimiter,
  AuthService,
  buildUserCreatedPayload,
  loadSettings,
  roleCan,
  resolveRolePermissions,
  type CommandContext,
  type RolePermissionTable,
  type SignInUser,
  type VerifyResult,
} from '@dawa/core';
import type { Permission } from '@dawa/core';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { markAuthSettled } from '../background/startup.js';
import { getAppLedger } from '../db/client.js';
import { ApprovalPrompt, type ApprovalOutcome, type ApprovalRequest } from './ApprovalPrompt.js';
import { AuthContext, type AuthContextValue } from './context.js';
import { FirstRunSetup } from './FirstRunSetup.js';
import { AwaitingPharmacyData } from './AwaitingPharmacyData.js';
import { mustNotSetUpOwner } from '../sync/join-guard.js';
import { loadSyncSecret, pendingJoin } from '../sync/sync-key.js';
import { isIdleTooLong } from './inactivity.js';
import { LoginScreen } from './LoginScreen.js';
import { RestoreCredentialsScreen } from '../backup/RestoreCredentialsScreen.js';
import { getCurrentUser, sessionContext, setCurrentUser } from './session.js';
import { hashCosts, LocalStorageAttemptStore } from './storage.js';

type Phase = 'loading' | 'first_run' | 'awaiting_data' | 'restore_credentials' | 'ready' | 'error';

interface PendingApproval {
  req: ApprovalRequest;
  resolve: (o: ApprovalOutcome | null) => void;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [service, setService] = useState<AuthService | null>(null);
  const [user, setUser] = useState<SignInUser | null>(null);
  const [lockedUser, setLockedUser] = useState<SignInUser | null>(null);
  const [everSignedIn, setEverSignedIn] = useState(false);
  const [roleTable, setRoleTable] = useState<RolePermissionTable>(() =>
    resolveRolePermissions(undefined),
  );
  const [autoLockMinutes, setAutoLockMinutes] = useState(5);
  const [dutyMode, setDutyMode] = useState<AuthContextValue['dutyMode']>('off');
  const [dutyScope, setDutyScope] = useState<AuthContextValue['dutyScope']>('classes_a_b');
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [restoreInfo, setRestoreInfo] = useState<{
    owners: SignInUser[];
    keyCheck: string | null;
    keyring: unknown;
  } | null>(null);
  const lastActivity = useRef(Date.now());
  const userRef = useRef<SignInUser | null>(null);

  const apply = useCallback((u: SignInUser | null) => {
    userRef.current = u;
    setCurrentUser(u);
    setUser(u);
  }, []);

  const load = useCallback(async () => {
    try {
      const { db } = await getAppLedger();
      const svc = new AuthService(db, new AttemptLimiter(new LocalStorageAttemptStore()));
      setService(svc);
      setRoleTable(await svc.roleTable());
      const st = await loadSettings(db);
      setAutoLockMinutes(st.security.autoLockMinutes);
      setDutyMode(st.compliance.pharmacistOnDuty);
      setDutyScope(st.compliance.pharmacistOnDutyScope);
      // Right after a restore nobody has a credential (backups never hold them): the backup key
      // holder sets the owner's PIN and password first (ADR-011 §5).
      const restore = await svc.restorePending();
      if (restore.pending) {
        setRestoreInfo({
          owners: restore.owners,
          keyCheck: restore.keyCheck,
          keyring: restore.keyring,
        });
        setPhase('restore_credentials');
        return;
      }
      setRestoreInfo(null);
      const hasUsers = await svc.hasUsers();
      // One sign-in is enough: when the licence gate swaps this provider for another (the owner
      // just installed the licence on the recovery screen), the person already signed in stays so.
      const carried = getCurrentUser();
      if (hasUsers && carried) {
        const fresh = await svc.getUser(carried.id);
        if (fresh?.active && fresh.hasPin) {
          lastActivity.current = Date.now();
          setEverSignedIn(true);
          apply(fresh);
        }
      }
      if (!hasUsers && (await belongsToSharedPharmacy())) {
        // Joined (or joining) a pharmacy whose users have not arrived yet: never a second owner.
        setPhase('awaiting_data');
        return;
      }
      setPhase(hasUsers ? 'ready' : 'first_run');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  // Whichever screen follows (sign-in, first run, restore, error) is now chosen and its own reads
  // are about to be queued: background work held back for the first screen may start behind it.
  useEffect(() => {
    if (phase !== 'loading') markAuthSettled();
  }, [phase]);

  const refresh = useCallback(async () => {
    if (!service) return;
    const { db } = await getAppLedger();
    setRoleTable(await service.roleTable());
    const st = await loadSettings(db);
    setAutoLockMinutes(st.security.autoLockMinutes);
    setDutyMode(st.compliance.pharmacistOnDuty);
    setDutyScope(st.compliance.pharmacistOnDutyScope);
    const me = userRef.current;
    if (me) {
      const fresh = await service.getUser(me.id);
      // A user who was switched off, or who vanished, is signed out at once.
      apply(fresh && fresh.active ? fresh : null);
    }
  }, [service, apply]);

  // An approval dialog left open must not survive a lock or a switch: it was opened for one person.
  const dropPendingApproval = useCallback(() => {
    setPending((prev) => {
      prev?.resolve(null);
      return null;
    });
  }, []);

  const lock = useCallback(() => {
    const me = userRef.current;
    if (!me) return;
    dropPendingApproval();
    setLockedUser(me);
    apply(null);
  }, [apply, dropPendingApproval]);

  const switchUser = useCallback(() => {
    const me = userRef.current;
    dropPendingApproval();
    if (me) setLockedUser(me);
    apply(null);
  }, [apply, dropPendingApproval]);

  const signIn = useCallback(
    async (userId: string, pin: string): Promise<VerifyResult> => {
      if (!service) return { ok: false, reason: 'unknown' };
      const res = await service.verifyPin(userId, pin);
      if (res.ok) {
        lastActivity.current = Date.now();
        setLockedUser(null);
        setEverSignedIn(true);
        apply(res.user);
      }
      return res;
    },
    [service, apply],
  );

  // ---- inactivity lock (PLAN §13) ----------------------------------------------------------
  useEffect(() => {
    if (!user) return;
    const touch = () => {
      lastActivity.current = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const e of events) window.addEventListener(e, touch, { passive: true });
    const timer = window.setInterval(() => {
      if (isIdleTooLong(lastActivity.current, Date.now(), autoLockMinutes)) lock();
    }, 5_000);
    return () => {
      for (const e of events) window.removeEventListener(e, touch);
      window.clearInterval(timer);
    };
  }, [user, autoLockMinutes, lock]);

  const can = useCallback(
    (permission: Permission): boolean => (user ? roleCan(roleTable, user.role, permission) : false),
    [user, roleTable],
  );

  const requestApproval = useCallback(
    (req: ApprovalRequest): Promise<ApprovalOutcome | null> =>
      new Promise((resolve) => {
        setPending((prev) => {
          prev?.resolve(null);
          return { req, resolve };
        });
      }),
    [],
  );

  const context = useCallback(
    async (extra: Partial<CommandContext> = {}): Promise<CommandContext> => {
      const { deviceId } = await getAppLedger();
      return sessionContext(deviceId, extra);
    },
    [],
  );

  const completeFirstRun = useCallback(
    async (input: { name: string; password: string; pin: string; initials: string }) => {
      const { bus, deviceId } = await getAppLedger();
      const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
      const payload = await buildUserCreatedPayload(
        {
          userId,
          displayName: input.name,
          role: 'owner',
          initials: input.initials || null,
          pin: input.pin,
          password: input.password,
          createdAt: new Date().toISOString(),
        },
        hashCosts(),
      );
      await bus.dispatch(
        { type: 'user.created', payload },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: userId },
      );
      await load();
      const res = await service?.verifyPin(userId, input.pin);
      if (res?.ok) {
        setEverSignedIn(true);
        apply(res.user);
      }
    },
    [load, service, apply],
  );

  const value = useMemo<AuthContextValue | null>(
    () =>
      service
        ? {
            user,
            locked: user === null,
            service,
            roleTable,
            can,
            lock,
            switchUser,
            signIn,
            refresh,
            requestApproval,
            approvalOpen: pending !== null,
            context,
            autoLockMinutes,
            dutyMode,
            dutyScope,
          }
        : null,
    [
      service,
      user,
      roleTable,
      can,
      lock,
      switchUser,
      signIn,
      refresh,
      requestApproval,
      pending,
      context,
      autoLockMinutes,
      dutyMode,
      dutyScope,
    ],
  );

  if (phase === 'loading') {
    return (
      <div className="min-h-screen grid place-items-center bg-slate-50 text-slate-500 text-sm">
        Opening the ledger&hellip;
      </div>
    );
  }
  if (phase === 'error') {
    return (
      <div
        role="alert"
        className="min-h-screen grid place-items-center bg-slate-50 p-6 text-red-700"
      >
        Could not open the ledger: {error}
      </div>
    );
  }
  if (phase === 'restore_credentials' && restoreInfo && service) {
    return (
      <RestoreCredentialsScreen
        owners={restoreInfo.owners}
        keyCheck={restoreInfo.keyCheck}
        keyring={restoreInfo.keyring}
        service={service}
        onDone={async (userId, pin) => {
          await load();
          const res = await service.verifyPin(userId, pin);
          if (res.ok) {
            lastActivity.current = Date.now();
            setEverSignedIn(true);
            apply(res.user);
          }
        }}
      />
    );
  }
  if (phase === 'awaiting_data') {
    return <AwaitingPharmacyData onRetry={load} />;
  }
  if (phase === 'first_run' || !value) {
    return <FirstRunSetup onCreate={completeFirstRun} />;
  }

  return (
    <AuthContext.Provider value={value}>
      {/* The app stays mounted behind the lock so a cart in progress survives PIN switching. */}
      {everSignedIn ? (
        <div aria-hidden={user === null} inert={user === null}>
          {children}
        </div>
      ) : null}
      {user === null && (
        <LoginScreen
          service={value.service}
          lockedUser={lockedUser}
          onSignIn={signIn}
          overlay={lockedUser !== null}
        />
      )}
      {pending && (
        <ApprovalPrompt
          request={pending.req}
          onCancel={() => {
            pending.resolve(null);
            setPending(null);
          }}
          onApproved={(o) => {
            pending.resolve(o);
            setPending(null);
          }}
        />
      )}
    </AuthContext.Provider>
  );
}

/** Whether this device is part of a shared pharmacy (see `mustNotSetUpOwner`). */
async function belongsToSharedPharmacy(): Promise<boolean> {
  try {
    const handle = await getAppLedger();
    const licence = (await handle.bus.readLicence())?.licence;
    if (!licence) return false;
    return mustNotSetUpOwner({
      devices: licence.devices,
      deviceId: handle.deviceId,
      hasSyncKey: loadSyncSecret(licence.licenceId) !== null,
      joining: pendingJoin() !== null,
    });
  } catch {
    return false;
  }
}

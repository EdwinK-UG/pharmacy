import {
  AuthService,
  DEFAULT_APP_SETTINGS,
  loadSettings,
  resolveRolePermissions,
  type CommandBus,
  type CommandContext,
  type GuidedSaleSettings,
  type RolePermissionTable,
  type SignInUser,
  type VerifyResult,
  type VoiceSaleSettings,
} from '@dawa/core';
import type { Permission } from '@dawa/core';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { markAuthSettled } from '../background/startup.js';
import { getAppLedger } from '../db/client.js';
import { LedgerOpenError } from '../db/LedgerOpenError.js';
import { ApprovalPrompt, type ApprovalOutcome, type ApprovalRequest } from './ApprovalPrompt.js';
import { AuthContext, type AuthContextValue } from './context.js';
import { FirstRunSetup } from './FirstRunSetup.js';
import { AwaitingPharmacyData } from './AwaitingPharmacyData.js';
import { ownerSetupPhase } from '../sync/join-guard.js';
import { isIdleTooLong } from './inactivity.js';
import { LoginScreen, type SetPinHereInput } from './LoginScreen.js';
import { RestoreCredentialsScreen } from '../backup/RestoreCredentialsScreen.js';
import { getCurrentUser, sessionContext, setCurrentUser } from './session.js';
import { clearOwnerConfirm, markOwnerConfirmed } from './owner-confirm.js';
import { canPresentPermission } from './presentation-access.js';
import { signInLimiter } from './sign-in-limiter.js';
import { addUserHere } from './device-pins.js';
import { setSignPrompt } from './signing.js';
import { SignPrompt } from './SignPrompt.js';
import { hashCosts } from './storage.js';
import { noteSignInPin } from './short-pin.js';

type Phase = 'loading' | 'first_run' | 'awaiting_data' | 'restore_credentials' | 'ready' | 'error';

interface PendingApproval {
  req: ApprovalRequest;
  resolve: (o: ApprovalOutcome | null) => void;
}

interface PermissionSnapshot {
  bus: CommandBus | null;
  version: number;
  roleTable: RolePermissionTable;
}

const noAccessSubscription = () => () => {};
const initialAccessVersion = () => 0;
const stillMounted = () => true;

function sameGuidedSaleSettings(a: GuidedSaleSettings, b: GuidedSaleSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.defaultMode === b.defaultMode &&
    a.taperDays === b.taperDays &&
    a.userModesJson === b.userModesJson &&
    a.ruleLibraryJson === b.ruleLibraryJson
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [service, setService] = useState<AuthService | null>(null);
  const [user, setUser] = useState<SignInUser | null>(null);
  const [lockedUser, setLockedUser] = useState<SignInUser | null>(null);
  const [everSignedIn, setEverSignedIn] = useState(false);
  const [permissions, setPermissions] = useState<PermissionSnapshot>(() => ({
    bus: null,
    version: 0,
    roleTable: resolveRolePermissions(undefined),
  }));
  const { bus: permissionBus, roleTable } = permissions;
  const accessVersion = useSyncExternalStore(
    permissionBus?.subscribeAccessChanges ?? noAccessSubscription,
    permissionBus?.getAccessVersion ?? initialAccessVersion,
    initialAccessVersion,
  );
  const [autoLockMinutes, setAutoLockMinutes] = useState(5);
  const [dutyMode, setDutyMode] = useState<AuthContextValue['dutyMode']>('off');
  const [dutyScope, setDutyScope] = useState<AuthContextValue['dutyScope']>('classes_a_b');
  const [guidedSale, setGuidedSaleState] = useState<GuidedSaleSettings>(
    DEFAULT_APP_SETTINGS.guidedSale,
  );
  // Keep the same object while nothing changed, so a settings refresh does not re-render the till.
  const setGuidedSale = useCallback((next: GuidedSaleSettings) => {
    setGuidedSaleState((prev) => (sameGuidedSaleSettings(prev, next) ? prev : next));
  }, []);
  const [voiceSale, setVoiceSaleState] = useState<VoiceSaleSettings>(
    DEFAULT_APP_SETTINGS.voiceSale,
  );
  const setVoiceSale = useCallback((next: VoiceSaleSettings) => {
    setVoiceSaleState((prev) => (prev.enabled === next.enabled ? prev : next));
  }, []);
  const [pending, setPending] = useState<PendingApproval | null>(null);
  // A change that needs the signed-in person's password (auth/signing.ts).
  const [signAsk, setSignAsk] = useState<{
    userId: string;
    resolve: (secret: string | null) => void;
  } | null>(null);
  useEffect(() => {
    setSignPrompt(
      (userId) =>
        new Promise((resolve) => {
          // Only the person signed in here can sign their own changes.
          if (getCurrentUser()?.id !== userId) {
            resolve(null);
            return;
          }
          setSignAsk((prev) => {
            prev?.resolve(null);
            return { userId, resolve };
          });
        }),
    );
    return () => setSignPrompt(null);
  }, []);
  const [restoreInfo, setRestoreInfo] = useState<{
    owners: SignInUser[];
    keyCheck: string | null;
    keyring: unknown;
  } | null>(null);
  const lastActivity = useRef(Date.now());
  const userRef = useRef<SignInUser | null>(null);

  const apply = useCallback((u: SignInUser | null) => {
    // Signing out, locking or a different person never keeps the password confirmation. A refresh
    // of the same signed-in person (a role change elsewhere, the licence gate swapping providers)
    // keeps it.
    if (!u || u.id !== getCurrentUser()?.id) clearOwnerConfirm();
    userRef.current = u;
    setCurrentUser(u);
    setUser(u);
  }, []);

  const load = useCallback(async () => {
    try {
      const { db, bus, deviceId } = await getAppLedger();
      const svc = new AuthService(db, signInLimiter());
      setService(svc);
      const version = bus.getAccessVersion();
      // Four independent reads, sent together instead of one after another (review R3-P10).
      const [roleTable, st, restore, hasUsers] = await Promise.all([
        svc.roleTable(),
        loadSettings(db),
        svc.restorePending(),
        svc.hasUsers(),
      ]);
      setPermissions({ bus, version, roleTable });
      setAutoLockMinutes(st.security.autoLockMinutes);
      setDutyMode(st.compliance.pharmacistOnDuty);
      setDutyScope(st.compliance.pharmacistOnDutyScope);
      setGuidedSale(st.guidedSale);
      setVoiceSale(st.voiceSale);
      // Right after a restore nobody has a credential (backups never hold them): the backup key
      // holder sets the owner's PIN and password first (ADR-011 §5).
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
      const reset = hasUsers
        ? undefined
        : await db
            .selectFrom('ops')
            .select('payload')
            .where('type', '=', 'ledger.started_over')
            .where('device_id', '=', deviceId)
            .orderBy('seq', 'desc')
            .limit(1)
            .executeTakeFirst();
      const resetId = reset
        ? (JSON.parse(reset.payload) as { resetId?: string }).resetId
        : undefined;
      setPhase(await ownerSetupPhase(hasUsers, () => bus.readLicence(), resetId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  }, [apply, setGuidedSale, setVoiceSale]);

  useEffect(() => {
    void load();
  }, [load]);

  // Whichever screen follows (sign-in, first run, restore, error) is now chosen and its own reads
  // are about to be queued: background work held back for the first screen may start behind it.
  useEffect(() => {
    if (phase !== 'loading') markAuthSettled();
  }, [phase]);

  // An approval dialog left open must not survive a lock or a switch: it was opened for one person.
  const dropPendingApproval = useCallback(() => {
    setPending((prev) => {
      prev?.resolve(null);
      return null;
    });
  }, []);

  const refreshPermissions = useCallback(
    async (bus: CommandBus, version: number, isCurrent = stillMounted) => {
      if (!service) return;
      const me = userRef.current;
      const [table, fresh] = await Promise.all([
        service.roleTable(),
        me ? service.getUser(me.id) : null,
      ]);
      if (
        !isCurrent() ||
        userRef.current !== me ||
        getCurrentUser() !== me ||
        bus.getAccessVersion() !== version
      )
        return;
      setPermissions({ bus, version, roleTable: table });
      if (!me) return;
      if (!fresh?.active) {
        dropPendingApproval();
        setLockedUser(null);
      }
      apply(fresh?.active ? fresh : null);
    },
    [service, apply, dropPendingApproval],
  );

  useEffect(() => {
    if (phase !== 'ready' || !user || !permissionBus || permissions.version === accessVersion)
      return;
    let current = true;
    void refreshPermissions(permissionBus, accessVersion, () => current).catch(() => {
      // Keep private views closed until a later refresh validates the current permissions.
    });
    return () => {
      current = false;
    };
  }, [accessVersion, permissionBus, permissions.version, phase, refreshPermissions, user]);

  const refresh = useCallback(async () => {
    if (!permissionBus) return;
    const permissionsRead = refreshPermissions(permissionBus, permissionBus.getAccessVersion());
    const settingsRead = getAppLedger().then(({ db }) => loadSettings(db));
    const [, st] = await Promise.all([permissionsRead, settingsRead]);
    setAutoLockMinutes(st.security.autoLockMinutes);
    setDutyMode(st.compliance.pharmacistOnDuty);
    setDutyScope(st.compliance.pharmacistOnDutyScope);
    setGuidedSale(st.guidedSale);
    setVoiceSale(st.voiceSale);
  }, [permissionBus, refreshPermissions, setGuidedSale, setVoiceSale]);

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
        // A PIN sign-in never opens the owner's screens by itself.
        clearOwnerConfirm();
        noteSignInPin(res.user.id, res.user.role, pin, res.pinOnThisDevice !== false);
        apply(res.user);
      }
      return res;
    },
    [service, apply],
  );

  const setPinHere = useCallback(
    async (input: SetPinHereInput): Promise<VerifyResult> => {
      if (!service) return { ok: false, reason: 'unknown' };
      const { db } = await getAppLedger();
      const res = await service.setPinHere(db, {
        ...input,
        setAt: new Date().toISOString(),
        costs: hashCosts(),
      });
      if (res.ok) {
        lastActivity.current = Date.now();
        setLockedUser(null);
        setEverSignedIn(true);
        clearOwnerConfirm();
        noteSignInPin(res.user.id, res.user.role, input.pin, true);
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

  const accessCurrent = permissionBus !== null && permissions.version === accessVersion;
  const can = useCallback(
    (permission: Permission): boolean =>
      canPresentPermission(roleTable, user?.role, permission, accessCurrent),
    [accessCurrent, user, roleTable],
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
      const { deviceId } = await getAppLedger();
      const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
      const signingSecret = await addUserHere(
        {
          userId,
          displayName: input.name,
          role: 'owner',
          initials: input.initials || null,
          pin: input.pin,
          password: input.password,
          createdAt: new Date().toISOString(),
        },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: userId },
      );
      await load();
      const res = await service?.verifyPin(userId, input.pin);
      if (res?.ok) {
        setEverSignedIn(true);
        apply(res.user);
        // The owner has just typed their password to set up.
        markOwnerConfirmed(res.user.id, Date.now(), signingSecret);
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
            guidedSale,
            voiceSale,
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
      guidedSale,
      voiceSale,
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
    return <LedgerOpenError detail={error ?? ''} />;
  }
  if (phase === 'restore_credentials' && restoreInfo && service) {
    return (
      <RestoreCredentialsScreen
        owners={restoreInfo.owners}
        keyCheck={restoreInfo.keyCheck}
        keyring={restoreInfo.keyring}
        service={service}
        onDone={async (userId, pin, signingSecret) => {
          await load();
          const res = await service.verifyPin(userId, pin);
          if (res.ok) {
            lastActivity.current = Date.now();
            setEverSignedIn(true);
            apply(res.user);
            // The owner has just set and typed their new password on this screen.
            markOwnerConfirmed(res.user.id, Date.now(), signingSecret);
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
          onSetPinHere={setPinHere}
          overlay={lockedUser !== null}
        />
      )}
      {signAsk && user?.id === signAsk.userId && (
        <SignPrompt
          userId={signAsk.userId}
          service={value.service}
          onDone={(secret) => {
            signAsk.resolve(secret);
            setSignAsk(null);
          }}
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

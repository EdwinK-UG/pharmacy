import type {
  AppSettings,
  GuidedSaleSettings,
  VoiceSaleSettings,
  AuthService,
  CommandContext,
  Permission,
  RolePermissionTable,
  SignInUser,
  VerifyResult,
} from '@dawa/core';
import { createContext, useContext } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from './ApprovalPrompt.js';

export interface AuthContextValue {
  /** Who is acting now. Null while locked or before the first sign-in. */
  user: SignInUser | null;
  locked: boolean;
  service: AuthService;
  roleTable: RolePermissionTable;
  /** Does the signed-in user hold this permission outright? (UI hint; the command bus decides.) */
  can: (permission: Permission) => boolean;
  lock: () => void;
  /** Open the user picker (PIN switching) without losing the cart behind it. */
  switchUser: () => void;
  signIn: (userId: string, pin: string) => Promise<VerifyResult>;
  /** Re-read users and role permissions after an admin change. */
  refresh: () => Promise<void>;
  /** Asks for the manager PIN when the signed-in user may only request this. */
  requestApproval: (req: ApprovalRequest) => Promise<ApprovalOutcome | null>;
  approvalOpen: boolean;
  /** Context for a command issued by the signed-in user. */
  context: (extra?: Partial<CommandContext>) => Promise<CommandContext>;
  autoLockMinutes: number;
  /** Owner setting compliance.pharmacistOnDuty (default off). */
  dutyMode: AppSettings['compliance']['pharmacistOnDuty'];
  /** Owner setting (Q41): which classes need a pharmacist on duty. */
  dutyScope: AppSettings['compliance']['pharmacistOnDutyScope'];
  /**
   * Experimental guided sale (docs/design/guided-sale/PLAN.md). Read with the other settings, so
   * the till pays nothing extra while it is off. Optional so test doubles need not set it.
   */
  guidedSale?: GuidedSaleSettings;
  /**
   * Experimental voice sale (docs/design/voice-sale/PLAN.md). Read with the other settings, so
   * the till pays nothing extra while it is off. Optional so test doubles need not set it.
   */
  voiceSale?: VoiceSaleSettings;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const v = useContext(AuthContext);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}

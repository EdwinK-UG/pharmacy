import { PermissionDeniedError } from '@dawa/core';
import type { ApprovalOutcome, ApprovalRequest } from './ApprovalPrompt.js';

/**
 * Runs a command; if the command bus says it needs a second person's approval (a cashier's
 * discount, say), asks for it once and runs it again with that approver. Everything the bus
 * refuses for any other reason is thrown as is. The signed-in user never needs to know in advance
 * which of their actions need approval: the command layer is the single source of truth.
 */
export async function runWithApproval<T>(
  request: (req: ApprovalRequest) => Promise<ApprovalOutcome | null>,
  attempt: (approverUserId: string | null) => Promise<T>,
  firstApprover: string | null = null,
  detail?: string,
): Promise<T | null> {
  try {
    return await attempt(firstApprover);
  } catch (err) {
    if (
      err instanceof PermissionDeniedError &&
      err.code === 'approval_required' &&
      err.approvalPermission
    ) {
      const outcome = await request({
        permission: err.approvalPermission,
        ...(err.approvalRoles ? { roles: err.approvalRoles } : {}),
        title: 'Approval needed',
        detail: detail ?? err.message,
      });
      if (!outcome) return null;
      return attempt(outcome.approverUserId);
    }
    throw err;
  }
}

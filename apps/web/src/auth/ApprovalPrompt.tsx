import {
  PERMISSION_LABELS,
  ROLE_LABELS,
  type Permission,
  type Role,
  type SignInUser,
} from '@dawa/core';
import { useEffect, useRef, useState } from 'react';
import { isAndroidShell } from '../android-shell.js';
import { useRestoreFocus } from '../ui/use-restore-focus.js';
import { useAuth } from './context.js';

export interface ApprovalRequest {
  permission: Permission;
  roles?: readonly Role[];
  title: string;
  detail: string;
  requireReason?: boolean;
  discountInput?: { maxUgx: number; initial?: string };
  confirmLabel?: string;
}

export interface ApprovalOutcome {
  /** Null when the signed-in user holds the permission themselves (no one else needed). */
  approverUserId: string | null;
  reason: string;
  discountUgx?: number;
}

/**
 * The one "manager PIN" dialog behind every override: discounts, voids, refunds, negative stock,
 * credit limits, write-offs. If the signed-in user already holds the permission, no PIN is asked
 * (an owner is not asked to approve themself). Otherwise a different user who holds it picks their
 * name and enters their own PIN. The command bus re-checks all of this when the op is issued.
 */
export function ApprovalPrompt({
  request,
  onCancel,
  onApproved,
}: {
  request: ApprovalRequest;
  onCancel: () => void;
  onApproved: (o: ApprovalOutcome) => void;
}) {
  const { user, can, service, roleTable } = useAuth();
  const selfHolds =
    can(request.permission) &&
    (!request.roles || (user !== null && request.roles.includes(user.role)));
  const [approvers, setApprovers] = useState<SignInUser[]>([]);
  const [approverId, setApproverId] = useState('');
  const [pin, setPin] = useState('');
  const [reason, setReason] = useState('');
  const [discount, setDiscount] = useState(request.discountInput?.initial ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pinRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selfHolds) return;
    let active = true;
    void service.listApprovers(request.permission, user?.id, request.roles).then((list) => {
      if (!active) return;
      setApprovers(list);
      setApproverId((cur) =>
        list.some((approver) => approver.id === cur) ? cur : (list[0]?.id ?? ''),
      );
    });
    return () => {
      active = false;
    };
  }, [selfHolds, service, roleTable, request.permission, request.roles, user?.id]);

  // Focus the first field once the dialog is ready, but never take focus from a field the person
  // is already typing in (the approver list loads a moment after the dialog opens).
  useEffect(() => {
    if (!selfHolds && approvers.length === 0) return;
    if (formRef.current?.contains(document.activeElement)) return;
    formRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [selfHolds, approvers.length]);

  // Focus goes back to the button that asked for the approval when the dialog closes.
  useRestoreFocus(dialogRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const submit = async () => {
    setError(null);
    const trimmed = reason.trim();
    if (request.requireReason && !trimmed) {
      setError('Reason is required.');
      return;
    }
    let discountUgx: number | undefined;
    if (request.discountInput) {
      const parsed = Number(discount);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > request.discountInput.maxUgx) {
        setError(
          `Discount must be a whole number between 0 and ${String(request.discountInput.maxUgx)} UGX.`,
        );
        return;
      }
      discountUgx = parsed;
    }
    let approverUserId: string | null = null;
    if (!selfHolds) {
      if (!approverId) {
        setError('Choose who is approving.');
        return;
      }
      setBusy(true);
      try {
        const res = await service.approve(
          approverId,
          pin,
          request.permission,
          user?.id,
          request.roles,
        );
        if (!res.ok) {
          setPin('');
          pinRef.current?.focus();
          setError(
            res.reason === 'locked'
              ? `Too many wrong PINs. Try again in ${String(Math.ceil((res.retryAfterMs ?? 0) / 1000))} seconds.`
              : res.reason === 'cannot_approve'
                ? 'That person cannot approve this.'
                : 'Wrong PIN.',
          );
          return;
        }
        approverUserId = res.user.id;
      } finally {
        setBusy(false);
      }
    }
    onApproved({
      approverUserId,
      reason: trimmed,
      ...(discountUgx !== undefined ? { discountUgx } : {}),
    });
  };

  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={request.title}
      data-testid="approval-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
    >
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          // On Android a keyboard scanner may have filled the reason and sent Enter.
          // Only the explicit approval button can confirm it.
          if (!isAndroidShell()) void submit();
        }}
        className="w-full max-w-md space-y-3 rounded-xl bg-white p-6 shadow-xl"
      >
        <h3 className="text-base font-semibold text-slate-900">{request.title}</h3>
        <p className="text-xs text-slate-600">{request.detail}</p>
        {!selfHolds && (
          <p className="text-xs text-slate-500">
            Needs someone who may: {PERMISSION_LABELS[request.permission].toLowerCase()}.
          </p>
        )}
        {error && (
          <div
            role="alert"
            data-testid="approval-error"
            className="text-xs font-medium text-red-700"
          >
            {error}
          </div>
        )}
        {!selfHolds &&
          (approvers.length === 0 ? (
            <div data-testid="approval-none" className="text-xs text-amber-700">
              No one who can approve this has a PIN set up.
            </div>
          ) : (
            <>
              <label className="block text-xs font-medium text-slate-700">
                Approved by
                <select
                  data-testid="approval-approver"
                  className={field}
                  value={approverId}
                  onChange={(e) => {
                    setApproverId(e.target.value);
                    setPin('');
                  }}
                >
                  {approvers.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.displayName} ({ROLE_LABELS[a.role]})
                    </option>
                  ))}
                </select>
              </label>
              <input
                ref={pinRef}
                data-testid="approval-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                placeholder="Approver's PIN"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                className={`${field} font-mono`}
              />
            </>
          ))}
        {request.discountInput && (
          <input
            type="number"
            step="1"
            min="0"
            max={request.discountInput.maxUgx}
            data-testid="approval-discount"
            placeholder="Discount amount (UGX)"
            value={discount}
            onChange={(e) => setDiscount(e.target.value)}
            className={`${field} font-mono`}
          />
        )}
        {request.requireReason && (
          <input
            type="text"
            data-testid="approval-reason"
            placeholder="Reason (required)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={field}
          />
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            data-testid="approval-cancel"
            onClick={onCancel}
            className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
          >
            Cancel
          </button>
          <button
            type={isAndroidShell() ? 'button' : 'submit'}
            onClick={isAndroidShell() ? () => void submit() : undefined}
            data-testid="approval-submit"
            disabled={busy || (!selfHolds && approvers.length === 0)}
            className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {request.confirmLabel ?? (selfHolds ? 'Confirm' : 'Approve')}
          </button>
        </div>
      </form>
    </div>
  );
}

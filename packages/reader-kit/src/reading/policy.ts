import type { CloudAllowance, CloudErrorCode } from '@dawa/cloud-reading';
import type { ReadingMode } from '@dawa/core';

/**
 * What happens around a cloud read (ADR-022): offline prompt, upgrade prompt, first-use notice,
 * and the automatic fall back to the reader on this computer. Pure: the dialogs and the two
 * readers are passed in, so every branch is unit-tested without a browser.
 */

export type CloudFailure =
  | CloudErrorCode
  | 'offline'
  | 'timeout'
  | 'network'
  | 'bad_response'
  | 'bad_image'
  /** Prescriptions: the patient's consent to online reading is not on file (checked before the upload). */
  | 'consent_required'
  /** Prescriptions: consent was withdrawn while the read was running; the answer was dropped. */
  | 'consent_withdrawn';

export class CloudReadError extends Error {
  readonly code: CloudFailure;
  readonly allowance: CloudAllowance | undefined;
  constructor(code: CloudFailure, message: string, allowance?: CloudAllowance) {
    super(message);
    this.name = 'CloudReadError';
    this.code = code;
    this.allowance = allowance;
  }
}

export interface ReadPrompts {
  /** Cloud reading is chosen but there is no internet. */
  offline(): Promise<'offline' | 'cancel'>;
  /** "Cloud reading is part of DawaTill Plus". */
  upgrade(info: {
    reason: 'not_entitled' | 'allowance_exhausted';
    allowance: CloudAllowance | undefined;
  }): Promise<'offline' | 'cancel'>;
  /** One-time notice that photos are sent to the cloud reader. */
  firstUse(): Promise<'continue' | 'offline' | 'cancel'>;
}

export type ReadOutcome<C, O> =
  | { source: 'cloud'; value: C }
  | {
      source: 'offline';
      value: O;
      /** Why the offline reader ran: absent when the person chose it (or the mode is offline). */
      fellBack?: { code: CloudFailure; message: string };
    }
  | { source: 'cancelled' };

export interface ReadPlan<C, O> {
  mode: ReadingMode;
  online: boolean;
  noticeSeen: boolean;
  markNoticeSeen(): void;
  /** The person chose "switch to offline reading" in the notice: remember it for this device. */
  chooseOfflineForDevice(): void;
  prompts: ReadPrompts;
  cloud(): Promise<C>;
  offline(): Promise<O>;
}

/** Plain words for the line shown after an automatic fall back. */
export function fallbackMessage(code: CloudFailure): string {
  switch (code) {
    case 'timeout':
      return 'Cloud reading took too long, so this was read on this computer.';
    case 'offline':
    case 'network':
      return 'Cloud reading could not connect, so this was read on this computer.';
    case 'refused':
      return 'Cloud reading could not read this picture, so it was read on this computer.';
    case 'licence_invalid':
      return 'Cloud reading needs a valid licence on this computer, so this was read here instead.';
    case 'rate_limited':
      return 'Cloud reading is busy, so this was read on this computer.';
    default:
      return 'Cloud reading did not work this time, so this was read on this computer.';
  }
}

export async function readWithPolicy<C, O>(plan: ReadPlan<C, O>): Promise<ReadOutcome<C, O>> {
  if (plan.mode === 'offline') return { source: 'offline', value: await plan.offline() };

  if (!plan.online) {
    const choice = await plan.prompts.offline();
    if (choice === 'cancel') return { source: 'cancelled' };
    return { source: 'offline', value: await plan.offline() };
  }

  if (!plan.noticeSeen) {
    const choice = await plan.prompts.firstUse();
    if (choice === 'cancel') return { source: 'cancelled' };
    if (choice === 'offline') {
      plan.chooseOfflineForDevice();
      plan.markNoticeSeen();
      return { source: 'offline', value: await plan.offline() };
    }
    plan.markNoticeSeen();
  }

  try {
    return { source: 'cloud', value: await plan.cloud() };
  } catch (err) {
    const failure =
      err instanceof CloudReadError ? err : new CloudReadError('network', 'Cloud reading failed');
    if (failure.code === 'not_entitled' || failure.code === 'allowance_exhausted') {
      const choice = await plan.prompts.upgrade({
        reason: failure.code,
        allowance: failure.allowance,
      });
      if (choice === 'cancel') return { source: 'cancelled' };
      return { source: 'offline', value: await plan.offline() };
    }
    // Every other failure: read on this computer at once, and say so. A wrong PC clock is common
    // and fixable, so it is named.
    const clock = failure.code === 'licence_invalid' && /clock/i.test(failure.message);
    return {
      source: 'offline',
      value: await plan.offline(),
      fellBack: {
        code: failure.code,
        message: clock
          ? "Cloud reading needs this computer's clock to be right (it is more than 2 minutes out). Check the date and time; this was read on this computer instead."
          : fallbackMessage(failure.code),
      },
    };
  }
}

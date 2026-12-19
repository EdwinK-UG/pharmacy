import type { CloudAllowance } from '@dawa/cloud-reading';
import type { ReadingMode } from '@dawa/core';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Modal } from '../ui/components.js';
import { currentReadingMode } from './identity.js';
import { markReadingNoticeSeen, readingNoticeSeen, setDeviceReadingOverride } from './mode.js';
import { readWithPolicy, type ReadOutcome, type ReadPrompts } from './policy.js';

type Dialog =
  | { kind: 'offline'; done: (v: 'offline' | 'cancel') => void }
  | {
      kind: 'upgrade';
      reason: 'not_entitled' | 'allowance_exhausted';
      allowance: CloudAllowance | undefined;
      done: (v: 'offline' | 'cancel') => void;
    }
  | { kind: 'notice'; done: (v: 'continue' | 'offline' | 'cancel') => void };

/** Where to turn for DawaTill Plus: the licensed brand's own contact, never a hard-coded number. */
function contactText(): string {
  const c = __DAWA_BRAND__.contact;
  const parts = [c.phone, c.email, c.website].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' · ') : 'your DawaTill supplier';
}

export interface ReadingFlow {
  /**
   * Runs one read under the shop's and this device's reading choice (ADR-022): cloud first when
   * chosen, the prompts and the automatic fall back around it, and the offline reader when chosen.
   */
  read<C, O>(plan: {
    cloud: () => Promise<C>;
    offline: () => Promise<O>;
  }): Promise<ReadOutcome<C, O>>;
  /** The reading mode this device uses right now (its own choice, else the shop's). */
  mode(): Promise<ReadingMode>;
  /** Render once in the screen: the prompts appear here. */
  dialog: ReactNode;
}

export function useReadingFlow(): ReadingFlow {
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const open = useRef(setDialog);
  open.current = setDialog;

  const prompts = useMemo<ReadPrompts>(
    () => ({
      offline: () =>
        new Promise((resolve) =>
          open.current({
            kind: 'offline',
            done: (v) => {
              open.current(null);
              resolve(v);
            },
          }),
        ),
      upgrade: (info) =>
        new Promise((resolve) =>
          open.current({
            kind: 'upgrade',
            reason: info.reason,
            allowance: info.allowance,
            done: (v) => {
              open.current(null);
              resolve(v);
            },
          }),
        ),
      firstUse: () =>
        new Promise((resolve) =>
          open.current({
            kind: 'notice',
            done: (v) => {
              open.current(null);
              resolve(v);
            },
          }),
        ),
    }),
    [],
  );

  const read = useCallback(
    async <C, O>(plan: { cloud: () => Promise<C>; offline: () => Promise<O> }) =>
      readWithPolicy<C, O>({
        mode: await currentReadingMode(),
        online: typeof navigator === 'undefined' ? true : navigator.onLine,
        noticeSeen: readingNoticeSeen(),
        markNoticeSeen: markReadingNoticeSeen,
        chooseOfflineForDevice: () => setDeviceReadingOverride('offline'),
        prompts,
        ...plan,
      }),
    [prompts],
  );

  let node: ReactNode = null;
  if (dialog?.kind === 'offline') {
    const d = dialog;
    node = (
      <Modal label="You are offline" size="sm" data-testid="reading-offline-prompt">
        <h2 className="text-lg font-semibold">You&apos;re offline</h2>
        <p className="mt-2 text-sm">
          You&apos;re offline. Connect to the internet for cloud reading, or read on this computer
          now.
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" data-testid="reading-cancel" onClick={() => d.done('cancel')}>
            Cancel
          </Button>
          <Button
            variant="primary"
            data-testid="reading-use-offline"
            onClick={() => d.done('offline')}
          >
            Read on this computer
          </Button>
        </div>
      </Modal>
    );
  } else if (dialog?.kind === 'upgrade') {
    const d = dialog;
    node = (
      <Modal
        label="Cloud reading is part of DawaTill Plus"
        size="sm"
        data-testid="reading-upgrade-prompt"
      >
        <h2 className="text-lg font-semibold">Cloud reading is part of DawaTill Plus</h2>
        <p className="mt-2 text-sm">
          Cloud reading is the most accurate way to read invoices and packs.{' '}
          {d.reason === 'allowance_exhausted' && d.allowance?.limit !== undefined
            ? `The free reads for this month (${String(d.allowance.limit)}) are used up${d.allowance.resetsOn ? `; they start again on ${d.allowance.resetsOn}` : ''}. `
            : ''}
          To add DawaTill Plus, contact {contactText()}.
        </p>
        <p className="mt-2 text-sm">You can read this one on this computer now.</p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" data-testid="reading-cancel" onClick={() => d.done('cancel')}>
            Cancel
          </Button>
          <Button
            variant="primary"
            data-testid="reading-use-offline"
            onClick={() => d.done('offline')}
          >
            Read on this computer instead
          </Button>
        </div>
      </Modal>
    );
  } else if (dialog?.kind === 'notice') {
    const d = dialog;
    node = (
      <Modal label="About cloud reading" size="sm" data-testid="reading-notice">
        <h2 className="text-lg font-semibold">Cloud reading, online</h2>
        <p className="mt-2 text-sm">
          The photo is sent over the internet to the DawaTill cloud reader to be read. It is
          processed by Google (Gemini) or DeepSeek and is not stored by us. On Google&apos;s free
          service, Google may use the photo to improve its products. Your sales, stock and customers
          are not sent.
        </p>
        <p className="mt-2 text-sm">
          You can read on this computer instead at any time.{' '}
          <button
            type="button"
            className="underline"
            data-testid="reading-notice-offline"
            onClick={() => d.done('offline')}
          >
            Switch this computer to offline reading
          </button>
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" data-testid="reading-cancel" onClick={() => d.done('cancel')}>
            Cancel
          </Button>
          <Button
            variant="primary"
            data-testid="reading-notice-ok"
            onClick={() => d.done('continue')}
          >
            OK, use cloud reading
          </Button>
        </div>
      </Modal>
    );
  }
  return { read, mode: currentReadingMode, dialog: node };
}
